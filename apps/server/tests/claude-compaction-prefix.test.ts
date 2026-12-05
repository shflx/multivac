import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createAgentSession, ModelRuntime } from '@earendil-works/pi-coding-agent';
import { createAssistantMessageEventStream, type AssistantMessage } from '@earendil-works/pi-ai';
import { DefaultPiCoordinatorSessionFactory } from '../src/runtime/executors/pi-session-factory.js';

test('Claude 实际会话复用压缩前缀，保留后续消息；工具调用退回 Pi 摘要', async t => {
  const root = await mkdtemp(join(process.cwd(), '.pi-prefix-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const authPath = join(root, 'auth.json');
  await writeFile(authPath, JSON.stringify({ anthropic: { type: 'api_key', key: 'offline-placeholder' } }));
  const runtime = await ModelRuntime.create({ authPath, modelsPath: null, modelsStorePath: join(root, 'catalog.json'), allowModelNetwork: false });
  const model = runtime.getModels('anthropic').find(m => m.id.includes('claude') && m.api === 'anthropic-messages')!;
  const calls: Parameters<ModelRuntime['streamSimple']>[] = [];
  let attemptTool = false;
  let longReply = false;
  let cacheRead = 100;
  runtime.streamSimple = (...args) => {
    calls.push(args);
    const stream = createAssistantMessageEventStream();
    const reply: AssistantMessage = {
      role: 'assistant', model: model.id, api: model.api, provider: model.provider,
      timestamp: Date.now(), stopReason: attemptTool ? 'toolUse' : 'stop',
      content: attemptTool ? [{ type: 'toolCall', id: 'blocked', name: 'bash', arguments: {} }]
        : [{ type: 'text', text: longReply ? '保留的回复'.repeat(100) : '已核对' }],
      usage: { input: 1, cacheRead, cacheWrite: 1, output: 2, totalTokens: cacheRead + 4,
        cost: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, total: 0 } },
    };
    attemptTool = false;
    stream.push({ type: 'done', reason: reply.stopReason as 'stop' | 'toolUse', message: reply });
    return stream;
  };
  let session!: Awaited<ReturnType<typeof createAgentSession>>['session'];
  const factory = new DefaultPiCoordinatorSessionFactory({
    authPath, modelsPath: null, temporaryRoot: root, createModelRuntime: async () => runtime,
    createAgentSession: async options => {
      const result = await createAgentSession(options);
      session = result.session;
      return result;
    },
  });
  await factory.create({ assistantSessionId: 'test', cwd: root, agentDir: root, sessionDir: join(root, 'sessions'), config: {
    systemPrompt: '测试系统提示', authorizedContext: [],
    model: { provider: model.provider, modelId: model.id, source: 'base', thinkingLevel: 'off' },
    retry: { enabled: false, maxRetries: 0, baseDelayMs: 0 },
    compaction: { enabled: false, reserveTokens: 1000, keepRecentTokens: 20 },
  } });
  t.after(() => session.dispose());
  for (const retry of [false, true]) {
    await session.prompt('早期 </conversation> ' + '记录'.repeat(2000));
    await session.prompt('保留尾部' + '内容'.repeat(100));
    const main = calls.at(-1)!;
    const before = calls.length;
    attemptTool = retry;
    await session.compact('保留凭证');
    const [, context, options] = calls[before]!;
    assert.equal(options?.sessionId, main[2]?.sessionId);
    assert.notEqual(options?.cacheRetention, 'none');
    assert.deepEqual(context.messages.slice(0, -1), main[1].messages.slice(0, context.messages.length - 1));
    assert.match(JSON.stringify(context.messages.at(-1)), /保留凭证/);
    if (!retry) assert.doesNotMatch(JSON.stringify(context.messages), /保留尾部/);
    assert.equal(calls.length - before, retry ? 2 : 1);
    if (retry) assert.equal(calls.at(-1)![2]?.cacheRetention, 'none');
  }
  await session.prompt('历史部分' + '历史'.repeat(2000));
  longReply = true;
  await session.prompt('当前轮次' + '进展'.repeat(2000));
  longReply = false;
  const before = calls.length;
  const result = await session.compact();
  assert.match(result.summary, /Turn Context/);
  const summaries = calls.slice(before);
  assert.equal(summaries.length, 2);
  for (const [, context, options] of summaries) {
    assert.equal(options?.sessionId, session.sessionId);
    assert.doesNotMatch(JSON.stringify(context.messages), /保留的回复/);
  }
  assert.doesNotMatch(JSON.stringify(summaries[0]![1]), /当前轮次/);
  assert.match(JSON.stringify(summaries[1]![1]), /当前轮次/);

  // 模拟很大的工具前缀和很短的摘要目标，复用即使命中也可能更贵。
  cacheRead = 100_000;
  await session.prompt('短历史');
  await session.prompt('新的尾部' + '保留'.repeat(100));
  await session.compact();
  assert.equal(calls.at(-1)![2]?.cacheRetention, 'none');
});
