import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test, { type TestContext } from 'node:test';
import sharp from 'sharp';
import { IMAGE_LIMITS, type CoordinatorRuntimeConfig, type SendAssistantMessageCommand } from '@multivac/contracts';
import { AssistantEventStream } from '../src/application/assistant-event-stream.js';
import { AssistantSessionService } from '../src/application/assistant-session-service.js';
import { AssistantTurnCommandService } from '../src/application/assistant-turn-command-service.js';
import { ImageService } from '../src/application/image-service.js';
import { workSessionPolicy } from '../src/application/session-policies.js';
import { DailyImageService } from '../src/modules/daily/daily-images.js';
import type { CoordinatorAdapter } from '../src/modules/sessions/coordinator-adapter.js';
import { FakeCoordinatorAdapter } from '../src/runtime/executors/fake-coordinator-adapter.js';
import { SqliteAssistantStore } from '../src/storage/sqlite-assistant-store.js';

const sessionId = 'work';
const config: CoordinatorRuntimeConfig = {
  systemPrompt: '测试', authorizedContext: [], model: { provider: 'fake', modelId: 'base', thinkingLevel: 'off' },
  retry: { enabled: false, maxRetries: 0, baseDelayMs: 0 }, compaction: { enabled: false, reserveTokens: 1000, keepRecentTokens: 2000 },
};
const png = (background: string) => sharp({ create: { width: 8, height: 8, channels: 3, background } }).png().toBuffer();

async function fixture(t: TestContext, options: {
  copies?: number;
  bytes?: number;
  withSelectionForSend?: ConstructorParameters<typeof AssistantTurnCommandService>[0]['withSelectionForSend'];
} = {}) {
  const root = await mkdtemp(join(tmpdir(), 'multivac-daily-reference-'));
  const store = new SqliteAssistantStore(':memory:');
  const adapter = new FakeCoordinatorAdapter({ seedsHistory: () => false });
  t.after(async () => { adapter.dispose(); store.close(); await rm(root, { recursive: true, force: true }); });
  const sessionImagesDir = join(root, 'images');
  const images = new ImageService(store.images, sessionImagesDir, () => {});
  const dailyImages = new DailyImageService(store.daily, join(root, 'daily-images'));
  const pixels = await png('red');
  const data = options.bytes ? Buffer.concat([pixels], options.bytes) : pixels;
  const image = await dailyImages.upload('事项.png', data.toString('base64'));
  store.projects.create({ projectId: 'project', name: '项目', defaultConstraints: '', createdAt: new Date().toISOString(), directories: [{ kind: 'managed', path: root }] });
  const { items } = store.daily.command({ kind: 'create', commandId: 'create', items: Array.from({ length: options.copies ?? 1 }, (_, i) => ({
    projectId: 'project', title: `待修复事项 ${i}`, date: '2026-05-01', time: null, deadline: null, important: false, source: null, images: [image],
  })) });
  const policy = workSessionPolicy({ runtimeConfig: config, currentProjectId: () => 'project', getDailyItem: id => store.daily.get(id),
    prepareText: text => ({ text }), internalTools: undefined, resolveAgentExecution: async agentId => ({
      executor: { agentId, revision: 1, name: '执行者', modelProfileId: 'profile', modelName: '目标模型', provider: 'fake', modelId: 'target', thinkingLevel: 'off' },
      model: { ...config.model, modelId: 'target' }, instructions: '',
    }) });
  const session = new AssistantSessionService({ assistantSessionId: sessionId, kind: 'work', adapter, runtimeConfig: config,
    resolveWorkingDirectory: () => ({ kind: 'session-temp', path: root }), bindingRepository: store.bindings, pageStateRepository: store.pageStates });
  const commands = new AssistantTurnCommandService({ assistantSessionId: sessionId, sessionService: session, adapter, commandRepository: store.commands,
    eventStream: new AssistantEventStream(), images, dailyImages, resolveContext: policy.resolveContext, resolveAgentExecution: policy.resolveAgentExecution,
    ...(options.withSelectionForSend ? { withSelectionForSend: options.withSelectionForSend } : {}) });
  const command: SendAssistantMessageCommand = { commandId: 'with-daily', assistantSessionId: sessionId, text: '修复这些事项', contextRefs: [{ kind: 'daily-items', itemIds: items.map(item => item.id) }] };
  return { root, sessionImagesDir, images, dailyImages, image, data, adapter, commands, command };
}

test('事项图片与手动贴图同轮进入适配器和历史；重放不再次读取或复制图片', { timeout: 10_000 }, async t => {
  const { root, sessionImagesDir, images, image, data, adapter, commands, command } = await fixture(t);
  const manualData = await png('blue');
  const manual = await images.upload(sessionId, manualData);
  const prompt = adapter.prompt.bind(adapter);
  let received: Parameters<CoordinatorAdapter['prompt']>[5];
  adapter.prompt = (...args) => { received = args[5]; return prompt(...args); };
  const send = { ...command, imageIds: [manual.id] };
  const pending = commands.send(send);
  assert.equal(commands.send(send), pending);
  const receipt = await pending;
  assert.equal(receipt.terminalOutcome, 'succeeded');
  assert.deepEqual(received?.map(input => input.data), [manualData.toString('base64'), data.toString('base64')]);
  const history = adapter.readActiveBranch(sessionId);
  assert.ok(history.ok);
  const ids = history.value.messages.find(message => message.role === 'user')?.imageIds;
  assert.equal(ids?.length, 2);
  assert.equal(ids?.[0], manual.id);
  const copiedId = ids![1]!;
  assert.notEqual(copiedId, image.id);
  await images.remove(sessionId, copiedId);
  assert.deepEqual((await images.read(sessionId, copiedId)).data, data);
  await rm(join(root, 'daily-images', image.id));
  assert.deepEqual(await commands.send(send), receipt);
  assert.deepEqual((await readdir(sessionImagesDir)).sort(), [manual.id, copiedId].sort());
});

test('不支持图片的模型在复制和受理前拒绝，手动贴图仍是原草稿图片', { timeout: 10_000 }, async t => {
  const { images, adapter, commands, command, sessionImagesDir } = await fixture(t);
  const manual = await images.upload(sessionId, await png('blue'));
  adapter.supportsImageInput = () => false;
  await assert.rejects(commands.send(command), /当前模型不支持图片输入或能力未确定/);
  assert.equal(commands.get(command.commandId).status, 'unknown');
  assert.deepEqual(await readdir(sessionImagesDir), [manual.id]);
  await images.remove(sessionId, manual.id);
  await assert.rejects(images.read(sessionId, manual.id), /不存在/);
});

test('合计图片数量超过上限时拒绝，不合并不同事项的附件来规避计数', { timeout: 10_000 }, async t => {
  const { images, commands, command, sessionImagesDir } = await fixture(t, { copies: IMAGE_LIMITS.count });
  const manual = await images.upload(sessionId, await png('blue'));
  await assert.rejects(commands.send({ ...command, imageIds: [manual.id] }), /事项图片.*5 张.*4 张/);
  assert.equal(commands.get(command.commandId).status, 'unknown');
  assert.deepEqual(await readdir(sessionImagesDir), [manual.id]);
});

test('按实际字节合计 21 MiB 时拒绝，未复制事项图片', { timeout: 10_000 }, async t => {
  const bytes = 7 * 1024 * 1024;
  const { images, commands, command, sessionImagesDir } = await fixture(t, { copies: 2, bytes });
  const manual = await images.upload(sessionId, Buffer.concat([await png('blue')], bytes));
  await assert.rejects(commands.send({ ...command, imageIds: [manual.id] }), /含事项图片的总大小超过 20 MiB，超出 1048576 字节/);
  assert.equal(commands.get(command.commandId).status, 'unknown');
  assert.deepEqual(await readdir(sessionImagesDir), [manual.id]);
});

test('单轮智能体按其目标模型能力拒绝，不以支持图片的常驻模型放行', { timeout: 10_000 }, async t => {
  const { adapter, commands, command, sessionImagesDir } = await fixture(t);
  const prepare = adapter.prepareTurnExecution.bind(adapter);
  adapter.prepareTurnExecution = async (...args) => {
    const prepared = await prepare(...args);
    return prepared.ok ? { ...prepared, value: { ...prepared.value, supportsImageInput: false } } : prepared;
  };
  await assert.rejects(commands.send({ ...command, agentId: 'agent' }), /当前模型不支持图片输入/);
  assert.equal(commands.get(command.commandId).status, 'unknown');
  await assert.rejects(readdir(sessionImagesDir), { code: 'ENOENT' });
});

test('最终交接检查发现图片能力变化时仍不建立回执', { timeout: 10_000 }, async t => {
  let beforeHandoff = () => {};
  const { adapter, commands, command } = await fixture(t, { withSelectionForSend: async dispatch => {
    beforeHandoff();
    return { value: dispatch() };
  } });
  beforeHandoff = () => { adapter.supportsImageInput = () => false; };
  await assert.rejects(commands.send(command), /当前模型不支持图片输入/);
  assert.equal(commands.get(command.commandId).status, 'unknown');
  const history = adapter.readActiveBranch(sessionId);
  assert.ok(history.ok);
  assert.deepEqual(history.value.messages, []);
});

test('空闲会话拒绝追加，不复制事项图片', { timeout: 10_000 }, async t => {
  const { commands, command, sessionImagesDir } = await fixture(t);
  const receipt = await commands.send({ ...command, streamingBehavior: 'steer' });
  assert.equal(receipt.error?.code, 'COMMAND_STATE_MISMATCH');
  await assert.rejects(readdir(sessionImagesDir), { code: 'ENOENT' });
});

for (const behavior of ['steer', 'followUp'] as const) {
  test(`${behavior} 追加沿用当前模型检查并交接事项图片`, { timeout: 10_000 }, async t => {
    const { adapter, commands, command, data, sessionImagesDir } = await fixture(t);
    adapter.armPromptCompletionBarrier();
    const running = commands.send({ ...command, commandId: 'running', agentId: 'agent', contextRefs: [] });
    try {
      await adapter.waitForPromptCompletionBarrierEntry();
      const supports = adapter.supportsImageInput.bind(adapter);
      adapter.supportsImageInput = () => false;
      const queued = { ...command, streamingBehavior: behavior };
      await assert.rejects(commands.send(queued), /当前模型不支持图片输入/);
      assert.equal(commands.get(queued.commandId).status, 'unknown');
      await assert.rejects(readdir(sessionImagesDir), { code: 'ENOENT' });
      adapter.supportsImageInput = supports;
      let received: Parameters<CoordinatorAdapter['steer']>[4];
      const dispatch = adapter[behavior].bind(adapter);
      adapter[behavior] = (...args) => { received = args[4]; return dispatch(...args); };
      assert.equal((await commands.send(queued)).terminalOutcome, 'accepted');
      assert.deepEqual(received?.map(input => input.data), [data.toString('base64')]);
    } finally { adapter.releasePromptCompletionBarrier(); await running; }
  });
}
