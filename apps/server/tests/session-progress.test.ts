import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import type { AssistantMessageView, AssistantPublicEvent, CoordinatorModelConfig } from '@multivac/contracts';
import { createSessionSummaryModelResolver, SessionProgress } from '../src/application/session-progress.js';

const sessionId = 'work';
const model: CoordinatorModelConfig = { provider: 'fixture', modelId: 'fixture', thinkingLevel: 'high' };
const preferredSummaryModel: CoordinatorModelConfig = {
  source: 'controlled',
  profileId: 'fast-summary',
  provider: 'openai',
  modelId: 'gpt-4.1-mini',
  protocol: 'openai-responses',
  endpoint: null,
  resolvedEndpoint: 'https://api.openai.com/v1',
  thinkingLevel: 'off',
};

function fixture(options?: { resolveSummaryModel?: () => Promise<CoordinatorModelConfig | null> }) {
  const messages: AssistantMessageView[] = [];
  const calls: { model: CoordinatorModelConfig; signal: AbortSignal; text: string; resolve: (text: string) => void; reject: (reason: Error) => void }[] = [];
  let saved: { commandId: string; hint: string } | undefined;
  const progress = new SessionProgress({
    cache: {
      getProgress: () => saved?.hint,
      beginProgress: (_, commandId, hint) => { saved = { commandId, hint: saved?.hint || hint }; },
      updateProgress: (_, commandId, hint) => {
        if (saved?.commandId !== commandId) return false;
        saved.hint = hint;
        return true;
      },
    },
    commands: { getPromptAnchor: commandId => ({ baselineRuntimeEntryId: null, userRuntimeEntryId: `user-${commandId}` }) },
    readHistory: () => ({ messages, runtimeSessionId: 'history', leafEntryId: null }),
    changed: () => {},
    ...(options?.resolveSummaryModel ? { resolveSummaryModel: options.resolveSummaryModel } : {}),
    summarize: (_session, _history, actual, text, signal) => {
      return new Promise((resolve, reject) => calls.push({ model: actual, signal, text, resolve, reject }));
    },
  });
  function message(role: 'user' | 'assistant', runtimeEntryId: string, text: string) {
    messages.push({ role, id: runtimeEntryId, runtimeSessionId: 'history', runtimeEntryId, text, createdAt: '2026-12-01' });
  }
  function event(type: 'assistant.turn.ended' | 'assistant.run.succeeded' | 'assistant.run.cancelled', commandId: string) {
    progress.observe({ type, commandId, assistantSessionId: sessionId, eventId: 'event', cursor: '1', occurredAt: '2026-12-01', data: {} } satisfies AssistantPublicEvent);
  }
  return { progress, calls, message, event, read: () => saved?.hint };
}

test('交接写入目标，可见进展与真实结束依次更新同一轮', async t => {
  const { progress, calls, message, event, read } = fixture();
  t.after(() => progress.close());
  progress.start(sessionId, 'one', '排查模型配置同步失败', model);
  assert.equal(read(), '排查模型配置同步失败');
  assert.equal(calls.length, 0);
  message('user', 'user-one', '排查模型配置同步失败');
  message('assistant', 'working-one', '正在核对同步日志');
  event('assistant.turn.ended', 'one');
  event('assistant.turn.ended', 'one');
  await delay(525);
  assert.equal(calls.length, 1);
  assert.deepEqual(JSON.parse(calls[0]!.text), {
    previousSummary: '排查模型配置同步失败',
    recentContext: [
      { role: 'user', text: '排查模型配置同步失败' },
      { role: 'assistant', text: '正在核对同步日志' },
    ],
    goal: '排查模型配置同步失败',
    visible: '正在核对同步日志',
    outcome: 'running',
  });
  calls[0]!.resolve('核对同步日志');
  await Promise.resolve();
  assert.equal(read(), '核对同步日志');
  message('assistant', 'result-one', '已修复同步失败');
  event('assistant.run.succeeded', 'one');
  assert.equal(calls.length, 2);
  calls[1]!.resolve('修复模型配置同步失败');
  await Promise.resolve();
  assert.equal(read(), '修复模型配置同步失败');
});

test('新轮拒绝迟到结果，摘要失败时保留已有目标而不展示回复原文', async t => {
  const { progress, calls, message, event, read } = fixture();
  t.after(() => progress.close());
  progress.start(sessionId, 'old', '旧目标', model);
  message('user', 'user-old', '旧目标');
  message('assistant', 'result-old', '旧结果');
  event('assistant.turn.ended', 'old');
  event('assistant.run.succeeded', 'old');
  assert.equal(calls.length, 1);
  progress.start(sessionId, 'new', '继续', model);
  assert.equal(calls[0]!.signal.aborted, true);
  calls[0]!.resolve('迟到的旧结果');
  await Promise.resolve();
  // 已有总结时，新轮开始保留原总结不被“继续”覆盖。
  assert.equal(read(), '旧目标');
  message('user', 'user-new', '继续');
  message('assistant', 'result-new', '这是一段很长的最新助手回复，不应直接当作会话进展说明展示');
  event('assistant.run.succeeded', 'new');
  calls[1]!.reject(new Error('摘要失败'));
  await Promise.resolve();
  assert.equal(read(), '旧目标');
  progress.start(sessionId, 'cancelled', '第三轮目标', model);
  message('user', 'user-cancelled', '第三轮目标');
  event('assistant.run.cancelled', 'cancelled');
  assert.equal(calls.length, 2);
  assert.equal(read(), '旧目标');
});

test('配置了会话摘要模型时使用指定模型，未配置或不可用时安全回退到当前会话模型', async t => {
  let resolved: () => Promise<CoordinatorModelConfig | null> = async () => preferredSummaryModel;
  const { progress, calls, message, event, read } = fixture({ resolveSummaryModel: () => resolved() });
  t.after(() => progress.close());

  progress.start(sessionId, 'c1', '梳理发布清单', model);
  message('user', 'user-c1', '梳理发布清单');
  message('assistant', 'a1', '已完成清单整理');
  event('assistant.run.succeeded', 'c1');
  await delay(10);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0]!.model, preferredSummaryModel);
  assert.equal(model.thinkingLevel, 'high');
  calls[0]!.resolve('梳理发布清单');
  await Promise.resolve();
  assert.equal(read(), '梳理发布清单');

  // 偏好恢复默认（返回 null）时回退到当前会话模型。
  resolved = async () => null;
  progress.start(sessionId, 'c2', '核对回滚步骤', model);
  message('user', 'user-c2', '核对回滚步骤');
  message('assistant', 'a2', '已核对回滚步骤');
  event('assistant.run.succeeded', 'c2');
  await delay(10);
  assert.equal(calls.length, 2);
  assert.equal(calls[1]!.model, model);
  calls[1]!.resolve('核对回滚步骤');
  await Promise.resolve();
  assert.equal(read(), '核对回滚步骤');

  // 摘要模型解析抛错时安全降级回退到当前会话模型，不阻断摘要流程。
  resolved = async () => { throw new Error('模型已删除或凭据缺失'); };
  progress.start(sessionId, 'c3', '检查监控指标', model);
  message('user', 'user-c3', '检查监控指标');
  message('assistant', 'a3', '指标全部正常');
  event('assistant.run.succeeded', 'c3');
  await delay(10);
  assert.equal(calls.length, 3);
  assert.equal(calls[2]!.model, model);
  calls[2]!.resolve('检查监控指标');
  await Promise.resolve();
  assert.equal(read(), '检查监控指标');
});

test('会话摘要模型解析器强制非思考模式，并在配置缺失或失效时返回 null', async () => {
  let currentProfileId: string | null = null;
  let capturedOptions: { applyDefaultThinking?: boolean | 'if-supported' } | undefined;
  const resolve = createSessionSummaryModelResolver(
    () => currentProfileId,
    async (profileId, options) => {
      capturedOptions = options;
      if (profileId === 'removed') throw new Error('模型配置不存在或无效。');
      return {
        source: 'controlled',
        profileId,
        provider: 'openai',
        modelId: 'gpt-4.1-mini',
        protocol: 'openai-responses',
        endpoint: null,
        resolvedEndpoint: 'https://api.openai.com/v1',
      };
    },
  );

  assert.equal(await resolve(), null);

  currentProfileId = 'fast-mini';
  const configured = await resolve();
  assert.deepEqual(capturedOptions, { applyDefaultThinking: false });
  assert.equal(configured?.profileId, 'fast-mini');
  assert.equal(configured?.thinkingLevel, 'off');

  currentProfileId = 'removed';
  assert.equal(await resolve(), null);
});
