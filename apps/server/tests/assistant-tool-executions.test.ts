import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import type { CoordinatorRuntimeConfig } from '@multivac/contracts';
import { AssistantSessionService } from '../src/application/assistant-session-service.js';
import type { AppendAssistantPublicEventInput } from '../src/modules/sessions/assistant-turn.js';
import { toolExecutionDetail, toolExecutionView } from '../src/application/assistant-tool-executions.js';
import { FakeCoordinatorAdapter } from '../src/runtime/executors/fake-coordinator-adapter.js';
import { SqliteAssistantStore } from '../src/storage/sqlite-assistant-store.js';

const AT = '2026-09-18T08:00:00.000Z';
const config: CoordinatorRuntimeConfig = {
  systemPrompt: '你是 Multivac。',
  authorizedContext: [],
  model: { provider: 'fake', modelId: 'fake', thinkingLevel: 'off' },
  retry: { enabled: false, maxRetries: 0, baseDelayMs: 0 },
  compaction: { enabled: false, reserveTokens: 1_000, keepRecentTokens: 2_000 },
};

function toolEvent(
  type: 'assistant.tool.started' | 'assistant.tool.ended',
  data: Record<string, unknown>,
  commandId: string | null = 'command-1',
): AppendAssistantPublicEventInput {
  return {
    sourceKey: `${type}:${JSON.stringify(data)}`,
    assistantSessionId: 'global-coordinator',
    commandId,
    type,
    data: data as AppendAssistantPublicEventInput['data'],
    occurredAt: AT,
  };
}

function runEvent(
  type: 'assistant.run.processing' | 'assistant.thinking.delta' |
    'assistant.run.succeeded' | 'assistant.run.failed' | 'assistant.run.cancelled',
  data: Record<string, unknown>,
): AppendAssistantPublicEventInput {
  return {
    sourceKey: `${type}:${JSON.stringify(data)}`,
    assistantSessionId: 'global-coordinator',
    commandId: 'command-1',
    type,
    data: data as AppendAssistantPublicEventInput['data'],
    occurredAt: AT,
  };
}

async function withStore(
  run: (
    store: SqliteAssistantStore,
    repository: SqliteAssistantEventRepository,
  ) => void | Promise<void>,
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'multivac-tool-executions-'));
  const store = new SqliteAssistantStore(join(root, 'data.sqlite'));
  try {
    store.bindings.insertIfAbsent({
      assistantSessionId: 'global-coordinator', harness: 'fake',
      runtimeSessionId: 'pi-1',
      runtimeSessionRef: '/tmp/pi-1.jsonl',
      updatedAt: AT,
    });
    // 事件投影对命令回执有外键约束；工具事件必须归属一条已登记的命令。
    store.commands.createAccepted({
      commandId: 'command-1',
      assistantSessionId: 'global-coordinator',
      kind: 'send',
      payloadFingerprint: 'fingerprint-1',
      runtimeSessionId: 'pi-1',
    });
    await run(store, store.events);
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
}

test('工具开始与结束事件归并为一条执行记录并保留事件水位', async () => {
  await withStore((_store, repository) => {
    repository.append(toolEvent('assistant.tool.started', {
      toolCallId: 'tool-1', toolName: 'bash', inputText: 'command: npm test', inputTruncated: false,
    }));
    const ended = repository.append(toolEvent('assistant.tool.ended', {
      toolCallId: 'tool-1', toolName: 'bash', isError: false, outputText: '18 passed',
    }));
    assert.equal(JSON.stringify(ended).includes('18 passed'), false);

    const projections = repository.toolExecutionProjections('global-coordinator', 10);
    assert.equal(projections.length, 1);
    const view = toolExecutionView(projections[0]!);
    assert.equal(view.toolCallId, 'tool-1');
    assert.equal(view.commandId, 'command-1');
    assert.equal(view.status, 'succeeded');
    assert.equal(view.displayName, '执行命令');
    assert.equal(view.summary, '执行命令完成');
    assert.equal(view.detail, '运行 npm test');
    assert.equal(view.startedAt, AT);
    assert.equal(view.endedAt, AT);
    assert.equal(Number(view.cursor), Number(repository.latestCursor()));
  });
});

test('未结束的工具记录保持进行中，失败记录标记失败', async () => {
  await withStore((_store, repository) => {
    repository.append(toolEvent('assistant.tool.started', {
      toolCallId: 'tool-running', toolName: 'read', inputText: 'path: a.ts', inputTruncated: false,
    }));
    repository.append(toolEvent('assistant.tool.started', {
      toolCallId: 'tool-failed', toolName: 'edit', inputText: 'path: b.ts', inputTruncated: false,
    }));
    repository.append(toolEvent('assistant.tool.ended', {
      toolCallId: 'tool-failed', toolName: 'edit', isError: true, outputText: '未找到匹配文本',
    }));

    const views = repository.toolExecutionProjections('global-coordinator', 10).map(toolExecutionView);
    assert.deepEqual(views.map((view) => [view.toolCallId, view.status]), [
      ['tool-running', 'running'],
      ['tool-failed', 'failed'],
    ]);
    assert.equal(views[0]?.endedAt, null);
    assert.equal(views[0]?.summary, '正在读取文件');
    assert.equal(views[1]?.summary, '修改文件失败');
  });
});

test('越界调用等待授权时记为待授权；批准后执行中，未获批准时按失败结束，结束事件缺失也以决定时间收尾', async () => {
  await withStore((store, repository) => {
    const outside = (toolCallId: string) => {
      repository.append(toolEvent('assistant.tool.started', {
        toolCallId, toolName: 'write', inputText: `path: ../${toolCallId}.txt`, inputTruncated: false,
      }));
      return store.toolAuthorizations.create({
        requestId: `request-${toolCallId}`, sessionId: 'global-coordinator', commandId: 'command-1',
        toolName: 'write', toolCallId, requestedPath: `../${toolCallId}.txt`, targetPath: `/outside/${toolCallId}.txt`,
        workingDirectory: { kind: 'multivac', path: '/work/multivac' }, createdAt: AT, expiresAt: '2026-09-18T09:00:00.000Z',
      }).request.requestId;
    };
    const statuses = () => new Map(repository.toolExecutionProjections('global-coordinator', 10)
      .map(toolExecutionView).map((view) => [view.toolCallId, view]));

    const waiting = outside('tool-waiting');
    const approved = outside('tool-approved');
    const denied = outside('tool-denied');
    const invalidated = outside('tool-invalidated');
    assert.deepEqual(statuses().get('tool-waiting'), {
      ...statuses().get('tool-waiting'),
      status: 'awaiting_authorization', summary: '写入文件等待授权', isError: false, endedAt: null,
      authorization: { requestId: waiting, status: 'pending', approval: null },
    });

    store.toolAuthorizations.resolve(approved, { kind: 'user', approval: { scope: 'once' } }, '2026-09-18T08:00:05.000Z');
    store.toolAuthorizations.resolve(denied, { kind: 'end', status: 'denied' }, '2026-09-18T08:00:06.000Z');
    repository.append(toolEvent('assistant.tool.ended', { toolCallId: 'tool-denied', toolName: 'write', isError: true }));
    store.toolAuthorizations.resolve(invalidated, { kind: 'end', status: 'invalidated' }, '2026-09-18T08:00:07.000Z');

    const views = statuses();
    assert.equal(views.get('tool-approved')?.status, 'running');
    assert.deepEqual(views.get('tool-approved')?.authorization, {
      requestId: approved, status: 'approved', approval: { scope: 'once', source: 'user', grantId: null },
    });
    assert.equal(views.get('tool-denied')?.status, 'failed');
    assert.equal(views.get('tool-denied')?.authorization?.status, 'denied');
    // 等待中服务重启：结束事件不会再到达，记录以失效时间结束，不停留在执行中。
    assert.equal(views.get('tool-invalidated')?.status, 'failed');
    assert.equal(views.get('tool-invalidated')?.isError, true);
    assert.equal(views.get('tool-invalidated')?.endedAt, '2026-09-18T08:00:07.000Z');
    // 单条明细与列表一致。
    assert.equal(repository.toolExecutionProjection('global-coordinator', 'tool-waiting')?.authorization?.status, 'pending');
  });
});

test('执行明细只保留最多 1 KiB 输入，拒绝保存工具输出', async () => {
  await withStore((_store, repository) => {
    const long = '中'.repeat(1_000);
    repository.append(toolEvent('assistant.tool.started', {
      toolCallId: 'tool-long', toolName: 'bash', inputText: long, inputTruncated: false,
    }));
    repository.append(toolEvent('assistant.tool.ended', {
      toolCallId: 'tool-long', toolName: 'bash', isError: false, outputText: long,
    }));

    const projection = repository.toolExecutionProjection('global-coordinator', 'tool-long');
    assert.ok(projection);
    const detail = toolExecutionDetail(projection);
    assert.equal(detail.inputTruncated, true);
    assert.equal(Buffer.byteLength(detail.inputText, 'utf8') <= 1024, true);
    assert.equal(detail.inputText.includes('\uFFFD'), false);
    assert.equal('outputText' in detail, false);
    const stored = repository.listAfter('0');
    assert.equal(JSON.stringify(stored).includes(long), false);
    assert.equal(JSON.stringify(stored).includes('outputText'), false);

    assert.equal(repository.toolExecutionProjection('global-coordinator', 'missing'), undefined);
  });
});

test('工具列表与会话快照保留最新 50 条，并可向前分页读取旧记录', async () => {
  await withStore(async (store, repository) => {
    for (let index = 1; index <= 52; index += 1) {
      repository.append(toolEvent('assistant.tool.started', {
        toolCallId: `tool-${index}`, toolName: 'bash',
        inputText: `command: echo ${index}`, inputTruncated: false,
      }));
      repository.append(toolEvent('assistant.tool.ended', {
        toolCallId: `tool-${index}`, toolName: 'bash', isError: false,
      }));
    }

    const latest = repository.toolExecutionProjections('global-coordinator', 50);
    assert.equal(latest.length, 50);
    assert.deepEqual(
      [latest[0]?.toolCallId, latest.at(-1)?.toolCallId],
      ['tool-3', 'tool-52'],
    );

    const service = new AssistantSessionService({
      resolveWorkingDirectory: () => ({ kind: 'session-temp', path: '/workspace' }),
      adapter: new FakeCoordinatorAdapter(),
      bindingRepository: store.bindings,
      pageStateRepository: store.pageStates,
      eventRepository: repository,
      commandRepository: store.commands,
      runtimeConfig: config,
    });
    const page = await service.getSessionPage({ limit: 30 });
    assert.equal(page.toolExecutions?.length, 50);
    assert.deepEqual(
      [page.toolExecutions?.[0]?.toolCallId, page.toolExecutions?.at(-1)?.toolCallId],
      ['tool-3', 'tool-52'],
    );

    const first = await service.listToolExecutions({ limit: 50 });
    assert.equal(first.tools.length, 50);
    assert.equal(first.hasMore, true);
    assert.equal(first.nextBefore, first.tools[0]?.cursor);
    assert.deepEqual(
      [first.tools[0]?.toolCallId, first.tools.at(-1)?.toolCallId],
      ['tool-3', 'tool-52'],
    );

    const earlier = await service.listToolExecutions({ before: first.nextBefore!, limit: 50 });
    assert.deepEqual(earlier.tools.map((tool) => tool.toolCallId), ['tool-1', 'tool-2']);
    assert.equal(earlier.hasMore, false);
    assert.equal(earlier.nextBefore, null);
  });
});

test('thinking 增量持久化为可恢复 Trace，并按总上限截断', async () => {
  await withStore(async (store, repository) => {
    repository.append(runEvent('assistant.run.processing', {}));
    repository.append(runEvent('assistant.thinking.delta', {
      runtimeSessionId: 'pi-1', messageId: 'assistant:1',
      delta: '正在检查分页。', deltaTruncated: false,
    }));
    repository.append(toolEvent('assistant.tool.started', {
      toolCallId: 'tool-between-thoughts', toolName: 'read',
      inputText: 'path: page.ts', inputTruncated: false,
    }));
    for (let index = 0; index < 9; index += 1) {
      repository.append(runEvent('assistant.thinking.delta', {
        runtimeSessionId: 'pi-1', messageId: 'assistant:1',
        delta: `${index}:` + '中'.repeat(1_400), deltaTruncated: false,
      }));
    }
    repository.append(runEvent('assistant.run.succeeded', {}));

    const traces = repository.runTraceProjections('global-coordinator', 10);
    assert.equal(traces.length, 1);
    assert.equal(traces[0]?.status, 'succeeded');
    assert.equal(traces[0]?.entries[0]?.kind, 'thinking');
    assert.equal(
      traces[0]?.entries[0]?.kind === 'thinking' &&
        traces[0].entries[0].text.startsWith('正在检查分页。'),
      true,
    );
    assert.equal(traces[0]?.thinkingTruncated, true);
    assert.deepEqual(traces[0]?.entries.map((entry) => entry.kind), [
      'thinking', 'tool', 'thinking',
    ]);
    const thinkingText = traces[0]?.entries.flatMap((entry) =>
      entry.kind === 'thinking' ? [entry.text] : []).join('') ?? '';
    assert.equal(Buffer.byteLength(thinkingText, 'utf8') <= 32 * 1024, true);

    const service = new AssistantSessionService({
      resolveWorkingDirectory: () => ({ kind: 'session-temp', path: '/workspace' }),
      adapter: new FakeCoordinatorAdapter(),
      bindingRepository: store.bindings,
      pageStateRepository: store.pageStates,
      eventRepository: repository,
      commandRepository: store.commands,
      runtimeConfig: config,
    });
    const page = await service.getSessionPage({ limit: 30 });
    assert.deepEqual(page.runTraces?.[0]?.entries, traces[0]?.entries);
    assert.equal(page.runTraces?.[0]?.thinkingTruncated, true);
  });
});

test('升级旧数据库时清除工具输出并截断旧输入，重放也不包含输出', async () => {
  const root = await mkdtemp(join(tmpdir(), 'multivac-tool-migration-'));
  const databasePath = join(root, 'data.sqlite');
  try {
    const store = new SqliteAssistantStore(databasePath);
    store.bindings.insertIfAbsent({
      assistantSessionId: 'global-coordinator', harness: 'fake', runtimeSessionId: 'pi-1',
      runtimeSessionRef: '/tmp/pi-1.jsonl', updatedAt: AT,
    });
    const repository = store.events;
    repository.append(toolEvent('assistant.tool.started', {
      toolCallId: 'legacy', toolName: 'bash', inputText: 'short', inputTruncated: false,
    }, null));
    repository.append(toolEvent('assistant.tool.ended', {
      toolCallId: 'legacy', toolName: 'bash', isError: false,
    }, null));
    store.close();

    const legacy = new DatabaseSync(databasePath);
    legacy.prepare(`UPDATE assistant_event_projection SET payload_json = json_set(
      payload_json, '$.inputText', ?, '$.inputTruncated', json('false'))
      WHERE event_type = 'assistant.tool.started'`).run('中'.repeat(400));
    legacy.prepare(`UPDATE assistant_event_projection SET payload_json = json_set(
      payload_json, '$.outputText', ?)
      WHERE event_type = 'assistant.tool.ended'`).run('private-legacy-output');
    // 回到 v6：版本 7 之后的迁移产物也要一并回滚，否则重放会撞上已存在的列。
    legacy.exec('DROP TABLE IF EXISTS reading_book_block; DROP TABLE IF EXISTS reading_book_index; DELETE FROM schema_migrations WHERE version >= 7');
    legacy.exec('ALTER TABLE assistant_page_state DROP COLUMN quote_json');
    legacy.close();

    const upgraded = new SqliteAssistantStore(databasePath);
    const replay = upgraded.events.listAfter('0');
    assert.equal(JSON.stringify(replay).includes('private-legacy-output'), false);
    assert.equal(JSON.stringify(replay).includes('outputText'), false);
    const detail = upgraded.events.toolExecutionProjection('global-coordinator', 'legacy');
    assert.ok(detail);
    assert.equal(detail.inputTruncated, true);
    assert.equal(Buffer.byteLength(detail.inputText ?? '', 'utf8') <= 1024, true);
    upgraded.close();

    const inspection = new DatabaseSync(databasePath, { readOnly: true });
    const rows = inspection.prepare(`SELECT payload_json FROM assistant_event_projection
      WHERE event_type IN ('assistant.tool.started', 'assistant.tool.ended')`).all() as Array<{ payload_json: string }>;
    inspection.close();
    assert.equal(JSON.stringify(rows).includes('private-legacy-output'), false);
    assert.equal(JSON.stringify(rows).includes('outputText'), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Trace 记录每条助手正文开始输出的位置，正文本身不进入 Trace', async () => {
  await withStore(async (_store, repository) => {
    repository.append(runEvent('assistant.run.processing', {}));
    repository.append(runEvent('assistant.thinking.delta', {
      runtimeSessionId: 'pi-1', messageId: 'assistant:1', delta: '先看约束。', deltaTruncated: false,
    }));
    for (const delta of ['我先读', '一下约束。']) {
      repository.append(runEvent('assistant.message.delta', { runtimeSessionId: 'pi-1', messageId: 'assistant:1', delta }));
    }
    repository.append(toolEvent('assistant.tool.started', {
      toolCallId: 'tool-read', toolName: 'read', inputText: 'path: a.ts', inputTruncated: false,
    }));
    repository.append(runEvent('assistant.message.delta', { runtimeSessionId: 'pi-1', messageId: 'assistant:2', delta: '读完了。' }));
    repository.append(runEvent('assistant.run.succeeded', {}));

    const [trace] = repository.runTraceProjections('global-coordinator', 10);
    assert.deepEqual(trace?.entries.map((entry) => entry.kind === 'message' ? `message:${entry.messageId}`
      : entry.kind === 'tool' ? `tool:${entry.toolCallId}` : entry.kind), [
      'thinking', 'message:assistant:1', 'tool:tool-read', 'message:assistant:2',
    ]);
    assert.equal(JSON.stringify(trace).includes('一下约束'), false);
  });
});

test('Trace 记录用户消息进入运行的位置：开始与结束只记一次，助手消息与已结束的运行不记', async () => {
  await withStore(async (_store, repository) => {
    const messageChanged = (phase: string, messageId: string, role: 'user' | 'assistant'): AppendAssistantPublicEventInput => ({
      sourceKey: `assistant.message.changed:${phase}:${messageId}`,
      assistantSessionId: 'global-coordinator',
      commandId: 'command-1',
      type: 'assistant.message.changed',
      data: { messageId, role },
      occurredAt: AT,
    });
    repository.append(runEvent('assistant.run.processing', {}));
    repository.append(messageChanged('started', 'user:1', 'user'));
    repository.append(messageChanged('ended', 'user:1', 'user'));
    repository.append(toolEvent('assistant.tool.started', {
      toolCallId: 'tool-before', toolName: 'read', inputText: 'path: a.ts', inputTruncated: false,
    }));
    repository.append(messageChanged('started', 'user:2', 'user'));
    repository.append(messageChanged('ended', 'user:2', 'user'));
    repository.append(messageChanged('started', 'assistant:2', 'assistant'));
    repository.append(toolEvent('assistant.tool.started', {
      toolCallId: 'tool-after', toolName: 'read', inputText: 'path: b.ts', inputTruncated: false,
    }));
    repository.append(runEvent('assistant.run.succeeded', {}));
    repository.append(messageChanged('started', 'user:3', 'user'));

    const [trace] = repository.runTraceProjections('global-coordinator', 10);
    assert.deepEqual(trace?.entries.map((entry) => entry.kind === 'user' ? `user:${entry.messageId}`
      : entry.kind === 'tool' ? `tool:${entry.toolCallId}` : entry.kind), [
      'user:user:1', 'tool:tool-before', 'user:user:2', 'tool:tool-after',
    ]);
    assert.equal(trace?.status, 'succeeded');
  });
});

test('审核中的授权呈现为执行中，审核事实随工具行公开', () => {
  const projection = {
    toolCallId: 'tool-review', toolName: 'read', commandId: 'command-1', cursor: '1', startedAt: AT, endedAt: null,
    isError: false, inputText: 'path: ../outside.txt', inputTruncated: false, result: null,
  };
  const reviewing = toolExecutionView({ ...projection, authorization: {
    requestId: 'request-1', status: 'pending', decidedAt: null, approval: null, review: { state: 'reviewing', profileId: 'reviewer' },
  } });
  assert.equal(reviewing.status, 'running');
  assert.deepEqual(reviewing.authorization?.review, { state: 'reviewing', profileId: 'reviewer' });

  const asked = toolExecutionView({ ...projection, authorization: {
    requestId: 'request-1', status: 'pending', decidedAt: null, approval: null,
    review: { state: 'asked', model: { profileId: 'reviewer' }, reason: '上下文不足', elapsedMs: 20 },
  } });
  assert.equal(asked.status, 'awaiting_authorization');

  const allowed = { state: 'allowed' as const, model: { profileId: 'reviewer', provider: 'fake', modelId: 'fast' }, reason: '读取请求所需文件', elapsedMs: 900 };
  const approved = toolExecutionView({ ...projection, authorization: {
    requestId: 'request-1', status: 'approved', decidedAt: AT, approval: { source: 'reviewer', scope: 'once', grantId: null }, review: allowed,
  } });
  assert.equal(approved.status, 'running');
  assert.deepEqual(approved.authorization?.review, allowed);
});
