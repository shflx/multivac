import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createAgentSession } from '@earendil-works/pi-coding-agent';
import { createAssistantMessageEventStream, type AssistantMessage, type StreamOptions } from '@earendil-works/pi-ai';
import { MULTIVAC_SYSTEM_DYNAMIC_BOUNDARY } from '../src/runtime/executors/controlled-resource-loader.js';
import { createPiModelRuntime } from '../src/runtime/executors/pi-model-runtime.js';
import { DefaultPiCoordinatorSessionFactory } from '../src/runtime/executors/pi-session-factory.js';
import { splitTaskConventions } from '../src/application/task-agent-runtime.js';
import type { PiSkills } from '../src/runtime/executors/pi-skills.js';

interface AnthropicSystemBlock {
  type: string;
  text: string;
  cache_control?: unknown;
}

function fakeSkills(catalogText: string): PiSkills {
  return {
    bindExecutor: () => {},
    catalog: () => [],
    prompt: () => catalogText,
    definitions: [],
  };
}

function baseConfig(model: { provider: string; id: string }, systemPrompt: string, dynamicSystemPrompt?: string) {
  return {
    systemPrompt,
    ...(dynamicSystemPrompt ? { dynamicSystemPrompt } : {}),
    authorizedContext: [],
    model: { provider: model.provider, modelId: model.id, source: 'base' as const, thinkingLevel: 'off' as const },
    retry: { enabled: false, maxRetries: 0, baseDelayMs: 0 },
    compaction: { enabled: false, reserveTokens: 1000, keepRecentTokens: 20 },
  };
}

test('Anthropic 同项目不同智能体与不同 cwd 的独立任务共享完全一致的 system[0] 断点块', async t => {
  const root = await mkdtemp(join(tmpdir(), 'multivac-prefix-anthropic-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const authPath = join(root, 'auth.json');
  await writeFile(authPath, JSON.stringify({ anthropic: { type: 'api_key', key: 'offline-placeholder' } }));

  const capturedBodies: Array<{ system?: AnthropicSystemBlock[]; messages?: unknown[] }> = [];
  const runtime = await createPiModelRuntime({ authPath, modelsPath: null, modelsStorePath: join(root, 'catalog.json'), allowModelNetwork: false });
  const claude = runtime.getModels('anthropic').find(m => m.id.includes('claude') && m.api === 'anthropic-messages')!;
  const origStreamSimple = runtime.streamSimple.bind(runtime);
  runtime.streamSimple = (model, context, options) => origStreamSimple(model, context, {
    ...options,
    maxRetries: 0,
    fetch: async (_input, init) => {
      capturedBodies.push(JSON.parse(String(init?.body)));
      return Response.json({ error: { message: '已捕获请求体' } }, { status: 400 });
    },
  });

  const factory = new DefaultPiCoordinatorSessionFactory({
    authPath, modelsPath: null, temporaryRoot: root, createModelRuntime: async () => runtime,
  });

  const skills = fakeSkills('可按用户意图匹配以下 Skill。\n[{"skillId":"s1","version":"v1","name":"demo"}]');
  const cwdA = join(root, 'task-worktree-a');
  const cwdB = join(root, 'task-worktree-b');
  await mkdir(cwdA);
  await mkdir(cwdB);

  const convA = splitTaskConventions({
    agentName: '审查员', instructions: '先列风险再给建议。', projectConstraints: '只改 docs 目录。',
    projectResources: '### 项目资料\n架构说明全文', agentsFile: { content: '# AGENTS\n提交前跑测试。', truncated: false },
  });
  const convB = splitTaskConventions({
    agentName: '实现者', instructions: '先写测试再改代码。', projectConstraints: '只改 docs 目录。',
    projectResources: '### 项目资料\n架构说明全文', agentsFile: { content: '# AGENTS\n提交前跑测试。', truncated: false },
  });

  const sessionA = (await factory.create({
    assistantSessionId: 'task-a', cwd: cwdA, agentDir: root, sessionDir: join(root, 'sessions-a'),
    skills, config: baseConfig(claude, `基础系统提示\n\n${convA.shared}`, convA.dynamic),
  })).session;
  t.after(() => sessionA.dispose());
  await sessionA.prompt('执行任务 A');

  const sessionB = (await factory.create({
    assistantSessionId: 'task-b', cwd: cwdB, agentDir: root, sessionDir: join(root, 'sessions-b'),
    skills, config: baseConfig(claude, `基础系统提示\n\n${convB.shared}`, convB.dynamic),
  })).session;
  t.after(() => sessionB.dispose());
  await sessionB.prompt('执行任务 B');

  assert.equal(capturedBodies.length, 2);
  const sysA = capturedBodies[0]!.system!;
  const sysB = capturedBodies[1]!.system!;
  assert.equal(sysA.length, 2);
  assert.equal(sysB.length, 2);

  // system[0]（公共前缀块）跨智能体、跨 worktree 完全逐字一致且保留原 cache_control
  assert.deepEqual(sysA[0], sysB[0]);
  assert.ok(sysA[0]!.cache_control, '公共前缀块应保留 cache_control');
  assert.match(sysA[0]!.text, /### 项目默认约束\n只改 docs 目录。/);
  assert.match(sysA[0]!.text, /### 工作目录的 AGENTS\.md/);
  assert.match(sysA[0]!.text, /可按用户意图匹配以下 Skill/);
  assert.doesNotMatch(sysA[0]!.text, /task-worktree/);
  assert.doesNotMatch(sysA[0]!.text, /执行智能体「/);
  assert.doesNotMatch(sysA[0]!.text, new RegExp(MULTIVAC_SYSTEM_DYNAMIC_BOUNDARY));

  // system[1]（动态尾部块）不新增断点，各自包含对应 <cwd> 与智能体指令
  assert.equal(sysA[1]!.cache_control, undefined);
  assert.equal(sysB[1]!.cache_control, undefined);
  assert.match(sysA[1]!.text, /<cwd>[\s\S]*task-worktree-a/);
  assert.match(sysA[1]!.text, /执行智能体「审查员」的指令\n先列风险再给建议。/);
  assert.match(sysB[1]!.text, /<cwd>[\s\S]*task-worktree-b/);
  assert.match(sysB[1]!.text, /执行智能体「实现者」的指令\n先写测试再改代码。/);
});

test('Anthropic OAuth 路径保留身份块与原断点数量，非 Anthropic 协议清理边界标记', async t => {
  const root = await mkdtemp(join(tmpdir(), 'multivac-prefix-oauth-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const runtime = await createPiModelRuntime({ authPath: join(root, 'auth.json'), modelsPath: null, refreshOnCreate: false });
  const claude = runtime.getModels('anthropic').find(m => m.id.includes('claude') && m.api === 'anthropic-messages')!;
  const openai = runtime.getModels('openai').find(m => m.api === 'openai-responses')!;

  const bodies: Array<Record<string, unknown>> = [];
  const captureFetch: NonNullable<StreamOptions['fetch']> = async (_input, init) => {
    bodies.push(JSON.parse(String(init?.body)));
    return Response.json({ error: { message: '已捕获请求体' } }, { status: 400 });
  };

  const markedSystem = `公共系统前缀\n\n${MULTIVAC_SYSTEM_DYNAMIC_BOUNDARY}\n\n<cwd>\n/tmp/a\n</cwd>\n\n角色指令`;
  const context = { systemPrompt: markedSystem, messages: [{ role: 'user' as const, content: '测试', timestamp: 0 }] };

  // OAuth token（sk-ant-oat01- 前缀）路径：保留 Claude Code 身份块，拆第二块但不增加总断点数
  await runtime.completeSimple(claude, context, { apiKey: 'sk-ant-oat01-fake-oauth-token', maxRetries: 0, fetch: captureFetch });
  const oauthSystem = bodies[0]!.system as AnthropicSystemBlock[];
  assert.equal(oauthSystem.length, 3);
  assert.match(oauthSystem[0]!.text, /Claude Code/);
  assert.ok(oauthSystem[0]!.cache_control);
  assert.equal(oauthSystem[1]!.text, '公共系统前缀');
  assert.ok(oauthSystem[1]!.cache_control);
  assert.equal(oauthSystem[2]!.text, '<cwd>\n/tmp/a\n</cwd>\n\n角色指令');
  assert.equal(oauthSystem[2]!.cache_control, undefined);

  // OpenAI Responses 路径：清理内部边界标记，默认启用 24h 缓存保留，且尊重显式 cacheRetention
  await runtime.completeSimple(openai, context, { apiKey: 'sk-test-placeholder', maxRetries: 0, fetch: captureFetch });
  const openaiBody = JSON.stringify(bodies[1]);
  assert.doesNotMatch(openaiBody, new RegExp(MULTIVAC_SYSTEM_DYNAMIC_BOUNDARY));
  assert.match(openaiBody, /公共系统前缀/);
  assert.match(openaiBody, /角色指令/);
  assert.equal(bodies[1]!.prompt_cache_retention, '24h');

  await runtime.completeSimple(openai, context, { apiKey: 'sk-test-placeholder', cacheRetention: 'none', maxRetries: 0, fetch: captureFetch });
  assert.equal(bodies[2]!.prompt_cache_retention, undefined);

  // Anthropic 路径保持默认 short（不自动升级为 1h 缓存写入）
  await runtime.completeSimple(claude, context, { apiKey: 'offline-placeholder', maxRetries: 0, fetch: captureFetch });
  const claudeSystem = bodies[3]!.system as Array<{ cache_control?: { ttl?: string } }>;
  assert.equal(claudeSystem[0]?.cache_control?.ttl, undefined);
});

test('子智能体不同 writeScope 共享 system[0] 公共前缀，且 writeScope 仍保留在 system[1] 系统指令层', async t => {
  const root = await mkdtemp(join(tmpdir(), 'multivac-prefix-subagent-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const authPath = join(root, 'auth.json');
  await writeFile(authPath, JSON.stringify({ anthropic: { type: 'api_key', key: 'offline-placeholder' } }));

  const capturedBodies: Array<{ system?: AnthropicSystemBlock[]; messages?: unknown[] }> = [];
  const runtime = await createPiModelRuntime({ authPath, modelsPath: null, modelsStorePath: join(root, 'catalog.json'), allowModelNetwork: false });
  const claude = runtime.getModels('anthropic').find(m => m.id.includes('claude') && m.api === 'anthropic-messages')!;
  const origStreamSimple = runtime.streamSimple.bind(runtime);
  runtime.streamSimple = (model, context, options) => origStreamSimple(model, context, {
    ...options,
    maxRetries: 0,
    fetch: async (_input, init) => {
      capturedBodies.push(JSON.parse(String(init?.body)));
      return Response.json({ error: { message: '已捕获请求体' } }, { status: 400 });
    },
  });

  const factory = new DefaultPiCoordinatorSessionFactory({
    authPath, modelsPath: null, temporaryRoot: root, createModelRuntime: async () => runtime,
  });

  const sessionA = (await factory.create({
    assistantSessionId: 'sub-a', cwd: root, agentDir: root, sessionDir: join(root, 'sessions-a'),
    config: { ...baseConfig(claude, '基础提示\n\n## 本任务的执行约定\n\n### 项目默认约束\n不改配置。'), subagent: { depth: 1, mode: 'write', writeScope: ['src/a.ts'] } },
  })).session;
  t.after(() => sessionA.dispose());
  await sessionA.prompt('修改 a.ts');

  const sessionB = (await factory.create({
    assistantSessionId: 'sub-b', cwd: root, agentDir: root, sessionDir: join(root, 'sessions-b'),
    config: { ...baseConfig(claude, '基础提示\n\n## 本任务的执行约定\n\n### 项目默认约束\n不改配置。'), subagent: { depth: 1, mode: 'write', writeScope: ['src/b.ts'] } },
  })).session;
  t.after(() => sessionB.dispose());
  await sessionB.prompt('修改 b.ts');

  assert.equal(capturedBodies.length, 2);
  const sysA = capturedBodies[0]!.system!;
  const sysB = capturedBodies[1]!.system!;
  assert.deepEqual(sysA[0], sysB[0]);
  assert.ok(sysA[0]!.cache_control);
  assert.match(sysA[0]!.text, /你是第一层子智能体.*委派第二层/);
  assert.doesNotMatch(sysA[0]!.text, /writeScope|src\/a\.ts/);
  assert.match(sysA[1]!.text, /本次方式：write；文件写入范围：\["src\/a\.ts"\]/);
  assert.match(sysB[1]!.text, /本次方式：write；文件写入范围：\["src\/b\.ts"\]/);
  assert.doesNotMatch(JSON.stringify(capturedBodies[0]!.messages), /文件写入范围/);
});

test('Anthropic 拆块后普通请求与 Claude 压缩请求重建完全一致的 system 块', async t => {
  const root = await mkdtemp(join(tmpdir(), 'multivac-prefix-compact-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const authPath = join(root, 'auth.json');
  await writeFile(authPath, JSON.stringify({ anthropic: { type: 'api_key', key: 'offline-placeholder' } }));

  const runtime = await createPiModelRuntime({ authPath, modelsPath: null, modelsStorePath: join(root, 'catalog.json'), allowModelNetwork: false });
  const claude = runtime.getModels('anthropic').find(m => m.id.includes('claude') && m.api === 'anthropic-messages')!;
  const origStreamSimple = runtime.streamSimple.bind(runtime);
  const capturedSystems: AnthropicSystemBlock[][] = [];

  runtime.streamSimple = (model, context, options) => {
    // 借由真实的 onPayload + fetch 拦截出站 JSON，同时返回合成成功流供 Pi 继续压缩流程。
    const probe = origStreamSimple(model, context, {
      ...options,
      maxRetries: 0,
      fetch: async (_input, init) => {
        const body = JSON.parse(String(init?.body)) as { system?: AnthropicSystemBlock[] };
        if (body.system) capturedSystems.push(body.system);
        return Response.json({ error: { message: 'capture' } }, { status: 400 });
      },
    });
    const stream = createAssistantMessageEventStream();
    void probe.result().then(() => {
      const reply: AssistantMessage = {
        role: 'assistant', model: model.id, api: model.api, provider: model.provider,
        timestamp: Date.now(), stopReason: 'stop',
        content: [{ type: 'text', text: '已核对并保留摘要。' }],
        usage: {
          input: 1, cacheRead: 100, cacheWrite: 1, output: 2, totalTokens: 104,
          cost: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, total: 0 },
        },
      };
      stream.push({ type: 'done', reason: 'stop', message: reply });
    });
    return stream;
  };

  let rawSession!: Awaited<ReturnType<typeof createAgentSession>>['session'];
  const factory = new DefaultPiCoordinatorSessionFactory({
    authPath, modelsPath: null, temporaryRoot: root, createModelRuntime: async () => runtime,
    createAgentSession: async options => {
      const result = await createAgentSession(options);
      rawSession = result.session;
      return result;
    },
  });

  await factory.create({
    assistantSessionId: 'compact-test', cwd: root, agentDir: root, sessionDir: join(root, 'sessions'),
    config: baseConfig(claude, '公共系统提示', '### 执行智能体「审查」的指令\n先列风险。'),
  });
  t.after(() => rawSession.dispose());

  await rawSession.prompt('第一轮长历史 ' + '记录'.repeat(2000));
  await rawSession.prompt('第二轮尾部' + '内容'.repeat(100));
  const normalSystem = capturedSystems.at(-1)!;
  await rawSession.compact('保留结论');
  const compactSystem = capturedSystems.at(-1)!;

  assert.equal(normalSystem.length, 2);
  assert.deepEqual(compactSystem, normalSystem);
});
