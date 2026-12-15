import assert from 'node:assert/strict';
import test from 'node:test';
import type { CoordinatorModelConfig, CoordinatorRuntimeConfig, CoordinatorResult, CoordinatorModelUpdate } from '@multivac/contracts';
import { AssistantSessionService } from '../src/application/assistant-session-service.js';
import { AssistantTurnCommandService } from '../src/application/assistant-turn-command-service.js';
import { AssistantOperationLock } from '../src/application/assistant-operation-lock.js';
import { AssistantEventStream } from '../src/application/assistant-event-stream.js';
import { SessionModelSelectionService } from '../src/application/session-model-selection-service.js';
import { ModelSettingsService } from '../src/application/model-settings-service.js';
import { createNewSessionRuntimeConfigResolver } from '../src/application/new-session-runtime-config.js';
import { FakeModelSettingsCatalogFactory } from '../src/runtime/executors/fake-model-settings-catalog.js';
import { FakeCoordinatorAdapter } from '../src/runtime/executors/fake-coordinator-adapter.js';
import { SqliteAssistantStore } from '../src/storage/sqlite-assistant-store.js';
import type { StoredModelSettingsState } from '../src/modules/model-settings/model-settings.js';

const id = 'global-coordinator';
const config: CoordinatorRuntimeConfig = {
  systemPrompt: 'Multivac', authorizedContext: [], model: { provider: 'base', modelId: 'base-model', thinkingLevel: 'off', source: 'base' },
  retry: { enabled: false, maxRetries: 0, baseDelayMs: 0 }, compaction: { enabled: false, reserveTokens: 1000, keepRecentTokens: 2000 },
};
const initial: StoredModelSettingsState = { revision: 0, defaultProfileId: null, commands: [], profiles: [
  { profileId: 'claude', displayName: 'Claude', provider: 'fixture-anthropic', modelId: 'claude-fixture', protocol: 'anthropic-messages', endpoint: 'https://anthropic.fixture.example' },
  { profileId: 'gpt', displayName: 'GPT', provider: 'fixture', modelId: 'gpt-fixture', protocol: 'openai-responses', endpoint: 'https://fixture.example/v1' },
  { profileId: 'missing', displayName: 'Missing', provider: 'missing-auth', modelId: 'missing-model', protocol: 'openai-responses', endpoint: 'https://missing.example/v1' },
] };

function gate() { let resolve!: () => void; const promise = new Promise<void>((done) => { resolve = done; }); return { promise, resolve }; }
async function harness(adapter = new FakeCoordinatorAdapter(), defaultProfileId: string | null = null, defaultThinkingLevel?: CoordinatorModelConfig['thinkingLevel']) {
  const store = new SqliteAssistantStore(':memory:');
  let state = structuredClone(initial);
  state.defaultProfileId = defaultProfileId;
  if (defaultThinkingLevel !== undefined) state.profiles[0]!.defaultThinkingLevel = defaultThinkingLevel;
  let authenticated = true;
  const settings = new ModelSettingsService({ load: async () => state, save: async (next) => { state = structuredClone(next); } },
    new FakeModelSettingsCatalogFactory((provider) => provider !== 'missing-auth' && authenticated));
  const sessionService = new AssistantSessionService({ adapter, bindingRepository: store.bindings,
    pageStateRepository: store.pageStates, runtimeConfig: config, selectionRepository: store.selections, resolveWorkingDirectory: () => ({ kind: 'session-temp', path: '/workspace' }),
    resolveNewSessionRuntimeConfig: createNewSessionRuntimeConfigResolver(settings, config) });
  const lock = new AssistantOperationLock();
  const changes: Array<{ sessionId: string; running: boolean; revision: number | undefined }> = [];
  const notify = (sessionId = id) => changes.push({ sessionId, running: commands.isRunning(), revision: store.selections.getSelection(id)?.revision });
  const commands: AssistantTurnCommandService = new AssistantTurnCommandService({ sessionService, adapter,
    commandRepository: store.commands, eventStream: new AssistantEventStream(), operationLock: lock, onRunningChanged: notify,
    validateSelectionForSend: () => selection.validateForSend() });
  const selection: SessionModelSelectionService = new SessionModelSelectionService({ sessionService, adapter, repository: store.selections, settings, lock,
    isRunning: () => commands.isRunning(), onChanged: notify });
  await sessionService.initialize();
  return { adapter, store, settings, selection, commands, changes, auth: (value: boolean) => { authenticated = value; },
    close: () => { adapter.dispose(); store.close(); } };
}
const model = (commandId: string, revision: number, profileId = 'claude') => ({ commandId, revision, sessionId: id as 'global-coordinator', profileId });
const send = (commandId: string) => ({ commandId, assistantSessionId: id, text: 'hello', contextRefs: [] });

test('基础来源、可用等级、切 model 归一化、revision、幂等和只读不触发 setter', async () => {
  const h = await harness();
  try {
    const base = await h.selection.getOptions();
    assert.equal(base.selection.profileId, null); assert.equal(base.selection.source, 'base');
    const first = await h.selection.setModel(model('select-1', 0));
    assert.equal(first.status, 'succeeded'); assert.equal(first.selection.revision, 1);
    assert.equal((await h.selection.setModel({ revision: 0, profileId: 'claude', sessionId: id, commandId: 'select-1' })).replayed, true);
    assert.deepEqual(first.selection.availableThinkingLevels, ['off', 'minimal', 'low', 'medium', 'high']);
    assert.equal((await h.selection.setThinkingLevel({ commandId: 'think-1', sessionId: id, revision: 1, thinkingLevel: 'high' })).selection.thinkingLevel, 'high');
    assert.equal((await h.selection.setThinkingLevel({ commandId: 'invalid-level', sessionId: id, revision: 2, thinkingLevel: 'max' })).error, 'THINKING_LEVEL_UNAVAILABLE');
    const normalized = await h.selection.setModel(model('select-2', 2, 'gpt'));
    assert.equal(normalized.selection.thinkingLevel, 'off'); assert.deepEqual(normalized.selection.availableThinkingLevels, ['off']);
    assert.equal((await h.selection.setModel(model('select-2', 2, 'gpt'))).replayed, true);
    assert.equal((await h.selection.setModel(model('select-2', 2, 'claude'))).error, 'COMMAND_ID_CONFLICT');
    assert.equal((await h.selection.setModel(model('stale', 0))).error, 'SELECTION_REVISION_CONFLICT');
    for (let n = 0; n < 3; n++) await h.selection.getOptions();
    assert.equal(h.adapter.calls.filter((call) => call.method === 'setModel').length, 2);
    assert.equal(h.adapter.calls.filter((call) => call.method === 'setThinkingLevel').length, 1);
    assert.equal(h.store.bindings.get(id)?.modelProfileId, 'gpt');
  } finally { h.close(); }
});

test('真正新 session 继承全局默认；默认变更与重新打开不覆盖既有选择', async () => {
  const h = await harness(new FakeCoordinatorAdapter(), 'claude');
  try {
    const first = await h.selection.getOptions();
    assert.equal(first.selection.profileId, 'claude');
    const settings = await h.settings.getSnapshot();
    await h.settings.setDefault({ commandId: 'new-default', revision: settings.revision, profileId: 'gpt' });
    assert.equal((await h.selection.getOptions()).selection.profileId, 'claude');
    const restored = new AssistantSessionService({ adapter: h.adapter, bindingRepository: h.store.bindings,
      pageStateRepository: h.store.pageStates, selectionRepository: h.store.selections, runtimeConfig: config, resolveWorkingDirectory: () => ({ kind: 'session-temp', path: '/workspace' }),
      resolveNewSessionRuntimeConfig: async () => { throw new Error('不得套用新默认'); } });
    await restored.initialize();
    assert.equal(h.adapter.readModelSelection(id).ok && h.store.selections.getSelection(id)?.model.profileId, 'claude');
  } finally { h.close(); }
});

test('Pi 返回端点尾部斜杠与系统归一化 URL 等价，不虚报恢复或配置失效', async () => {
  class EndpointAdapter extends FakeCoordinatorAdapter {
    override setModel(sessionId: string, target: CoordinatorModelConfig) {
      return super.setModel(sessionId, { ...target, resolvedEndpoint: `${target.resolvedEndpoint}/` });
    }
  }
  const h = await harness(new EndpointAdapter());
  try {
    const result = await h.selection.setModel(model('endpoint-equivalent', 0));
    assert.equal(result.status, 'succeeded'); assert.equal(result.selection.availability.available, true);
    await h.commands.send(send('endpoint-send'));
    assert.equal(h.store.selections.getSelection(id)?.pending, null);
  } finally { h.close(); }
});

test('runtime 缺失保持引用与不可用响应，命令不派发到 Pi', async () => {
  const h = await harness();
  try {
    await h.selection.setModel(model('valid', 0));
    h.adapter.disposeSession(id);
    // 已成功初始化的 service 不重建已丢失 runtime；只读接口如实报告恢复不可用。
    const unavailable = await h.selection.getOptions();
    assert.equal(unavailable.selection.profileId, 'claude');
    assert.equal(unavailable.selection.availability.available, false);
    assert.deepEqual(unavailable.selection.availableThinkingLevels, []);
    const result = await h.selection.setModel(model('inactive', 1, 'gpt'));
    assert.equal(result.status, 'failed'); assert.equal(result.error, 'SELECTION_RECOVERY_UNAVAILABLE');
    assert.equal(h.adapter.calls.filter((call) => call.method === 'setModel').length, 1);
  } finally { h.close(); }
});

test('runtime 模型相同但 Pi 身份不同仍禁 send 和切换，不能把模型相等当成会话对账', async () => {
  class IdentityAdapter extends FakeCoordinatorAdapter {
    mismatch = false;
    override readModelSelection(sessionId: string) {
      const result = super.readModelSelection(sessionId);
      if (result.ok && this.mismatch) result.value.runtimeSessionId = 'another-pi-session';
      return result;
    }
  }
  const adapter = new IdentityAdapter(); const h = await harness(adapter);
  try {
    await h.selection.setModel(model('identity-initial', 0)); adapter.mismatch = true;
    assert.equal((await h.selection.getOptions()).selection.availability.available, false);
    await assert.rejects(h.commands.send(send('identity-send')));
    const rejected = await h.selection.setModel(model('identity-change', 1, 'gpt'));
    assert.equal(rejected.error, 'SELECTION_RECOVERY_UNAVAILABLE');
    assert.equal(adapter.calls.filter((call) => call.method === 'setModel').length, 1);
    assert.equal(adapter.calls.some((call) => call.method === 'prompt'), false);
  } finally { h.close(); }
});

test('失效 profile 保留引用且禁 send，不可用目标不调用 setter；同 ID 配置变化不伪造 Pi metadata', async () => {
  const h = await harness();
  try {
    assert.equal((await h.selection.setModel(model('missing', 0, 'missing'))).status, 'failed');
    await h.selection.setModel(model('claude', 0));
    h.auth(false);
    const invalid = await h.selection.getOptions();
    assert.equal(invalid.selection.profileId, 'claude'); assert.equal(invalid.selection.availability.available, false);
    await assert.rejects(h.commands.send(send('invalid-send')));
    assert.equal(h.adapter.calls.some((call) => call.method === 'prompt'), false);
    h.auth(true);
    const current = await h.settings.getSnapshot();
    await h.settings.save({ commandId: 'change-profile', revision: current.revision,
      profile: { ...initial.profiles[0]!, modelId: 'changed-fixture' } });
    const changed = await h.selection.getOptions();
    assert.equal(changed.selection.modelId, 'claude-fixture'); assert.equal(changed.selection.availability.available, true);
    await h.commands.send(send('changed-send'));
    assert.equal((await h.selection.getOptions()).selection.modelId, 'changed-fixture');
  } finally { h.close(); }
});

test('prompt pre-stream/handoff 至 settled 包含 retry/compaction 始终禁切换；accepted 命令也占用', async () => {
  const before = gate(); const completion = gate();
  const h = await harness(new FakeCoordinatorAdapter({ promptBarrier: before.promise, promptCompletionBarrier: completion.promise, promptScenario: 'retryAndCompaction' }));
  let run: ReturnType<AssistantTurnCommandService['send']> | undefined;
  try {
    run = h.commands.send(send('running'));
    while (!h.adapter.calls.some((call) => call.method === 'prompt')) await new Promise((done) => setTimeout(done, 1));
    assert.deepEqual(h.adapter.isStreaming(id), { ok: true, value: false });
    assert.equal((await h.selection.setModel(model('prestream', 0))).error, 'SESSION_RUNNING');
    before.resolve();
    await new Promise((done) => setTimeout(done, 1));
    assert.equal((await h.selection.setModel(model('during', 0))).error, 'SESSION_RUNNING');
    completion.resolve(); await run;
    assert.equal((await h.selection.setModel(model('after', 0))).status, 'succeeded');
    h.store.commands.createAccepted({ commandId: 'accepted', assistantSessionId: id, kind: 'send', payloadFingerprint: 'test', runtimeSessionId: 'pi-fake-global-coordinator' });
    assert.equal((await h.selection.setModel(model('accepted-change', 1, 'gpt'))).error, 'SESSION_RUNNING');
  } finally { before.resolve(); completion.resolve(); await run; h.close(); }
});

test('选模先持锁，send 不能并发绕过 setter；send 使用完成后的真实选择', async () => {
  const entered = gate(); const release = gate();
  class SlowAdapter extends FakeCoordinatorAdapter {
    override async setModel(sessionId: string, target: CoordinatorModelConfig) {
      entered.resolve(); await release.promise; return super.setModel(sessionId, target);
    }
  }
  const h = await harness(new SlowAdapter());
  try {
    const change = h.selection.setModel(model('slow', 0)); await entered.promise;
    const run = h.commands.send(send('after-slow'));
    await new Promise((done) => setTimeout(done, 2));
    assert.equal(h.adapter.calls.some((call) => call.method === 'prompt'), false);
    release.resolve(); assert.equal((await change).status, 'succeeded'); await run;
    assert.equal((await h.selection.getOptions()).selection.profileId, 'claude');
  } finally { release.resolve(); h.close(); }
});

for (const partial of [false, true]) test(`Pi setter ${partial ? '部分成功' : '未成功'}后抛错返回实际选择；重放不调用 setter`, async () => {
  class ThrowAdapter extends FakeCoordinatorAdapter {
    count = 0;
    override async setModel(sessionId: string, target: CoordinatorModelConfig): Promise<CoordinatorResult<CoordinatorModelUpdate>> {
      this.count++; if (partial) await super.setModel(sessionId, target); throw new Error('injected');
    }
  }
  const adapter = new ThrowAdapter(); const h = await harness(adapter);
  try {
    const result = await h.selection.setModel(model('throw', 0));
    assert.equal(result.status, 'failed'); assert.equal(result.error, 'PI_SELECTION_FAILED');
    assert.equal(result.selection.profileId, partial ? 'claude' : null);
    assert.equal(result.selection.provider, partial ? 'fixture-anthropic' : 'base');
    assert.equal((await h.selection.setModel(model('throw', 0))).status, 'failed');
    assert.equal(adapter.count, 1);
  } finally { h.close(); }
});

test('意图保存失败不调用 Pi；完成保存失败返回 unknown，重复命令只对账不重发', async () => {
  const h = await harness();
  try {
    const begin = h.store.selections.beginSelection.bind(h.store.selections);
    h.store.selections.beginSelection = () => { throw new Error('intent storage'); };
    const rejected = await h.selection.setModel(model('intent', 0));
    assert.equal(rejected.status, 'failed'); assert.equal(rejected.error, 'SELECTION_STORAGE_FAILED');
    assert.equal(rejected.selection.revision, 0);
    assert.equal(h.adapter.calls.some((call) => call.method === 'setModel'), false);
    h.store.selections.beginSelection = begin;
    const finish = h.store.selections.finishSelection.bind(h.store.selections);
    h.store.selections.finishSelection = () => { throw new Error('finish storage'); };
    const result = await h.selection.setModel(model('finish', 0));
    assert.equal(result.status, 'unknown'); assert.equal(result.selection.availability.available, false);
    assert.equal(result.selection.modelId, 'claude-fixture');
    h.store.selections.finishSelection = finish;
    assert.equal((await h.selection.setModel(model('finish', 0))).error, 'SELECTION_INTERRUPTED');
    assert.equal((await h.selection.getOptions()).selection.profileId, 'claude');
    assert.equal(h.adapter.calls.filter((call) => call.method === 'setModel').length, 1);
  } finally { h.close(); }
});

test('意图已提交但存储返回异常时只对账原命令，绝不开始 Pi setter', async () => {
  const h = await harness();
  try {
    const begin = h.store.selections.beginSelection.bind(h.store.selections);
    h.store.selections.beginSelection = (selection, command) => { begin(selection, command); throw new Error('after commit'); };
    const result = await h.selection.setModel(model('committed-intent', 0));
    assert.equal(result.status, 'unknown'); assert.equal(result.selection.availability.available, false);
    assert.equal(h.adapter.calls.some((call) => call.method === 'setModel'), false);
    h.store.selections.beginSelection = begin;
    const replay = await h.selection.setModel(model('committed-intent', 0));
    assert.equal(replay.status, 'failed'); assert.equal(replay.error, 'SELECTION_INTERRUPTED');
    assert.equal(replay.selection.profileId, null);
    assert.equal(h.adapter.calls.some((call) => call.method === 'setModel'), false);
  } finally { h.close(); }
});

test('Pi live 改变而 transcript 未确认时不报 success，read 不回退也不重发，send 禁止', async () => {
  class NonDurableAdapter extends FakeCoordinatorAdapter {
    durable = true;
    override readModelSelection(sessionId: string) {
      const result = super.readModelSelection(sessionId);
      if (result.ok) result.value.durable = this.durable;
      return result;
    }
    override async setModel(sessionId: string, target: CoordinatorModelConfig) {
      const result = await super.setModel(sessionId, target); this.durable = false; return result;
    }
  }
  const h = await harness(new NonDurableAdapter());
  try {
    const result = await h.selection.setModel(model('nondurable', 0));
    assert.equal(result.status, 'failed'); assert.equal(result.selection.modelId, 'claude-fixture');
    assert.equal((await h.selection.getOptions()).selection.modelId, 'claude-fixture');
    await assert.rejects(h.commands.send(send('not-durable')));
    assert.equal(h.adapter.calls.filter((call) => call.method === 'setModel').length, 1);
  } finally { h.close(); }
});

test('模型配置改了手动推理能力：已打开会话仍可用，下次发送或调整等级时自动换用，不需要重新选模', async () => {
  const h = await harness();
  try {
    const selected = await h.selection.setModel(model('select-gpt', 0, 'gpt'));
    assert.deepEqual(selected.selection.availableThinkingLevels, ['off']);
    const gpt = initial.profiles.find((profile) => profile.profileId === 'gpt')!;
    const saved = await h.settings.getSnapshot();
    await h.settings.save({ commandId: 'gpt-reasoning', revision: saved.revision, profile: { ...gpt, reasoning: 'enabled' } });
    assert.equal((await h.settings.getSnapshot()).profiles.find((profile) => profile.profileId === 'gpt')?.reasoning, 'enabled');

    // 只读不换用：仍可发送，推理等级先按开启推理预告。
    const pending = await h.selection.getOptions();
    assert.equal(pending.selection.availability.available, true);
    assert.deepEqual(pending.selection.availableThinkingLevels, ['off', 'minimal', 'low', 'medium', 'high']);
    assert.equal(h.adapter.calls.filter((call) => call.method === 'setModel').length, 1);

    // 调整推理等级时先换用新配置，客户端沿用换用前的 revision。
    const thinking = await h.selection.setThinkingLevel({ commandId: 'think-after-enable', sessionId: id,
      revision: pending.selection.revision, thinkingLevel: 'high' });
    assert.equal(thinking.status, 'succeeded');
    assert.equal(thinking.selection.thinkingLevel, 'high');
    assert.equal(h.store.selections.getSelection(id)?.model.reasoning, true);

    // 关闭推理后，下次发送前自动换用，推理等级归为 off。
    const current = await h.settings.getSnapshot();
    await h.settings.save({ commandId: 'gpt-reasoning-off', revision: current.revision, profile: { ...gpt, reasoning: 'disabled' } });
    assert.deepEqual((await h.selection.getOptions()).selection.availableThinkingLevels, ['off']);
    await h.commands.send(send('send-after-disable'));
    assert.equal(h.store.selections.getSelection(id)?.model.reasoning, false);
    assert.equal((await h.selection.getOptions()).selection.thinkingLevel, 'off');
    assert.equal(h.adapter.calls.filter((call) => call.method === 'prompt').length, 1);
  } finally { h.close(); }
});


for (const change of ['contextWindow', 'reasoning'] as const) test(`旧 Pi 能力快照已失效时，同一模型的 ${change} 仍能在发送前自动换用`, async () => {
  class ChangedCatalogAdapter extends FakeCoordinatorAdapter {
    catalogChanged = false;
    override async validateModelSelection(sessionId: string) {
      const model = this.readModelSelection(sessionId);
      if (this.catalogChanged && model.ok && model.value.model[change] === undefined) return { ok: true as const, value: false };
      return super.validateModelSelection(sessionId);
    }
  }
  const adapter = new ChangedCatalogAdapter();
  const h = await harness(adapter, 'claude', 'high');
  try {
    const capabilities = change === 'contextWindow' ? { contextWindow: 500_000 } : { reasoning: 'enabled' as const };
    adapter.catalogChanged = true;
    assert.equal((await h.selection.getOptions()).selection.availability.reason, 'PI_MODEL_UNAVAILABLE');
    await h.settings.save({ commandId: 'update-catalog-override', revision: 0, profile: { ...initial.profiles[0]!, ...capabilities } });

    const pending = (await h.selection.getOptions()).selection;
    assert.equal(pending.availability.available, true);
    assert.equal(h.adapter.calls.filter(call => call.method === 'setModel').length, 0);
    await h.commands.send(send('send-after-catalog-change'));
    const current = h.store.selections.getSelection(id)?.model;
    assert.equal(current?.profileId, 'claude');
    assert.equal(current?.[change], change === 'contextWindow' ? 500_000 : true);
    assert.equal(current?.thinkingLevel, 'high');
    assert.equal(h.adapter.calls.filter(call => call.method === 'prompt').length, 1);
  } finally { h.close(); }
});

test('换用期间再次保存端点时，拒绝过期结果，下一次发送自动换用', async () => {
  const h = await harness(new FakeCoordinatorAdapter(), 'claude', 'high');
  try {
    const profile = { ...initial.profiles[0]!, contextWindow: 500_000 };
    await h.settings.save({ commandId: 'window-before-endpoint', revision: 0, profile });
    const getRuntimeConfig = h.settings.getModelProfileRuntimeConfig.bind(h.settings);
    let reads = 0;
    h.settings.getModelProfileRuntimeConfig = async (profileId, options) => {
      if (++reads === 2) {
        // 自动刷新已识别窗口变化，尚未为 setter 解析目标。
        await h.settings.save({ commandId: 'endpoint-during-refresh', revision: 1,
          profile: { ...profile, endpoint: 'https://other.example' } });
      }
      return getRuntimeConfig(profileId, options);
    };

    await assert.rejects(h.selection.validateForSend());
    assert.equal(h.adapter.calls.filter(call => call.method === 'setModel').length, 0);
    assert.equal(h.store.selections.getSelection(id)?.model.contextWindow, undefined);
    await h.commands.send(send('latest-endpoint'));
    assert.equal(h.store.selections.getSelection(id)?.model.endpoint, 'https://other.example');
    assert.equal(h.store.selections.getSelection(id)?.model.contextWindow, 500_000);
  } finally { h.close(); }
});

test('同一配置的默认推理等级自动生效，会话手动设置优先', async () => {
  const h = await harness(new FakeCoordinatorAdapter(), 'claude', 'high');
  try {
    assert.equal((await h.selection.getOptions()).selection.thinkingLevel, 'high');
    const snapshot = await h.settings.getSnapshot();
    const { capabilities: _capabilities, ...profile } = snapshot.profiles.find(p => p.profileId === 'claude')!;
    await h.settings.save({ commandId: 'change-default-thinking', revision: snapshot.revision, profile: { ...profile, defaultThinkingLevel: 'low' } });
    await h.selection.validateForSend();
    const synced = (await h.selection.getOptions()).selection;
    assert.equal(synced.thinkingLevel, 'low');
    await h.selection.setThinkingLevel({ commandId: 'override-default-thinking', sessionId: id, revision: synced.revision, thinkingLevel: 'high' });
    await h.settings.save({ commandId: 'change-default-again', revision: snapshot.revision + 1, profile: { ...profile, defaultThinkingLevel: 'medium' } });
    await h.selection.validateForSend();
    assert.equal((await h.selection.getOptions()).selection.thinkingLevel, 'high');
    let selection = (await h.selection.getOptions()).selection;
    const switched = await h.selection.setModel(model('switch-away', selection.revision, 'gpt'));
    assert.equal(switched.status, 'succeeded');
    selection = (await h.selection.getOptions()).selection;
    const back = await h.selection.setModel(model('switch-back', selection.revision, 'claude'));
    assert.equal(back.status, 'succeeded');
    assert.equal(back.selection.thinkingLevel, 'medium');
  } finally { h.close(); }
});


test('缺少推理等级来源的旧会话在同步配置时保留当前等级', async () => {
  const h = await harness(new FakeCoordinatorAdapter(), 'claude', 'high');
  try {
    const { thinkingOverride: _origin, ...legacy } = h.store.selections.getSelection(id)!;
    h.store.selections.saveSelection(legacy);
    await h.settings.save({ commandId: 'legacy-profile-update', revision: 0,
      profile: { ...initial.profiles[0]!, contextWindow: 500_000, defaultThinkingLevel: 'low' } });
    await h.commands.send(send('legacy-after-update'));
    const model = h.store.selections.getSelection(id)?.model;
    assert.equal(model?.contextWindow, 500_000);
    assert.equal(model?.thinkingLevel, 'high');
  } finally { h.close(); }
});

test('默认推理等级失效不封锁既有 Pi 会话，但新建和主动选模仍拒绝失效默认', async () => {
  const h = await harness(new FakeCoordinatorAdapter(), 'claude', 'high');
  try {
    const state = structuredClone(initial);
    state.defaultProfileId = 'claude'; state.revision = 1;
    state.profiles[0]!.defaultThinkingLevel = 'max';
    await h.settings.replaceStateForTest(state);
    const current = (await h.selection.getOptions()).selection;
    assert.equal(current.availability.available, true);
    assert.equal(current.thinkingLevel, 'high');
    await h.selection.validateForSend();
    await assert.rejects(h.settings.getDefaultModelForNewSession(), /默认推理等级/u);
    assert.equal((await h.selection.setModel(model('invalid-new-default', current.revision))).status, 'failed');
    assert.equal(h.adapter.calls.filter(call => call.method === 'setModel').length, 0);
    h.auth(false);
    assert.equal((await h.selection.getOptions()).selection.availability.available, false);
  } finally { h.close(); }
});

test('选模通知在账本提交后发布，只读不重复通知，prompt 收尾通知可读到空闲', async () => {
  const h = await harness();
  try {
    await h.selection.getOptions();
    assert.equal(h.changes.length, 0);
    await h.selection.setModel(model('event-model', 0));
    assert.deepEqual(h.changes.map(change => change.revision), [1, 1]);
    assert.ok(h.changes.every(change => change.sessionId === id));
    h.changes.length = 0;
    await h.selection.getOptions();
    await h.selection.getOptions();
    await h.selection.setModel(model('event-model', 0));
    assert.equal(h.changes.length, 0);
    await h.commands.send(send('event-send'));
    assert.equal(h.changes.at(-1)?.running, false);
    assert.equal((await h.selection.getOptions()).running, false);
  } finally { h.close(); }
});

for (const stage of ['begin', 'finish'] as const) test(`选模${stage}已提交后报错仍通知真实变更，只读对账且不重发setter`, async () => {
  const h = await harness();
  try {
    const originalBegin = h.store.selections.beginSelection.bind(h.store.selections);
    const originalFinish = h.store.selections.finishSelection.bind(h.store.selections);
    if (stage === 'begin') h.store.selections.beginSelection = (...args) => { originalBegin(...args); throw new Error('committed begin'); };
    else h.store.selections.finishSelection = (...args) => { originalFinish(...args); throw new Error('committed finish'); };
    const result = await h.selection.setModel(model('committed-error', 0));
    assert.equal(result.status, 'unknown');
    assert.equal(h.changes.length, stage === 'begin' ? 1 : 2);
    assert.equal(h.changes.at(-1)?.revision, 1);
    h.store.selections.beginSelection = originalBegin; h.store.selections.finishSelection = originalFinish;
    const reconciled = await h.selection.getCommand('committed-error');
    assert.equal(reconciled.status, stage === 'begin' ? 'failed' : 'succeeded');
    assert.equal(h.changes.length, 2);
    const count = h.changes.length;
    await h.selection.getOptions(); await h.selection.getCommand('committed-error');
    assert.equal(h.changes.length, count);
    assert.equal(h.adapter.calls.filter(call => call.method === 'setModel').length, stage === 'begin' ? 0 : 1);
  } finally { h.close(); }
});

test('窗口覆盖在运行中保持旧快照，空闲发送前更新并可清除，不重置当前推理等级', async () => {
  const entered = gate(); const finished = gate();
  const h = await harness(new FakeCoordinatorAdapter({ promptBarrier: entered.promise, promptCompletionBarrier: finished.promise }), 'claude', 'high');
  let run: ReturnType<AssistantTurnCommandService['send']> | undefined;
  try {
    run = h.commands.send(send('window-running'));
    while (!h.adapter.calls.some(call => call.method === 'prompt')) await new Promise(resolve => setTimeout(resolve, 1));
    const profile = { ...initial.profiles[0]!, contextWindow: 1_000_000, defaultThinkingLevel: 'high' as const };
    await h.settings.save({ commandId: 'window-change', revision: 0, profile });
    assert.equal((await h.selection.getOptions()).selection.availability.available, true);
    assert.equal(h.store.selections.getSelection(id)?.model.contextWindow, undefined);
    assert.equal(h.adapter.calls.filter(call => call.method === 'setModel').length, 0);
    entered.resolve(); finished.resolve(); await run;
    await h.selection.validateForSend();
    assert.equal(h.store.selections.getSelection(id)?.model.contextWindow, 1_000_000);
    assert.equal((await h.selection.getOptions()).selection.thinkingLevel, 'high');
    await h.settings.save({ commandId: 'window-clear', revision: 1, profile: initial.profiles[0]! });
    await h.selection.validateForSend();
    assert.equal(h.store.selections.getSelection(id)?.model.contextWindow, undefined);
    assert.equal(h.adapter.calls.filter(call => call.method === 'setModel').length, 2);
    await h.settings.save({ commandId: 'window-endpoint', revision: 2, profile: { ...profile, endpoint: 'https://other.example' } });
    await h.selection.validateForSend();
    const updated = h.store.selections.getSelection(id)?.model;
    assert.equal(updated?.endpoint, 'https://other.example');
    assert.equal(updated?.contextWindow, 1_000_000);
    assert.equal(h.adapter.calls.filter((call) => call.method === 'setModel').length, 3);
  } finally { entered.resolve(); finished.resolve(); await run; h.close(); }
});


test('配置改名时同步名称，保留模型快照和当前推理等级', async () => {
  const h = await harness(new FakeCoordinatorAdapter(), 'claude', 'high');
  try {
    const before = (await h.selection.getOptions()).selection;
    await h.settings.save({ commandId: 'rename', revision: 0, profile: { ...initial.profiles[0]!, displayName: 'Claude 改名', defaultThinkingLevel: 'high' } });
    await h.commands.send(send('after-rename'));
    const after = await h.selection.getOptions();
    assert.deepEqual(after.selection, before);
    assert.equal(after.options.find(option => option.profileId === before.profileId)?.displayName, 'Claude 改名');
    assert.equal(h.adapter.calls.filter(call => call.method === 'setModel').length, 0);
  } finally { h.close(); }
});

test('认证解析改变端点但没有保存新的接入配置时拒绝发送', async () => {
  const h = await harness(new FakeCoordinatorAdapter(), 'claude');
  try {
    const getRuntimeConfig = h.settings.getModelProfileRuntimeConfig.bind(h.settings);
    h.settings.getModelProfileRuntimeConfig = async (profileId, options) => ({
      ...await getRuntimeConfig(profileId, options), resolvedEndpoint: 'https://other.example',
    });
    await h.settings.save({ commandId: 'window-with-endpoint-drift', revision: 0,
      profile: { ...initial.profiles[0]!, contextWindow: 500_000 } });
    assert.equal((await h.selection.getOptions()).selection.availability.reason, 'PROFILE_CONFIGURATION_CHANGED');
    await assert.rejects(h.selection.validateForSend());
    assert.equal(h.adapter.calls.filter(call => call.method === 'setModel').length, 0);
  } finally { h.close(); }
});

test('仅修改窗口不预告额外推理等级', async () => {
  const h = await harness();
  try {
    await h.selection.setModel(model('window-only-select', 0, 'gpt'));
    await h.settings.save({ commandId: 'window-only', revision: 0, profile: { ...initial.profiles[1]!, contextWindow: 500_000 } });
    assert.deepEqual((await h.selection.getOptions()).selection.availableThinkingLevels, ['off']);
  } finally { h.close(); }
});

for (const fault of ['begin', 'setter'] as const) test(`窗口换用 ${fault} 失败时拒绝发送，不能沿用旧窗口`, async () => {
  const h = await harness();
  try {
    await h.selection.setModel(model('before-refresh-failure', 0));
    await h.settings.save({ commandId: 'window-refresh-failure', revision: 0, profile: { ...initial.profiles[0]!, contextWindow: 1_000_000 } });
    if (fault === 'begin') h.store.selections.beginSelection = () => { throw new Error('controlled write failure'); };
    else h.adapter.setModel = () => { throw new Error('controlled setter failure'); };
    await assert.rejects(h.commands.send(send('failed-refresh-send')), /尚未成功换用/u);
    assert.equal(h.adapter.calls.some(call => call.method === 'prompt'), false);
    assert.equal(h.store.selections.getSelection(id)?.model.contextWindow, undefined);
  } finally { h.close(); }
});

test('仅修改图片输入也会刷新会话并更新 SQLite 快照，恢复自动清除覆盖', async () => {
  const h = await harness(new FakeCoordinatorAdapter(), 'claude');
  try {
    for (const [revision, imageInput] of (['disabled', 'enabled', 'auto'] as const).entries()) {
      await h.settings.save({ commandId: `image-${imageInput}`, revision, profile: { ...initial.profiles[0]!, imageInput } });
      await h.selection.validateForSend();
      assert.equal(h.adapter.supportsImageInput(id), imageInput !== 'disabled');
      assert.equal(h.store.selections.getSelection(id)?.model.imageInput, imageInput === 'auto' ? undefined : imageInput === 'enabled');
    }
  } finally { h.close(); }
});

test('原生搜索随当前档案刷新，取消声明后 SQLite 不残留', async () => {
  const h = await harness(new FakeCoordinatorAdapter(), 'gpt');
  try {
    for (const [revision, enabled] of [true, false].entries()) {
      await h.settings.save({ commandId: `native-${revision}`, revision, profile: { ...initial.profiles[1]!, ...(enabled ? { nativeWebSearch: true } : {}) } });
      await h.selection.validateForSend();
      assert.equal(h.store.selections.getSelection(id)?.model.nativeWebSearch, enabled || undefined);
    }
  } finally { h.close(); }
});
