import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  GLOBAL_ASSISTANT_SESSION_ID,
  WorkspaceSessionListResponseSchema,
  type CoordinatorThinkingLevel,
  type WorkspaceSession,
} from '@multivac/contracts';
import { checkSchema } from '../src/modules/validation.js';
import { createMultivacApplication } from '../src/bootstrap/application.js';
import { FakeCoordinatorAdapter } from '../src/runtime/executors/fake-coordinator-adapter.js';
import { isPathWithin } from '../src/modules/sessions/working-directory.js';
import { openSessionEvents } from './fixtures/sse-client.js';
import { testApplicationEnvironment, testDataDir, testWorkRoot } from './fixtures/test-environment.js';

function httpJson(
  port: number,
  path: string,
  method = 'GET',
  body?: unknown,
): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const outgoing = request({
      hostname: '127.0.0.1', port, path, method,
      headers: body === undefined ? {} : { 'content-type': 'application/json' },
    }, (response) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      response.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ status: response.statusCode ?? 0, body: text ? JSON.parse(text) : undefined });
      });
    });
    outgoing.on('error', reject);
    outgoing.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

function sendBody(sessionId: string, commandId: string, text: string) {
  return { commandId, assistantSessionId: sessionId, text, contextRefs: [] };
}

test('两个工作会话可同时运行，事件按会话隔离，取消其中一个不影响另一个', async () => {
  const root = await mkdtemp(join(tmpdir(), 'multivac-session-runtime-'));
  let release!: () => void;
  const barrier = new Promise<void>((resolve) => { release = resolve; });
  const adapter = new FakeCoordinatorAdapter({
    promptCompletionBarrier: barrier,
    seedsHistory: (sessionId) => sessionId === GLOBAL_ASSISTANT_SESSION_ID,
  });
  const app = createMultivacApplication(
    testApplicationEnvironment(root),
    { coordinatorAdapter: adapter },
  );
  await app.ready;
  await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const address = app.server.address();
  assert.ok(address && typeof address === 'object');
  const port = address.port;
  let stream: ReturnType<typeof openSessionEvents> | undefined;

  try {
    for (const [sessionId, title] of [['work-a', '会话 A'], ['work-b', '会话 B']]) {
      assert.equal((await httpJson(port, '/api/sessions', 'POST', { sessionId, title })).status, 201);
    }
    const pageA = await httpJson(port, '/api/sessions/work-a/session');
    assert.equal(pageA.status, 200);
    assert.equal(pageA.body.assistantSessionId, 'work-a');
    assert.deepEqual(pageA.body.messages, []);
    const cursor = pageA.body.eventCursor as string;

    // 全局事件流推送所有会话的事件，按 assistantSessionId 区分。
    const events = openSessionEvents(port, cursor);
    stream = events;
    await events.opened;
    const eventsOf = (sessionId: string) => events.events.filter((event) => event.assistantSessionId === sessionId);

    // 两个会话同时进入运行，互不阻塞。
    const sendA = httpJson(port, '/api/sessions/work-a/turns', 'POST', sendBody('work-a', 'cmd-a', '会话 A 的任务'));
    const sendB = httpJson(port, '/api/sessions/work-b/turns', 'POST', sendBody('work-b', 'cmd-b', '会话 B 的任务'));
    await Promise.all([
      events.until((event) => event.assistantSessionId === 'work-a' && event.type === 'assistant.run.processing'),
      events.until((event) => event.assistantSessionId === 'work-b' && event.type === 'assistant.run.processing'),
    ]);
    assert.deepEqual(
      adapter.calls.filter((call) => call.method === 'prompt').map((call) => 'assistantSessionId' in call && call.assistantSessionId).sort(),
      ['work-a', 'work-b'],
    );

    const running = (await httpJson(port, '/api/sessions')).body;
    assert.ok(checkSchema(WorkspaceSessionListResponseSchema, running));
    assert.deepEqual(running.sessions.map(item => item.navigationRun?.processing), [true, true]);

    // 运行中的会话不能归档；命令对账只在所属会话可见。
    const archiveRunning = await httpJson(port, '/api/sessions/work-b/archive', 'POST');
    assert.equal(archiveRunning.status, 422);
    const resetRunning = await httpJson(port, '/api/sessions/work-b/reset', 'POST', { commandId: 'reset-b' });
    assert.equal(resetRunning.status, 422);
    assert.match(resetRunning.body.error.message, /请先停止/);
    assert.equal((await httpJson(port, '/api/sessions/work-a/commands/cmd-a')).body.status, 'running');
    assert.equal((await httpJson(port, '/api/sessions/work-b/commands/cmd-a')).body.status, 'unknown');

    // 取消 A 只作用于 A。
    const cancel = await httpJson(port, '/api/sessions/work-a/turns/current/cancel', 'POST', {
      commandId: 'cancel-a', assistantSessionId: 'work-a',
    });
    assert.ok([200, 202].includes(cancel.status));
    assert.deepEqual(
      adapter.calls.filter((call) => call.method === 'abort').map((call) => 'assistantSessionId' in call && call.assistantSessionId),
      ['work-a'],
    );
    const crossCancel = await httpJson(port, '/api/sessions/work-b/turns/current/cancel', 'POST', {
      commandId: 'cancel-cross', assistantSessionId: 'work-a',
    });
    assert.equal(crossCancel.status, 503);
    assert.equal(crossCancel.body.error.code, 'ASSISTANT_SESSION_BINDING_MISMATCH');

    release();
    const [resultA, resultB] = await Promise.all([sendA, sendB]);
    assert.equal(resultA.body.terminalOutcome, 'cancelled');
    assert.equal(resultB.body.terminalOutcome, 'succeeded');
    await Promise.all([
      events.until((event) => event.assistantSessionId === 'work-a' && event.type === 'assistant.run.cancelled'),
      events.until((event) => event.assistantSessionId === 'work-b' && event.type === 'assistant.run.succeeded'),
    ]);

    // 事件不串线：每条事件注明所属会话，只有这两个会话有事件，全局会话没有；取消只出现在 A。
    const eventsA = eventsOf('work-a');
    const eventsB = eventsOf('work-b');
    assert.ok(eventsA.length > 0 && eventsB.length > 0);
    assert.equal(eventsA.length + eventsB.length, events.events.length);
    assert.equal(eventsOf(GLOBAL_ASSISTANT_SESSION_ID).length, 0);
    assert.ok(eventsA.some((event) => event.type === 'assistant.run.cancelled'));
    assert.ok(eventsB.some((event) => event.type === 'assistant.run.succeeded'));
    assert.equal(eventsB.some((event) => event.type === 'assistant.run.cancelled'), false);

    const ended = (await httpJson(port, '/api/sessions')).body;
    assert.ok(checkSchema(WorkspaceSessionListResponseSchema, ended));
    for (const item of ended.sessions) {
      const terminal = eventsOf(item.sessionId).find(event => ['assistant.run.cancelled', 'assistant.run.succeeded'].includes(event.type));
      assert.deepEqual(item.navigationRun, { processing: false, cursor: Number(terminal?.cursor) });
    }

    // 各自的历史只含本会话消息；全局会话历史不受影响。
    const historyB = await httpJson(port, '/api/sessions/work-b/session');
    assert.deepEqual(historyB.body.messages.map((message: { text: string }) => message.text), [
      '会话 B 的任务', 'Fake Multivac 已处理当前消息。',
    ]);
    const globalHistory = await httpJson(port, '/api/assistant/session?limit=100');
    assert.equal(globalHistory.body.messages.some((message: { text: string }) => message.text.includes('会话 A')), false);
  } finally {
    release();
    stream?.close();
    await new Promise<void>((resolve) => app.server.close(() => resolve()));
    app.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('每个会话以记录中的工作目录创建与恢复运行时，重启后不变，服务启动目录不作为工作目录', async () => {
  const root = await mkdtemp(join(tmpdir(), 'multivac-session-runtime-cwd-'));
  const environment = testApplicationEnvironment(root);
  const multivacDir = join(testWorkRoot(root), 'multivac');
  // Fake 会话只在内存中：释放时记下模型选择，模拟 Pi transcript 跨进程保留，供重启后对账。
  const transcripts = new Map<string, { provider: string; modelId: string; thinkingLevel: CoordinatorThinkingLevel }>();
  class RestartableFakeAdapter extends FakeCoordinatorAdapter {
    override disposeSession(assistantSessionId: string): void {
      const live = this.readModelSelection(assistantSessionId);
      if (live.ok) {
        const { provider, modelId, thinkingLevel } = live.value.model;
        transcripts.set(live.value.runtimeSessionId, { provider, modelId, thinkingLevel });
      }
      super.disposeSession(assistantSessionId);
    }

    override readPersistedModelSelection(identity: { runtimeSessionId: string; runtimeSessionRef: string }) {
      const live = super.readPersistedModelSelection(identity);
      return live.ok && live.value ? live : { ok: true as const, value: transcripts.get(identity.runtimeSessionId) ?? null };
    }
  }
  const start = async () => {
    const adapter = new RestartableFakeAdapter({ seedsHistory: (sessionId) => sessionId === GLOBAL_ASSISTANT_SESSION_ID });
    const app = createMultivacApplication(environment, { coordinatorAdapter: adapter });
    await app.ready;
    await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve));
    const address = app.server.address();
    assert.ok(address && typeof address === 'object');
    let stopped = false;
    return {
      adapter, port: address.port,
      stop: async () => {
        if (stopped) return;
        stopped = true;
        await new Promise<void>((resolve) => app.server.close(() => resolve()));
        app.close();
      },
    };
  };
  // 每次创建或恢复 Pi 会话时适配器收到的 cwd，按会话归集。
  const cwdCalls = (adapter: RestartableFakeAdapter) => adapter.calls.flatMap((call) => {
    if (call.method === 'createSession' || call.method === 'continueRecentSession') {
      return [[call.method, call.input.assistantSessionId, call.input.workingDirectory.path]];
    }
    if (call.method === 'continueSession') return [[call.method, call.input.binding.assistantSessionId, call.input.workingDirectory.path]];
    return [];
  });

  const first = await start();
  let second: Awaited<ReturnType<typeof start>> | undefined;
  try {
    const directories: Record<string, string> = {};
    for (const [sessionId, title] of [['cwd-a', '会话 A'], ['cwd-b', '会话 B']]) {
      const created = await httpJson(first.port, '/api/sessions', 'POST', { sessionId, title });
      assert.equal(created.status, 201);
      directories[sessionId] = (created.body as WorkspaceSession).workingDirectory.path;
    }
    assert.notEqual(directories['cwd-a'], directories['cwd-b']);

    // 全局 Multivac 在 <工作文件根目录>/multivac/ 中执行；工作会话各自在记录的目录中新建 Pi 会话。
    assert.deepEqual(cwdCalls(first.adapter), [
      ['continueRecentSession', GLOBAL_ASSISTANT_SESSION_ID, multivacDir],
      ['createSession', 'cwd-a', directories['cwd-a']],
      ['createSession', 'cwd-b', directories['cwd-b']],
    ]);
    // Pi 会话文件仍保存在内部数据目录，不随工作目录变化。
    for (const call of first.adapter.calls) {
      if (call.method === 'createSession') assert.equal(isPathWithin(testDataDir(root), call.input.sessionDir!), true);
    }
    await first.stop();

    // 用户在服务停止期间删掉了会话 A 的目录；重启恢复时按记录补回，并按原目录恢复。
    await rm(directories['cwd-a']!, { recursive: true });
    second = await start();
    for (const sessionId of ['cwd-a', 'cwd-b']) {
      assert.equal((await httpJson(second.port, `/api/sessions/${sessionId}/session`)).status, 200);
    }
    assert.deepEqual(cwdCalls(second.adapter), [
      ['continueSession', GLOBAL_ASSISTANT_SESSION_ID, multivacDir],
      ['continueSession', 'cwd-a', directories['cwd-a']],
      ['continueSession', 'cwd-b', directories['cwd-b']],
    ]);
    assert.equal(statSync(directories['cwd-a']!).isDirectory(), true);

    // 服务进程的启动目录不是任何会话的工作目录。
    const used = [...cwdCalls(first.adapter), ...cwdCalls(second.adapter)].map(([, , cwd]) => cwd);
    assert.equal(used.includes(process.cwd()), false);
  } finally {
    await first.stop();
    await second?.stop();
    await rm(root, { recursive: true, force: true });
  }
});

test('页面现场与选模按会话读写，不存在或已归档的会话返回 404', async () => {
  const root = await mkdtemp(join(tmpdir(), 'multivac-session-runtime-state-'));
  const app = createMultivacApplication(testApplicationEnvironment(root));
  await app.ready;
  await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const address = app.server.address();
  assert.ok(address && typeof address === 'object');
  const port = address.port;
  try {
    await httpJson(port, '/api/sessions', 'POST', { sessionId: 'state-a', title: '状态会话' });
    const initial = await httpJson(port, '/api/sessions/state-a/page-state');
    assert.equal(initial.status, 200);
    const saved = await httpJson(port, '/api/sessions/state-a/page-state', 'PUT', {
      draft: '工作会话草稿', anchorEntryId: null, anchorOffsetPx: 0, quote: null, revision: initial.body.revision,
    });
    assert.equal(saved.status, 200);
    assert.equal((await httpJson(port, '/api/assistant/page-state')).body.draft, '');
    assert.equal((await httpJson(port, '/api/sessions/state-a/page-state')).body.draft, '工作会话草稿');

    // 选模按会话进行：工作会话有自己的选择与 revision，命令的 sessionId 必须一致。
    const options = await httpJson(port, '/api/sessions/state-a/model-selection');
    assert.equal(options.status, 200);
    assert.equal(options.body.selection.sessionId, 'state-a');
    const mismatched = await httpJson(port, '/api/sessions/state-a/model-selection/model', 'POST', {
      commandId: 'select-mismatch', sessionId: GLOBAL_ASSISTANT_SESSION_ID,
      revision: options.body.selection.revision, profileId: 'fixture-anthropic',
    });
    assert.equal(mismatched.status, 400);
    const switched = await httpJson(port, '/api/sessions/state-a/model-selection/model', 'POST', {
      commandId: 'select-a', sessionId: 'state-a',
      revision: options.body.selection.revision, profileId: 'fixture-anthropic',
    });
    assert.equal(switched.status, 200);
    assert.equal(switched.body.selection.profileId, 'fixture-anthropic');
    const globalSelection = await httpJson(port, '/api/assistant/model-selection');
    assert.equal(globalSelection.body.selection.profileId, 'fixture-openai');

    assert.equal((await httpJson(port, '/api/sessions/missing/session')).status, 404);
    await httpJson(port, '/api/sessions/state-a/archive', 'POST');
    assert.equal((await httpJson(port, '/api/sessions/state-a/page-state')).status, 404);
  } finally {
    await new Promise<void>((resolve) => app.server.close(() => resolve()));
    app.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('HTTP 归档后恢复：历史、工作目录与栈式关系不变，恢复后可以继续发送；已归档区可列出', async () => {
  const root = await mkdtemp(join(tmpdir(), 'multivac-session-restore-http-'));
  const adapter = new FakeCoordinatorAdapter({
    seedsHistory: (sessionId) => sessionId === GLOBAL_ASSISTANT_SESSION_ID,
  });
  const app = createMultivacApplication(testApplicationEnvironment(root), { coordinatorAdapter: adapter });
  await app.ready;
  await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const address = app.server.address();
  assert.ok(address && typeof address === 'object');
  const port = address.port;
  const texts = (page: { body: { messages: Array<{ role: string; text: string }> } }) =>
    page.body.messages.map((message) => `${message.role}:${message.text}`);
  try {
    const parent = (await httpJson(port, '/api/sessions', 'POST', { sessionId: 'rs-parent', title: '导航结构' })).body as WorkspaceSession;
    await httpJson(port, '/api/sessions/rs-parent/turns', 'POST', sendBody('rs-parent', 'rs-1', '顶栏只保留两个入口吗'));
    const parentPage = await httpJson(port, '/api/sessions/rs-parent/session');
    const reply = parentPage.body.messages.find((message: { role: string }) => message.role === 'assistant');
    const child = (await httpJson(port, '/api/sessions', 'POST', {
      sessionId: 'rs-child', title: '子话题', parent: {
        sessionId: 'rs-parent', quote: {
          sourceRuntimeSessionId: parentPage.body.runtimeSessionId, sourceRuntimeEntryId: reply.runtimeEntryId,
          sourceRole: 'assistant', text: '已处理当前消息', sourceSessionId: 'rs-parent',
        },
      },
    })).body as WorkspaceSession;

    // 归档父会话：默认列表与现场不再包含它，按需列出时带归档时间。
    await httpJson(port, '/api/workspaces/default/scene', 'PUT', {
      parallelCount: 2, slots: ['rs-parent', 'rs-child'], focusedSessionId: 'rs-parent',
      viewMode: 'parallel', widths: {}, barVisible: true,
    });
    const archived = await httpJson(port, '/api/sessions/rs-parent/archive', 'POST');
    assert.equal(archived.status, 200);
    assert.deepEqual((await httpJson(port, '/api/sessions')).body.sessions.map((session: WorkspaceSession) => session.sessionId), ['rs-child']);
    const withArchived = await httpJson(port, '/api/sessions?archived=include');
    assert.deepEqual(
      withArchived.body.sessions.map((session: WorkspaceSession) => [session.sessionId, session.archivedAt !== null]),
      [['rs-parent', true], ['rs-child', false]],
    );
    assert.equal((await httpJson(port, '/api/sessions?archived=only')).status, 400);
    const scene = await httpJson(port, '/api/workspaces/default/scene');
    assert.deepEqual(scene.body.scene.slots, ['rs-child']);
    assert.equal(scene.body.scene.focusedSessionId, null);
    assert.equal((await httpJson(port, '/api/sessions/rs-parent/session')).status, 404);

    // 恢复：回到原工作区，工作目录与父子关系不变，历史原样；重复恢复结果相同。
    const restored = await httpJson(port, '/api/sessions/rs-parent/restore', 'POST');
    assert.equal(restored.status, 200);
    assert.ok(Date.parse(restored.body.session.lastActivityAt) >= Date.parse(parent.createdAt));
    parent.lastActivityAt = restored.body.session.lastActivityAt;
    // 归档前已完成一轮，恢复后保留这轮的进展提示。
    parent.navigationRun = { processing: false, cursor: Number(parentPage.body.runTraces.at(-1).cursor) };
    parent.progressHint = '顶栏只保留两个入口吗';
    assert.deepEqual(restored.body, { session: parent, trashedDirectory: null });
    assert.deepEqual((await httpJson(port, '/api/sessions/rs-parent/restore', 'POST')).body.session, parent);
    assert.equal(statSync(parent.workingDirectory.path).isDirectory(), true);
    const listed = (await httpJson(port, '/api/sessions')).body.sessions as WorkspaceSession[];
    assert.deepEqual(listed.map((session) => [session.sessionId, session.parentSessionId]), [
      ['rs-parent', null], ['rs-child', 'rs-parent'],
    ]);
    assert.deepEqual(listed[1], child);
    const reopened = await httpJson(port, '/api/sessions/rs-parent/session');
    assert.equal(reopened.status, 200);
    assert.deepEqual(texts(reopened), texts(parentPage));
    assert.equal(reopened.body.runtimeSessionId, parentPage.body.runtimeSessionId);

    // 恢复后可以继续发送，新一轮在原工作目录中执行。
    const sent = await httpJson(port, '/api/sessions/rs-parent/turns', 'POST', sendBody('rs-parent', 'rs-2', '恢复后继续'));
    assert.equal(sent.status < 300, true);
    const after = await httpJson(port, '/api/sessions/rs-parent/session');
    assert.deepEqual(texts(after).slice(0, texts(parentPage).length), texts(parentPage));
    assert.ok(texts(after).includes('user:恢复后继续'));
    const continued = adapter.calls.filter((call) => call.method === 'continueSession' &&
      call.input.binding.assistantSessionId === 'rs-parent').at(-1);
    assert.ok(continued && continued.method === 'continueSession');
    assert.deepEqual(continued.input.workingDirectory, parent.workingDirectory);

    // 不存在的会话与全局 Multivac 会话明确报错。
    const missing = await httpJson(port, '/api/sessions/missing/restore', 'POST');
    assert.equal(missing.status, 404);
    assert.equal(missing.body.error.code, 'NOT_FOUND');
    const global = await httpJson(port, `/api/sessions/${GLOBAL_ASSISTANT_SESSION_ID}/restore`, 'POST');
    assert.equal(global.status, 400);
    assert.equal(global.body.error.code, 'INVALID_REQUEST');
  } finally {
    await new Promise<void>((resolve) => app.server.close(() => resolve()));
    app.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('HTTP 恢复前核对工作目录：挂载目录被移走或换成文件时返回 503 并写明原因，会话保持归档；放回后恢复成功', async () => {
  const root = await mkdtemp(join(tmpdir(), 'multivac-session-restore-mounted-'));
  const app = createMultivacApplication(testApplicationEnvironment(root));
  await app.ready;
  await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const address = app.server.address();
  assert.ok(address && typeof address === 'object');
  const port = address.port;
  const archivedAt = async () => ((await httpJson(port, '/api/sessions?workspace=all&archived=include')).body.sessions as WorkspaceSession[])
    .find((session) => session.sessionId === 'mounted-1')?.archivedAt;
  try {
    const mounted = join(root, 'code');
    mkdirSync(mounted);
    const created = await httpJson(port, '/api/projects', 'POST', { name: '挂载项目', directory: mounted });
    assert.equal(created.status, 201);
    const session = (await httpJson(port, '/api/sessions', 'POST', {
      sessionId: 'mounted-1', title: '修复', workspaceId: created.body.project.projectId,
    })).body as WorkspaceSession;
    assert.deepEqual(session.workingDirectory, { kind: 'project-mounted', path: mounted });
    writeFileSync(join(mounted, 'main.ts'), '代码');
    assert.equal((await httpJson(port, '/api/sessions/mounted-1/archive', 'POST')).status, 200);

    // 归档期间挂载目录被移走：恢复失败，原因写明目录不存在与路径；挂载目录不由 Multivac 补建。
    const away = join(root, 'code-moved');
    renameSync(mounted, away);
    const missing = await httpJson(port, '/api/sessions/mounted-1/restore', 'POST');
    assert.equal(missing.status, 503);
    assert.equal(missing.body.error.code, 'ASSISTANT_SESSION_UNAVAILABLE');
    assert.equal(missing.body.error.message, `未能恢复：工作目录不存在（可能已被移走或删除）：${mounted}。会话保持归档，目录可用后可以重试。`);
    assert.equal(existsSync(mounted), false);
    assert.notEqual(await archivedAt(), null);

    // 原路径被同名文件占用：同样拒绝。
    writeFileSync(mounted, '不是目录');
    const occupied = await httpJson(port, '/api/sessions/mounted-1/restore', 'POST');
    assert.equal(occupied.status, 503);
    assert.equal(occupied.body.error.message, `未能恢复：工作目录不是目录：${mounted}。会话保持归档，目录可用后可以重试。`);
    assert.notEqual(await archivedAt(), null);

    // 放回原处后恢复成功，文件原样。
    rmSync(mounted);
    renameSync(away, mounted);
    const restored = await httpJson(port, '/api/sessions/mounted-1/restore', 'POST');
    assert.equal(restored.status, 200);
    assert.deepEqual(restored.body, { session, trashedDirectory: null });
    assert.equal(await archivedAt(), null);
    assert.equal(readFileSync(join(mounted, 'main.ts'), 'utf8'), '代码');
  } finally {
    await new Promise<void>((resolve) => app.server.close(() => resolve()));
    app.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('重启后按会话中断上一进程遗留的回执，不影响其他会话', async () => {
  const root = await mkdtemp(join(tmpdir(), 'multivac-session-runtime-restart-'));
  // 模拟上一进程在运行中退出：工作会话已有注册记录与绑定，并留下一条未终结的发送回执。
  const { SqliteAssistantStore } = await import('../src/storage/sqlite-assistant-store.js');
  const { resolveMultivacDataPaths } = await import('../src/storage/data-paths.js');
  const paths = resolveMultivacDataPaths(testDataDir(root));
  const setup = new SqliteAssistantStore(paths.databasePath);
  setup.sessions.insertIfAbsent({
    sessionId: 'restart-a', title: '重启会话', kind: 'work', workspaceId: 'default',
    createdAt: '2026-09-25T00:00:00.000Z',
    workingDirectory: { kind: 'session-temp', path: join(testWorkRoot(root), 'sessions', '2026-09-25-重启会话-restarta') },
  });
  setup.bindings.insertIfAbsent({
    assistantSessionId: 'restart-a', harness: 'fake', runtimeSessionId: 'pi-fake-restart-a',
    runtimeSessionRef: join(paths.workSessionDir, 'pi-fake-restart-a.jsonl'), updatedAt: '2026-09-25T00:00:00.000Z',
    modelSource: 'base', modelProvider: 'fixture', modelId: 'gpt-fixture', modelProtocol: 'openai-responses',
    modelEndpoint: 'https://fixture.example/v1', modelResolvedEndpoint: 'https://fixture.example/v1',
  });
  setup.commands.createAccepted({
    commandId: 'orphan-a', assistantSessionId: 'restart-a', kind: 'send',
    payloadFingerprint: 'fingerprint', runtimeSessionId: 'pi-fake-restart-a',
  });
  setup.commands.markHandedToPi('orphan-a', 'prompt');
  setup.close();

  const app = createMultivacApplication(testApplicationEnvironment(root));
  await app.ready;
  await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const address = app.server.address();
  assert.ok(address && typeof address === 'object');
  try {
    // 工作会话按需恢复：首次访问前遗留回执保持原样，全局会话照常可用。
    assert.equal((await httpJson(address.port, '/api/assistant/session')).status, 200);
    assert.equal((await httpJson(address.port, '/api/sessions')).body.sessions[0].navigationRun, undefined);
    const inspection = new SqliteAssistantStore(paths.databasePath);
    assert.equal(inspection.commands.listNonTerminal('restart-a').length, 1);
    inspection.close();

    // 首次访问该会话时完成恢复，遗留回执被标记为中断。
    assert.equal((await httpJson(address.port, '/api/sessions/restart-a/session')).status, 200);
    const orphan = await httpJson(address.port, '/api/sessions/restart-a/commands/orphan-a');
    assert.equal(orphan.body.status, 'terminal');
    assert.equal(orphan.body.receipt.error.code, 'COMMAND_INTERRUPTED');
    assert.equal((await httpJson(address.port, '/api/sessions')).body.sessions[0].navigationRun.processing, false);
  } finally {
    await new Promise<void>((resolve) => app.server.close(() => resolve()));
    app.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('全局会话发送时附带焦点会话上下文：服务端读取标题与摘录交给 Pi，无效引用被拒绝', async () => {
  const root = await mkdtemp(join(tmpdir(), 'multivac-session-context-'));
  const adapter = new FakeCoordinatorAdapter({
    seedsHistory: (sessionId) => sessionId === GLOBAL_ASSISTANT_SESSION_ID,
  });
  const app = createMultivacApplication(
    testApplicationEnvironment(root),
    { coordinatorAdapter: adapter },
  );
  await app.ready;
  await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const address = app.server.address();
  assert.ok(address && typeof address === 'object');
  const port = address.port;
  const sendGlobal = (commandId: string, contextRefs: unknown[]) => httpJson(port, '/api/assistant/turns', 'POST', {
    commandId, assistantSessionId: GLOBAL_ASSISTANT_SESSION_ID, text: '这个会话下一步做什么？', contextRefs,
  });
  try {
    await httpJson(port, '/api/sessions', 'POST', { sessionId: 'focus-a', title: '梳理导航结构' });
    await httpJson(port, '/api/sessions/focus-a/turns', 'POST', sendBody('focus-a', 'focus-seed', '先看顶栏的信息层级'));

    const sent = await sendGlobal('context-ok', [{ kind: 'workspace-session', sessionId: 'focus-a' }]);
    assert.equal(sent.status, 200);
    const prompt = adapter.calls.filter((call) => call.method === 'prompt' && call.assistantSessionId === GLOBAL_ASSISTANT_SESSION_ID).at(-1);
    assert.ok(prompt?.method === 'prompt' && prompt.context?.current?.kind === 'focused-session');
    const { current } = prompt.context;
    assert.equal(current.sessionId, 'focus-a');
    assert.equal(current.title, '梳理导航结构');
    assert.match(current.excerpt, /用户：先看顶栏的信息层级/u);

    // 没有焦点引用时仍应显式传递全局项目的空关联，不能沿用上一轮会话摘录。
    const empty = await sendGlobal('context-none', []);
    assert.equal(empty.status, 200);
    const plain = adapter.calls.filter(call => call.method === 'prompt' && call.assistantSessionId === GLOBAL_ASSISTANT_SESSION_ID).at(-1);
    assert.ok(plain?.method === 'prompt');
    assert.equal(plain.context?.current, undefined);
    assert.equal(plain.context?.inherited, undefined);
    assert.equal(plain.context?.associatedProject, null);

    // 不存在、已归档、自身或全局会话都会在受理前被拒绝，不建立回执。
    const promptsBefore = adapter.calls.filter((call) => call.method === 'prompt').length;
    for (const [commandId, sessionId] of [
      ['context-missing', 'missing'], ['context-global', GLOBAL_ASSISTANT_SESSION_ID],
    ] as const) {
      const rejected = await sendGlobal(commandId, [{ kind: 'workspace-session', sessionId }]);
      assert.equal(rejected.status, 400, commandId);
      assert.equal((await httpJson(port, `/api/assistant/commands/${commandId}`)).body.status, 'unknown');
    }
    await httpJson(port, '/api/sessions/focus-a/archive', 'POST');
    assert.equal((await sendGlobal('context-archived', [{ kind: 'workspace-session', sessionId: 'focus-a' }])).status, 400);
    // 工作会话本身不接受上下文引用。
    const workWithContext = await httpJson(port, '/api/sessions', 'POST', { sessionId: 'focus-b', title: '另一个会话' })
      .then(() => httpJson(port, '/api/sessions/focus-b/turns', 'POST', {
        ...sendBody('focus-b', 'work-context', '正文'), contextRefs: [{ kind: 'workspace-session', sessionId: 'focus-a' }],
      }));
    assert.equal(workWithContext.status, 400);
    assert.equal(adapter.calls.filter((call) => call.method === 'prompt').length, promptsBefore);
  } finally {
    await new Promise<void>((resolve) => app.server.close(() => resolve()));
    app.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('跨会话引用：服务端核对来源会话与消息归属，来源随消息保存，伪造来源被拒绝', async () => {
  const root = await mkdtemp(join(tmpdir(), 'multivac-cross-quote-'));
  const adapter = new FakeCoordinatorAdapter({
    seedsHistory: (sessionId) => sessionId === GLOBAL_ASSISTANT_SESSION_ID,
  });
  const app = createMultivacApplication(
    testApplicationEnvironment(root),
    { coordinatorAdapter: adapter },
  );
  await app.ready;
  await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const address = app.server.address();
  assert.ok(address && typeof address === 'object');
  const port = address.port;
  try {
    await httpJson(port, '/api/sessions', 'POST', { sessionId: 'quote-src', title: '导航结构' });
    await httpJson(port, '/api/sessions/quote-src/turns', 'POST', sendBody('quote-src', 'quote-seed', '顶栏怎么设计'));
    const sourcePage = await httpJson(port, '/api/sessions/quote-src/session');
    const reply = sourcePage.body.messages.find((message: { role: string }) => message.role === 'assistant');
    const quote = {
      sourceRuntimeSessionId: sourcePage.body.runtimeSessionId, sourceRuntimeEntryId: reply.runtimeEntryId, sourceRole: 'assistant',
      text: 'Fake Multivac', sourceSessionId: 'quote-src', sourceTitle: '客户端提供的名称',
    };
    const sendQuote = (commandId: string, value: unknown) => httpJson(port, '/api/assistant/turns', 'POST', {
      commandId, assistantSessionId: GLOBAL_ASSISTANT_SESSION_ID, text: '这个怎么落地？', contextRefs: [], quote: value,
    });

    const sent = await sendQuote('cross-ok', quote);
    assert.equal(sent.status, 200);
    const prompt = adapter.calls.filter((call) => call.method === 'prompt').at(-1);
    assert.ok(prompt && 'quote' in prompt && prompt.quote?.source);
    // 会话名以注册表为准，不采用客户端提供的名称。
    assert.deepEqual(prompt.quote.source, {
      sessionId: 'quote-src', title: '导航结构', runtimeSessionId: sourcePage.body.runtimeSessionId,
    });

    // 来源随消息保存，刷新后仍能展示“来自「会话名」”。
    const history = await httpJson(port, '/api/assistant/session?limit=100');
    const sentMessage = history.body.messages.findLast((message: { role: string }) => message.role === 'user');
    assert.equal(sentMessage.quote.sourceSessionId, 'quote-src');
    assert.equal(sentMessage.quote.sourceTitle, '导航结构');
    assert.equal(sentMessage.quote.sourceRuntimeSessionId, sourcePage.body.runtimeSessionId);

    // 同一 commandId 换来源判为冲突。
    const conflict = await sendQuote('cross-ok', { ...quote, sourceSessionId: 'other' });
    assert.equal(conflict.status, 409);

    // 伪造来源会话、消息或 Pi session 都在受理前被拒绝。
    for (const [commandId, forged] of [
      ['cross-missing-session', { ...quote, sourceSessionId: 'missing' }],
      ['cross-missing-entry', { ...quote, sourceRuntimeEntryId: 'entry-missing' }],
      ['cross-wrong-pi', { ...quote, sourceRuntimeSessionId: 'pi-forged' }],
      ['cross-no-source', { ...quote, sourceSessionId: undefined }],
    ] as const) {
      const rejected = await sendQuote(commandId, forged);
      assert.equal(rejected.status, 400, commandId);
      assert.equal((await httpJson(port, `/api/assistant/commands/${commandId}`)).body.status, 'unknown');
    }
    await httpJson(port, '/api/sessions/quote-src/archive', 'POST');
    assert.equal((await sendQuote('cross-archived', quote)).status, 400);
  } finally {
    await new Promise<void>((resolve) => app.server.close(() => resolve()));
    app.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('栈式深入：子会话记录父会话与来源，首轮承接父会话背景，父会话不被改写', async () => {
  const root = await mkdtemp(join(tmpdir(), 'multivac-stack-'));
  const adapter = new FakeCoordinatorAdapter({
    seedsHistory: (sessionId) => sessionId === GLOBAL_ASSISTANT_SESSION_ID,
  });
  const start = async () => {
    const app = createMultivacApplication(
      testApplicationEnvironment(root),
      { coordinatorAdapter: adapter },
    );
    await app.ready;
    await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve));
    const address = app.server.address();
    assert.ok(address && typeof address === 'object');
    return { port: address.port, app };
  };
  const { port, app } = await start();
  try {
    const project = await httpJson(port, '/api/projects', 'POST', { name: '导航项目' });
    assert.equal(project.status, 201);
    const { project: { projectId }, workspace: { workspaceId } } = project.body;
    assert.equal((await httpJson(port, '/api/sessions', 'POST', { sessionId: 'stack-parent', title: '导航结构', workspaceId })).status, 201);
    const daily = await httpJson(port, '/api/daily', 'POST', {
      kind: 'create', commandId: 'stack-daily', items: [{
        title: '调整顶栏', projectId, source: null, date: null, time: null, deadline: null, important: false,
      }],
    });
    assert.equal(daily.status, 200);
    const { id: dailyId, title: dailyTitle } = daily.body.items[0];
    await httpJson(port, '/api/sessions/stack-parent/turns', 'POST', sendBody('stack-parent', 'stack-seed', '顶栏只保留两个入口吗'));
    const parentPage = await httpJson(port, '/api/sessions/stack-parent/session');
    const reply = parentPage.body.messages.find((message: { role: string }) => message.role === 'assistant');
    const quote = {
      sourceRuntimeSessionId: parentPage.body.runtimeSessionId, sourceRuntimeEntryId: reply.runtimeEntryId,
      sourceRole: 'assistant', text: '已处理当前消息', sourceSessionId: 'stack-parent',
    };

    const child = await httpJson(port, '/api/sessions', 'POST', {
      sessionId: 'stack-child', title: '已处理当前消息', parent: { sessionId: 'stack-parent', quote },
    });
    assert.equal(child.status, 201);
    assert.equal(child.body.parentSessionId, 'stack-parent');
    assert.equal(child.body.originText, '已处理当前消息');
    assert.equal(child.body.workspaceId, workspaceId);
    assert.equal(child.body.workingDirectory.kind, 'project-managed');
    assert.equal(statSync(child.body.workingDirectory.path).isDirectory(), true);
    // 选中内容作为来自父会话的引用放进子会话输入区。
    const seeded = await httpJson(port, '/api/sessions/stack-child/page-state');
    assert.deepEqual(seeded.body.quote, { ...quote, sourceTitle: '导航结构' });
    // 用户移除引用后，重试新建不会再次写入。
    await httpJson(port, '/api/sessions/stack-child/page-state', 'PUT', {
      draft: '', anchorEntryId: null, anchorOffsetPx: 0, quote: null, revision: seeded.body.revision,
    });
    // 重试幂等；同 id 换父会话判为冲突。
    assert.equal((await httpJson(port, '/api/sessions', 'POST', {
      sessionId: 'stack-child', title: '已处理当前消息', parent: { sessionId: 'stack-parent', quote },
    })).status, 200);
    assert.equal((await httpJson(port, '/api/sessions/stack-child/page-state')).body.quote, null);
    assert.equal((await httpJson(port, '/api/sessions', 'POST', {
      sessionId: 'stack-child', title: '已处理当前消息',
    })).status, 409);
    // 伪造选中内容或父会话被拒绝。
    for (const [sessionId, parent] of [
      ['stack-forged-entry', { sessionId: 'stack-parent', quote: { ...quote, sourceRuntimeEntryId: 'missing' } }],
      ['stack-forged-parent', { sessionId: 'missing', quote }],
      ['stack-global-parent', { sessionId: GLOBAL_ASSISTANT_SESSION_ID, quote }],
    ] as const) {
      const rejected = await httpJson(port, '/api/sessions', 'POST', { sessionId, title: '伪造', parent });
      assert.equal(rejected.status, 400, sessionId);
    }

    // 子会话首轮同时附带继承背景和显式引用；之后的发送不再附带。
    assert.equal((await httpJson(port, '/api/sessions/stack-child/turns', 'POST', {
      ...sendBody('stack-child', 'child-1', '展开讲讲'), contextRefs: [{ kind: 'daily-items', itemIds: [dailyId] }],
    })).status, 200);
    const first = adapter.calls.find((call) => call.method === 'prompt' && call.assistantSessionId === 'stack-child');
    assert.ok(first?.method === 'prompt' && first.context?.inherited, '首轮必须收到父会话背景');
    assert.equal(first.context.inherited.title, '导航结构');
    assert.equal(first.context.inherited.selection, '已处理当前消息');
    assert.match(first.context.inherited.excerpt, /用户：顶栏只保留两个入口吗/u);
    assert.ok(first.context.current?.kind === 'daily-items');
    assert.deepEqual(first.context.current.items.map(({ id, title }) => ({ id, title })), [{ id: dailyId, title: dailyTitle }]);
    await httpJson(port, '/api/sessions/stack-child/turns', 'POST', sendBody('stack-child', 'child-2', '继续'));
    const second = adapter.calls.filter((call) => call.method === 'prompt' && call.assistantSessionId === 'stack-child')[1];
    assert.ok(second && !('context' in second && second.context));

    // 父会话内容不变，子会话结论不写回。
    const parentAfter = await httpJson(port, '/api/sessions/stack-parent/session');
    assert.deepEqual(parentAfter.body.messages, parentPage.body.messages);

    // 再深入一层：孙会话的父会话是子会话。
    const childPage = await httpJson(port, '/api/sessions/stack-child/session');
    const childReply = childPage.body.messages.find((message: { role: string }) => message.role === 'assistant');
    const grandchild = await httpJson(port, '/api/sessions', 'POST', {
      sessionId: 'stack-grandchild', title: '孙会话', parent: {
        sessionId: 'stack-child', quote: {
          sourceRuntimeSessionId: childPage.body.runtimeSessionId, sourceRuntimeEntryId: childReply.runtimeEntryId,
          sourceRole: 'assistant', text: 'Fake',
        },
      },
    });
    assert.equal(grandchild.status, 201);
    const listed = await httpJson(port, `/api/sessions?workspace=${workspaceId}`);
    assert.deepEqual(
      listed.body.sessions.map((session: { sessionId: string; parentSessionId: string | null }) =>
        [session.sessionId, session.parentSessionId]),
      [['stack-parent', null], ['stack-child', 'stack-parent'], ['stack-grandchild', 'stack-child']],
    );
  } finally {
    await new Promise<void>((resolve) => app.server.close(() => resolve()));
    app.close();
  }

  // 重启后栈式关系保留。
  const restarted = createMultivacApplication(testApplicationEnvironment(root));
  await restarted.ready;
  await new Promise<void>((resolve) => restarted.server.listen(0, '127.0.0.1', resolve));
  const address = restarted.server.address();
  assert.ok(address && typeof address === 'object');
  try {
    const listed = await httpJson(address.port, '/api/sessions?workspace=all');
    const child = listed.body.sessions.find((session: { sessionId: string }) => session.sessionId === 'stack-child');
    assert.equal(child.parentSessionId, 'stack-parent');
    assert.equal(child.originText, '已处理当前消息');
    assert.equal(statSync(child.workingDirectory.path).isDirectory(), true);
  } finally {
    await new Promise<void>((resolve) => restarted.server.close(() => resolve()));
    restarted.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('日常事项草稿只允许项目工作会话写入，拒绝同 ID 的不同标题', async () => {
  const root = await mkdtemp(join(tmpdir(), 'multivac-daily-draft-'));
  const app = createMultivacApplication(testApplicationEnvironment(root), { coordinatorAdapter: new FakeCoordinatorAdapter() });
  await app.ready;
  await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const address = app.server.address();
  assert.ok(address && typeof address === 'object');
  const { port } = address;
  try {
    const project = await httpJson(port, '/api/projects', 'POST', { name: '草稿项目' });
    assert.equal(project.status, 201);
    const { workspace: { workspaceId } } = project.body;
    assert.equal((await httpJson(port, '/api/sessions', 'POST', { sessionId: 'project-draft', title: '项目会话', workspaceId })).status, 201);
    assert.equal((await httpJson(port, '/api/sessions', 'POST', { sessionId: 'personal-draft', title: '个人会话' })).status, 201);
    const label = { id: 'daily', title: '修复'.repeat(100) };
    const draft = { draft: '本轮讨论', anchorEntryId: null, anchorOffsetPx: 0, revision: 0 };
    const put = (sessionId: string, dailyItems: unknown) => httpJson(port, `/api/sessions/${sessionId}/page-state`, 'PUT', { ...draft, dailyItems });
    assert.equal((await put('personal-draft', [label])).status, 400, '个人会话不能写日常事项草稿');
    assert.equal((await put('personal-draft', null)).status, 200);
    assert.equal((await put('project-draft', [label, { ...label, title: '同 ID 的不同标题' }])).status, 400);
    assert.equal((await put('project-draft', [{ ...label, title: `${label.title}长` }])).status, 400);
    assert.equal((await put('project-draft', [])).status, 400);
    assert.equal((await put('project-draft', [null])).status, 400);
    assert.equal((await put('project-draft', [label, { id: 'another', title: label.title }])).status, 200);
    assert.deepEqual((await httpJson(port, '/api/sessions/project-draft/page-state')).body.dailyItems, [label, { id: 'another', title: label.title }]);
  } finally {
    await new Promise<void>((resolve) => app.server.close(() => resolve()));
    app.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('日常首条真实消息推进事项，多会话完成与撤销不覆盖手动归档', async () => {
  const root = await mkdtemp(join(tmpdir(), 'daily-session-'));
  const app = createMultivacApplication(testApplicationEnvironment(root));
  try {
    await app.ready;
    await new Promise<void>(resolve => app.server.listen(0, '127.0.0.1', resolve));
    const address = app.server.address();
    assert.ok(address && typeof address === 'object');
    const post = async (path: string, body?: unknown) => {
      const response = await httpJson(address.port, `/api/${path}`, 'POST', body);
      assert.equal(response.status, 200, JSON.stringify(response.body));
      return response.body;
    };
    const draft = { title: '检查归档', date: null, time: null, deadline: null, important: false, projectId: null, source: null };
    const { id } = (await post('daily', { kind: 'create', commandId: 'item', items: [draft] })).items[0];
    const open = async (revision: number): Promise<string> => (await post('daily/session', {
      id, revision, commandId: `open-${revision}`,
    })).session.sessionId;
    const a = await open(1);
    assert.equal(await open(1), a);
    const b = await open(2);
    assert.notEqual(a, b);
    const later = (await httpJson(address.port, '/api/daily?view=later')).body.items[0];
    assert.deepEqual([later.revision, later.phase.state], [3, 'todo']);
    await post(`sessions/${a}/turns`, sendBody(a, 'first', '开始工作'));
    const doing = (await httpJson(address.port, '/api/daily?view=doing')).body.items[0];
    assert.deepEqual([doing?.revision, doing?.id], [4, id]);
    const complete = (revision: number, completed: boolean) => post('daily', {
      kind: 'complete', commandId: `complete-${revision}`, id, revision, completed, confirmRunning: true,
    });
    const archived = async () => {
      const list = (await httpJson(address.port, '/api/sessions?archived=include')).body;
      assert.ok(checkSchema(WorkspaceSessionListResponseSchema, list));
      return new Set(list.sessions.filter(s => s.archivedAt).map(s => s.sessionId));
    };
    await complete(4, true);
    assert.deepEqual(await archived(), new Set([a, b]));
    await post(`sessions/${b}/restore`);
    await post(`sessions/${b}/archive`);
    await complete(5, false);
    assert.deepEqual(await archived(), new Set([b]));
    await complete(6, true);
    const c = await open(7);
    assert.ok(c);
    assert.deepEqual(await archived(), new Set([a, b]));
    await complete(8, false);
    assert.deepEqual(await archived(), new Set([b]));
  } finally {
    app.server.closeAllConnections();
    await new Promise<void>(resolve => app.server.close(() => resolve()));
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});
