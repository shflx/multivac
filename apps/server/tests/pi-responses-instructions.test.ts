import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { StreamOptions } from '@earendil-works/pi-ai';
import { Type } from 'typebox';
import { createPiModelRuntime } from '../src/runtime/executors/pi-model-runtime.js';
import { observedModelRuntime } from '../src/runtime/executors/observed-model-runtime.js';

test('Responses 出站请求只补缺省指令，保留对话、工具和调用方的请求体变更', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'multivac-responses-instructions-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const runtime = await createPiModelRuntime({ authPath: join(root, 'auth.json'), modelsPath: null, refreshOnCreate: false });
  const responses = runtime.getModels('openai').find(model => model.api === 'openai-responses')!;
  const completions = runtime.getModels('deepseek').find(model => model.api === 'openai-completions')!;
  const context = { systemPrompt: '原系统提示', messages: [{ role: 'user' as const, content: '查看任务', timestamp: 0 }] };
  const bodies: Record<string, unknown>[] = [];
  const options: StreamOptions = { apiKey: 'controlled', maxRetries: 0, fetch: async (_input, init) => {
    bodies.push(JSON.parse(String(init?.body)));
    return Response.json({ error: { message: '已捕获请求体' } }, { status: 400 });
  } };
  const instructions = '请遵循对话中已有的开发者指令。';

  // 单次调用无工具；会话路径额外经过工具声明适配和调用方的异步回调。
  await runtime.completeSimple(responses, context, options);
  assert.equal(bodies[0]?.instructions, instructions);
  assert.match(JSON.stringify(bodies[0]?.input), /原系统提示/);
  const session = observedModelRuntime(() => runtime, 'session');
  await session.stream(responses, { ...context, tools: [
    { name: 'get_task', description: '查看任务', parameters: Type.Object({}) },
  ] }, { ...options, onPayload: async payload => ({ ...payload as object, metadata: { sample: 'session' } }) }).result();
  assert.equal(bodies[1]?.instructions, instructions);
  assert.deepEqual(bodies[1]?.metadata, { sample: 'session' });
  assert.match(JSON.stringify(bodies[1]), /"name":"get_task"/);

  for (const explicit of ['调用方指令', '']) {
    await runtime.complete(responses, context, { ...options, onPayload: payload => {
      Object.assign(payload as object, { instructions: explicit });
    } });
    assert.equal(bodies.at(-1)?.instructions, explicit);
  }
  await runtime.completeSimple(completions, context, options);
  assert.equal(bodies.length, 5);
  assert.equal(Object.hasOwn(bodies[4]!, 'instructions'), false);
});
