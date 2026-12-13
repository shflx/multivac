import test from 'node:test';
import assert from 'node:assert/strict';
import type { CoordinatorModelConfig, SubagentRun } from '@multivac/contracts';
import type { SubagentRecord } from '../src/modules/agents/subagent-run.js';
import { needsSubagentTitleSummary, sanitizeSubagentTitle, SubagentTitleSummarizer } from '../src/application/subagent-title-summarizer.js';

const model: CoordinatorModelConfig = { provider: 'openai', modelId: 'gpt-4o-mini', thinkingLevel: 'off' };

function makeRecord(id: string, goal: string, title?: string): SubagentRecord {
  const run: SubagentRun = {
    id, sessionId: `sub-${id}`, parentSessionId: 'parent-1', parentCommandId: 'cmd-1', parentToolCallId: `call-${id}`,
    taskId: null, taskRunId: null,
    agent: { agentId: 'a1', name: '通用执行', description: '通用执行', instructions: '', modelProfileId: null, fixed: false, delegable: true, revision: 1, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' },
    executor: null, mode: 'execute', ...(title ? { title } : {}), goal, deliverable: '结果', reason: '委派', writeScope: [],
    status: 'running', summary: '', summaryTruncated: false, outputBytes: 0, elapsedMs: 0, toolCalls: 0, totalTokens: null,
    currentStep: null, changedFiles: [], commitHashes: [], maxMillis: 60_000, maxOutputBytes: 65_536,
    stopConfirmed: false, createdAt: '2026-01-01T00:00:00.000Z', startedAt: null, endedAt: null,
  };
  return { fingerprint: id, context: '', workingDirectory: { path: '/tmp', kind: 'managed' }, execution: null, runtimeConfig: null, markers: {}, run };
}

test('短目标跳过摘要，长目标或含换行时触发；输出清洗去掉引号、标记与末尾句号', () => {
  assert.equal(needsSubagentTitleSummary('检查运行面板组件复用'), false);
  assert.equal(needsSubagentTitleSummary('再次执行一次 180 秒前台 sleep 并回报实际耗时，验证子智能体长时间运行的稳定性'), true);
  assert.equal(needsSubagentTitleSummary('第一行\n第二行'), true);
  assert.equal(sanitizeSubagentTitle('「**验证 180 秒前台 sleep 耗时**。」\n第二行说明'), '验证 180 秒前台 sleep 耗时');
});

test('外置摘要器仅在配置了摘要模型且目标较长时生成一次并写回持久化记录', async () => {
  const records = new Map<string, SubagentRecord>();
  const shortRec = makeRecord('r-short', '运行局部检查');
  const longRec = makeRecord('r-long', '再次执行一次 180 秒前台 sleep 并回报实际耗时，验证子智能体长时间运行的稳定性');
  records.set(shortRec.run.id, shortRec);
  records.set(longRec.run.id, longRec);

  const calls: string[] = [];
  const published: SubagentRun[] = [];
  const summarizer = new SubagentTitleSummarizer({
    repository: {
      get: id => records.get(id) ?? null,
      save: rec => { records.set(rec.run.id, rec); },
      transaction: fn => fn(),
    },
    changed: run => { published.push(run); },
    resolveSummaryModel: async () => model,
    summarize: async (_sid, _rsid, _model, goal) => {
      calls.push(goal);
      return '“验证 180 秒前台 sleep 耗时。”';
    },
  });

  summarizer.observe(shortRec.run);
  summarizer.observe(longRec.run);
  summarizer.observe(longRec.run);
  await new Promise(resolve => setTimeout(resolve, 20));

  assert.equal(calls.length, 1);
  assert.equal(records.get('r-short')?.run.title, undefined);
  assert.equal(records.get('r-long')?.run.title, '验证 180 秒前台 sleep 耗时');
  assert.equal(published.length, 1);
  assert.equal(published[0]?.title, '验证 180 秒前台 sleep 耗时');
  summarizer.close();
});

test('未配置摘要模型或摘要失败时静默降级，不写回也不抛错', async () => {
  const records = new Map<string, SubagentRecord>();
  const rec = makeRecord('r-long', '再次执行一次 180 秒前台 sleep 并回报实际耗时，验证子智能体长时间运行的稳定性');
  records.set(rec.run.id, rec);

  let called = 0;
  let notified = 0;
  const noModel = new SubagentTitleSummarizer({
    repository: { get: id => records.get(id) ?? null, save: r => { records.set(r.run.id, r); }, transaction: fn => fn() },
    changed: () => { notified++; },
    resolveSummaryModel: async () => null,
    summarize: async () => { called++; return '不应调用'; },
  });
  noModel.observe(rec.run);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(called, 0);
  assert.equal(notified, 0);
  assert.equal(records.get('r-long')?.run.title, undefined);
  noModel.close();

  const failing = new SubagentTitleSummarizer({
    repository: { get: id => records.get(id) ?? null, save: r => { records.set(r.run.id, r); }, transaction: fn => fn() },
    changed: () => { notified++; },
    resolveSummaryModel: async () => model,
    summarize: async () => { throw new Error('network error'); },
  });
  failing.observe(rec.run);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(notified, 0);
  assert.equal(records.get('r-long')?.run.title, undefined);
  failing.close();
});
