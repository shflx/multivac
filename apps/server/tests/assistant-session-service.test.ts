import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import type {
  AssistantMessageView,
  AssistantPageState,
  CoordinatorRuntimeConfig,
  CoordinatorSessionBinding,
} from '@multivac/contracts';
import { AssistantSessionService, AssistantSessionServiceError } from '../src/application/assistant-session-service.js';
import { SessionWorkingDirectories, WorkingDirectoryUnavailableError } from '../src/application/session-working-directories.js';
import type {
  AssistantPageStateRepository,
  AssistantSessionBindingRepository,
} from '../src/modules/sessions/assistant-session.js';
import { AssistantPageStateRevisionConflictError } from '../src/modules/sessions/assistant-session.js';
import { resolveMultivacWorkPaths } from '../src/modules/sessions/work-paths.js';
import { FakeCoordinatorAdapter } from '../src/runtime/executors/fake-coordinator-adapter.js';
import { PiCoordinatorAdapter } from '../src/runtime/executors/pi-coordinator-adapter.js';
import { SqliteAssistantStore } from '../src/storage/sqlite-assistant-store.js';
import { testDataDir, testWorkRoot } from './fixtures/test-environment.js';

const config: CoordinatorRuntimeConfig = {
  systemPrompt: '你是 Multivac。',
  authorizedContext: [],
  model: { provider: 'fake', modelId: 'fake', thinkingLevel: 'off' },
  retry: { enabled: false, maxRetries: 0, baseDelayMs: 0 },
  compaction: { enabled: false, reserveTokens: 1_000, keepRecentTokens: 2_000 },
};

class MemoryBindingRepository implements AssistantSessionBindingRepository {
  binding: CoordinatorSessionBinding | undefined;

  constructor(binding?: CoordinatorSessionBinding) {
    this.binding = binding;
  }

  get() {
    return this.binding;
  }

  insertIfAbsent(binding: CoordinatorSessionBinding) {
    const inserted = this.binding === undefined;
    this.binding ??= binding;
    return { binding: this.binding, inserted };
  }
}

class MemoryPageStateRepository implements AssistantPageStateRepository {
  state: AssistantPageState = { draft: '', anchorEntryId: null, anchorOffsetPx: 0, revision: 0 };

  get() {
    return this.state;
  }

  save(_assistantSessionId: string, state: AssistantPageState) {
    if (state.revision !== this.state.revision) {
      throw new AssistantPageStateRevisionConflictError(this.state);
    }
    if (
      state.draft === this.state.draft &&
      state.anchorEntryId === this.state.anchorEntryId &&
      state.anchorOffsetPx === this.state.anchorOffsetPx
    ) {
      return this.state;
    }
    this.state = { ...state, revision: state.revision + 1 };
    return this.state;
  }
}

function history(count: number): AssistantMessageView[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `fixture:${index + 1}`,
    runtimeSessionId: 'fixture',
    runtimeEntryId: `entry-${index + 1}`,
    role: index % 2 === 0 ? 'user' : 'assistant',
    text: `消息 ${index + 1}`,
    createdAt: '2026-09-14T08:00:00.000Z',
  }));
}

function service(
  adapter: FakeCoordinatorAdapter,
  bindings = new MemoryBindingRepository(),
  pageStates = new MemoryPageStateRepository(),
) {
  return new AssistantSessionService({
    resolveWorkingDirectory: () => ({ kind: 'session-temp', path: '/workspace' }),
    adapter,
    bindingRepository: bindings,
    pageStateRepository: pageStates,
    runtimeConfig: config,
  });
}

test('初始化缺少模型或认证时提示检查默认模型，隐藏底层详情并允许修正后重试', async () => {
  for (const [code, reason] of [['MODEL_AUTH_UNAVAILABLE', '缺少可用认证'], ['MODEL_NOT_FOUND', '找不到当前会话的模型']] as const) {
    const adapter = new FakeCoordinatorAdapter();
    const ready = adapter.continueRecentSession.bind(adapter);
    const bindings = new MemoryBindingRepository();
    const target = service(adapter, bindings);
    adapter.continueRecentSession = async () => ({ ok: false, error: { code, message: 'private-provider-detail' } });

    await assert.rejects(target.initialize(), (error: unknown) => error instanceof AssistantSessionServiceError &&
      error.code === 'ASSISTANT_SESSION_UNAVAILABLE' && error.message.includes(reason) &&
      error.message.includes('设为默认') && !error.message.includes('private-provider-detail'));
    assert.equal(bindings.binding, undefined);
    adapter.continueRecentSession = ready;
    assert.deepEqual(await target.initialize(), bindings.binding);
  }
});

test('首次初始化幂等接续最近会话并写入固定 binding', async () => {
  const adapter = new FakeCoordinatorAdapter();
  const bindings = new MemoryBindingRepository();
  const target = service(adapter, bindings);

  const [first, second] = await Promise.all([target.initialize(), target.initialize()]);

  assert.deepEqual(first, second);
  assert.equal(first.assistantSessionId, 'global-coordinator');
  assert.deepEqual(adapter.calls.map((call) => call.method), ['continueRecentSession']);
  assert.deepEqual(bindings.binding, first);
});

test('仅新会话消费默认模型，已有 binding 固定创建时模型', async () => {
  const newAdapter = new FakeCoordinatorAdapter();
  const newService = new AssistantSessionService({
    resolveWorkingDirectory: () => ({ kind: 'session-temp', path: '/workspace' }),
    adapter: newAdapter,
    bindingRepository: new MemoryBindingRepository(),
    pageStateRepository: new MemoryPageStateRepository(),
    runtimeConfig: config,
    resolveNewSessionRuntimeConfig: async () => ({
      ...config,
      model: { ...config.model, provider: 'new-default', modelId: 'new-model' },
    }),
  });
  const newBinding = await newService.initialize();
  const createCall = newAdapter.calls.find((call) => call.method === 'continueRecentSession');
  assert.ok(createCall?.method === 'continueRecentSession');
  assert.deepEqual(createCall.input.config.model, config.model);
  assert.equal(newBinding.modelProvider, 'new-default');
  assert.equal(newBinding.modelId, 'new-model');

  let resolverCalled = false;
  const existingAdapter = new FakeCoordinatorAdapter();
  const existingBinding = {
    assistantSessionId: 'global-coordinator', harness: 'fake',
    runtimeSessionId: 'pi-existing-model',
    runtimeSessionRef: '/existing/model.jsonl',
    updatedAt: '2026-09-16T08:00:00.000Z',
    modelProvider: 'stored-provider',
    modelId: 'stored-model',
  };
  const existingService = new AssistantSessionService({
    resolveWorkingDirectory: () => ({ kind: 'session-temp', path: '/workspace' }),
    adapter: existingAdapter,
    bindingRepository: new MemoryBindingRepository(existingBinding),
    pageStateRepository: new MemoryPageStateRepository(),
    runtimeConfig: config,
    resolveNewSessionRuntimeConfig: async () => {
      resolverCalled = true;
      return { ...config, model: { ...config.model, provider: 'later', modelId: 'later' } };
    },
  });
  await existingService.initialize();
  const restoreCall = existingAdapter.calls.find((call) => call.method === 'continueSession');
  assert.ok(restoreCall?.method === 'continueSession');
  assert.deepEqual(restoreCall.input.config.model, {
    source: 'base',
    provider: 'stored-provider', modelId: 'stored-model', thinkingLevel: 'off',
  });
  assert.equal(resolverCalled, false);
});

test('无 SQLite binding 但 Pi 有历史时不读取新默认并固定历史模型', async () => {
  let resolverCalled = false;
  const adapter = new FakeCoordinatorAdapter({
    continueRecentResumesExisting: true,
    recentSessionModel: {
      provider: 'historical-provider',
      modelId: 'historical-model',
      thinkingLevel: 'low',
    },
    history: history(2),
  });
  const target = new AssistantSessionService({
    resolveWorkingDirectory: () => ({ kind: 'session-temp', path: '/workspace' }),
    adapter,
    bindingRepository: new MemoryBindingRepository(),
    pageStateRepository: new MemoryPageStateRepository(),
    runtimeConfig: config,
    resolveNewSessionRuntimeConfig: async () => {
      resolverCalled = true;
      return { ...config, model: { ...config.model, provider: 'new-default', modelId: 'new-model' } };
    },
  });

  const binding = await target.initialize();
  assert.equal(resolverCalled, false);
  assert.equal(binding.modelProvider, 'historical-provider');
  assert.equal(binding.modelId, 'historical-model');
  assert.equal(binding.modelProtocol, undefined);
  assert.deepEqual(adapter.calls.map((call) => call.method), ['continueRecentSession']);
});

test('已有绑定只按 binding open，失败时不创建替代会话', async () => {
  const binding = {
    assistantSessionId: 'global-coordinator', harness: 'fake',
    runtimeSessionId: 'pi-existing',
    runtimeSessionRef: '/existing/pi.jsonl',
    updatedAt: '2026-09-14T08:00:00.000Z',
  };
  class FailingAdapter extends FakeCoordinatorAdapter {
    override async continueSession() {
      return {
        ok: false as const,
        error: {
          code: 'SESSION_OPEN_FAILED' as const,
          message: 'open failed',
          recoverableBinding: binding,
        },
      };
    }
  }
  const adapter = new FailingAdapter();
  const target = service(adapter, new MemoryBindingRepository(binding));

  await assert.rejects(target.initialize(), (error: unknown) => {
    assert.ok(error instanceof AssistantSessionServiceError);
    assert.equal(error.code, 'ASSISTANT_SESSION_RECOVERY_FAILED');
    return true;
  });
  assert.equal(adapter.calls.some((call) => call.method === 'continueRecentSession'), false);
});

test('分页使用排他 entry 游标并保持 branch 顺序和去重', async () => {
  const adapter = new FakeCoordinatorAdapter({ history: [...history(6), history(1)[0]!] });
  const target = service(adapter);

  const latest = await target.getSessionPage({ limit: 3 });
  assert.deepEqual(latest.messages.map((message) => message.runtimeEntryId), [
    'entry-4', 'entry-5', 'entry-6',
  ]);
  assert.equal(latest.hasMore, true);
  assert.equal(latest.nextBefore, 'entry-4');

  const earlier = await target.getSessionPage({ before: 'entry-4', limit: 3 });
  assert.deepEqual(earlier.messages.map((message) => message.runtimeEntryId), [
    'entry-1', 'entry-2', 'entry-3',
  ]);
  assert.equal(earlier.hasMore, false);
  await assert.rejects(
    target.getSessionPage({ before: 'missing', limit: 3 }),
    (error: unknown) => error instanceof AssistantSessionServiceError && error.code === 'INVALID_CURSOR',
  );
});

test('并发初始化 loser 释放候选并恢复 winner binding', async () => {
  const winner = {
    assistantSessionId: 'global-coordinator',
    harness: 'fake',
    runtimeSessionId: 'pi-winner',
    runtimeSessionRef: '/winner/pi.jsonl',
    updatedAt: '2026-09-14T08:00:00.000Z',
  };
  const bindings = new MemoryBindingRepository();
  bindings.insertIfAbsent = () => ({ binding: winner, inserted: false });
  const adapter = new FakeCoordinatorAdapter();

  const initialized = await service(adapter, bindings).initialize();

  assert.deepEqual(initialized, winner);
  assert.deepEqual(adapter.calls.map((call) => call.method), [
    'continueRecentSession', 'disposeSession', 'continueSession',
  ]);
});

test('页面状态保存 revision 冲突映射为稳定应用错误', async () => {
  const pageStates = new MemoryPageStateRepository();
  const target = service(new FakeCoordinatorAdapter(), new MemoryBindingRepository(), pageStates);
  const saved = await target.putPageState({
    draft: '草稿', anchorEntryId: 'entry-1', anchorOffsetPx: 12, revision: 0,
  });
  assert.equal(saved.revision, 1);
  await assert.rejects(
    target.putPageState({ draft: '旧草稿', anchorEntryId: null, anchorOffsetPx: 0, revision: 0 }),
    (error: unknown) => error instanceof AssistantSessionServiceError && error.code === 'PAGE_STATE_CONFLICT',
  );
});

test('工作目录（如任务 worktree）被删除后，已有绑定会话的只读查询可降级展示历史，启动与写入仍拦截并保留原因', async () => {
  const missingWorktree = '/tmp/multivac-deleted-worktree';
  const adapter = new FakeCoordinatorAdapter({
    sessionId: 'pi-task-1',
    sessionRef: '/persisted/pi-task-1.jsonl',
    history: history(3),
  });
  const bindings = new MemoryBindingRepository();
  const pageStates = new MemoryPageStateRepository();
  let worktreeExists = true;
  const createTarget = () => new AssistantSessionService({
    assistantSessionId: 'task-session-1',
    kind: 'work',
    adapter,
    bindingRepository: bindings,
    pageStateRepository: pageStates,
    runtimeConfig: config,
    resolveWorkingDirectory: () => {
      if (!worktreeExists) {
        throw new WorkingDirectoryUnavailableError('任务 worktree 目录不存在，可能已被移动或移除', missingWorktree);
      }
      return { kind: 'worktree', path: missingWorktree };
    },
  });

  // 先正常初始化建立绑定，随后释放运行时并删除 worktree（模拟重启或运行时释放后目录被删）。
  const binding = await createTarget().initialize();
  adapter.disposeSession(binding.assistantSessionId);
  adapter.calls.length = 0;
  worktreeExists = false;

  const target = createTarget();

  // 只读接口降级读取持久化历史与页面状态，不启动运行时。
  const page = await target.getSessionPage({ limit: 10 });
  assert.equal(page.runtimeSessionId, binding.runtimeSessionId);
  assert.deepEqual(page.messages.map((message) => message.runtimeEntryId), ['entry-1', 'entry-2', 'entry-3']);
  assert.equal(adapter.calls.some((call) => call.method === 'continueSession'), false);

  const state = await target.getPageState();
  assert.equal(state.revision, 0);

  const tools = await target.listToolExecutions({});
  assert.deepEqual(tools.tools, []);

  // 启动运行时和写入操作仍被拒绝，并保留原始 worktree 错误原因与路径。
  await assert.rejects(
    target.initialize(),
    (error: unknown) =>
      error instanceof AssistantSessionServiceError &&
      error.code === 'ASSISTANT_SESSION_UNAVAILABLE' &&
      error.message.includes('任务 worktree 目录不存在') &&
      error.message.includes(missingWorktree),
  );
  await assert.rejects(
    target.putPageState({ draft: '草稿', anchorEntryId: null, anchorOffsetPx: 0, revision: 0 }),
    (error: unknown) =>
      error instanceof AssistantSessionServiceError &&
      error.code === 'ASSISTANT_SESSION_UNAVAILABLE' &&
      error.message.includes(missingWorktree),
  );

  // 运行时已释放时不再降级读取。
  target.close();
  await assert.rejects(
    target.getSessionPage({ limit: 10 }),
    (error: unknown) =>
      error instanceof AssistantSessionServiceError &&
      error.code === 'ASSISTANT_SESSION_UNAVAILABLE' &&
      error.message === '会话运行时已释放，请重试。',
  );
});

test('从未建立绑定的会话在工作目录不可用时，只读查询仍报错并保留原始原因', async () => {
  const missingWorktree = '/tmp/multivac-never-initialized-worktree';
  const target = new AssistantSessionService({
    assistantSessionId: 'task-session-new',
    kind: 'work',
    adapter: new FakeCoordinatorAdapter(),
    bindingRepository: new MemoryBindingRepository(),
    pageStateRepository: new MemoryPageStateRepository(),
    runtimeConfig: config,
    resolveWorkingDirectory: () => {
      throw new WorkingDirectoryUnavailableError('任务 worktree 目录不存在', missingWorktree);
    },
  });

  await assert.rejects(
    target.getSessionPage({ limit: 10 }),
    (error: unknown) =>
      error instanceof AssistantSessionServiceError &&
      error.code === 'ASSISTANT_SESSION_UNAVAILABLE' &&
      error.message.includes(missingWorktree),
  );
});

test('真实 Pi：任务 worktree 删除后仍可只读展示历史消息，但拒绝初始化运行时', async () => {
  const root = await mkdtemp(join(tmpdir(), 'multivac-worktree-readonly-'));
  const dataDir = testDataDir(root);
  const agentDir = join(dataDir, 'pi-agent');
  const sessionDir = join(dataDir, 'pi-sessions', 'work');
  const workPaths = resolveMultivacWorkPaths(testWorkRoot(root), dataDir);
  const store = new SqliteAssistantStore(join(dataDir, 'multivac.sqlite'));
  const adapter = new PiCoordinatorAdapter({ agentDir, sessionDir });
  try {
    const worktreePath = join(root, 'task-worktree');
    mkdirSync(worktreePath, { recursive: true });
    mkdirSync(sessionDir, { recursive: true });

    const manager = SessionManager.create(worktreePath, sessionDir);
    manager.appendMessage({ role: 'user', content: '请排查任务结果', timestamp: 1_700_000_000_000 });
    manager.appendMessage({
      role: 'assistant',
      content: [{ type: 'text', text: '已完成任务并提交改动。' }],
      api: 'openai-completions',
      provider: 'fake',
      model: 'fake',
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: 'stop',
      timestamp: 1_700_000_001_000,
    });
    const sessionFile = manager.getSessionFile();
    assert.ok(sessionFile);

    const sessionId = 'task-worktree-session';
    store.sessions.insertIfAbsent({
      sessionId,
      title: '任务会话',
      kind: 'work',
      workspaceId: 'default',
      createdAt: '2026-09-14T08:00:00.000Z',
      workingDirectory: { kind: 'worktree', path: worktreePath },
    });
    store.bindings.insertIfAbsent({
      assistantSessionId: sessionId,
      harness: 'pi',
      runtimeSessionId: manager.getSessionId(),
      runtimeSessionRef: sessionFile,
      updatedAt: '2026-09-14T08:00:00.000Z',
    });

    // 模拟任务 worktree 被删除。
    rmSync(worktreePath, { recursive: true, force: true });

    const directories = new SessionWorkingDirectories(workPaths, store.sessions, dataDir);
    const target = new AssistantSessionService({
      assistantSessionId: sessionId,
      kind: 'work',
      adapter,
      bindingRepository: store.bindings,
      pageStateRepository: store.pageStates,
      selectionRepository: store.selections,
      runtimeConfig: config,
      resolveWorkingDirectory: () => directories.resolveForRuntime(sessionId),
      sessionDir,
    });

    const page = await target.getSessionPage({ limit: 20 });
    assert.equal(page.runtimeSessionId, manager.getSessionId());
    assert.deepEqual(
      page.messages.map((message) => ({ role: message.role, text: message.text })),
      [
        { role: 'user', text: '请排查任务结果' },
        { role: 'assistant', text: '已完成任务并提交改动。' },
      ],
    );
    assert.equal((await target.getPageState()).revision, 0);

    await assert.rejects(
      target.initialize(),
      (error: unknown) =>
        error instanceof AssistantSessionServiceError &&
        error.code === 'ASSISTANT_SESSION_UNAVAILABLE' &&
        error.message.includes('任务 worktree 目录不存在') &&
        error.message.includes(worktreePath),
    );
  } finally {
    adapter.dispose();
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});
