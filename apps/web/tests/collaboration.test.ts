import assert from 'node:assert/strict';
import test from 'node:test';
import type { SubagentListItem } from '@multivac/contracts';
import { batches, buildAxis, collaboration, laneGeometry, lowBudget, partition, roundElapsedMs, roundKey, selectRound, selectTaskRound, type TaskFacts, statusLabel, subagentToolLink, summarizeRound }
  from '../src/features/subagents/collaboration.js';

import { readHistory, taskRunReader } from '../src/features/subagents/collaboration-data.js';

function child(id: string, fields: Partial<SubagentListItem> = {}): SubagentListItem {
  return {
    id, sessionId: `child:${id}`, parentSessionId: 'work', parentTitle: '会话', parentCommandId: 'turn',
    parentToolCallId: `call:${id}`, taskId: null, taskRunId: null, batchId: 'batch', executor: null,
    agent: { agentId: 'a', name: '检查员', description: '', delegable: true, modelProfileId: null, thinkingLevel: null,
      instructions: '', fixed: false, revision: 1, createdAt: 'now', updatedAt: 'now' },
    mode: 'read', goal: '核对内容', reason: '独立核对', deliverable: '结论', writeScope: [], summary: '核对完毕',
    status: 'succeeded', stopConfirmed: true, summaryTruncated: false, outputBytes: 0, elapsedMs: 3000,
    toolCalls: 1, totalTokens: null, currentStep: null, changedFiles: [], commitHashes: [], maxMillis: 30000,
    maxOutputBytes: 1000, createdAt: 'now', startedAt: 'now', endedAt: 'now', ...fields,
  };
}

test('委派卡片按命令锚点插入消息流，与活动命令无关', () => {
  const items = [child('new'), child('previous', { parentCommandId: 'old' })];
  const result = collaboration(items, [
    { kind: 'trace', key: 'old', commandId: 'old', tools: [] },
    { kind: 'trace', key: 'new', commandId: 'turn', tools: [] },
  ], []);
  assert.deepEqual([...result.after.values()], [[items[1]], [items[0]]]);
});

test('同目标委派独立保留，不穿过其他批次合并，插入消息按工具调用定位', () => {
  const items = [child('1'), child('2'), child('3', { batchId: 'other' }), child('4')];
  const result = collaboration([...items].reverse(), [
    { kind: 'trace', key: 'early', commandId: 'turn', superseded: true, tools: [{ toolCallId: 'call:1',
      toolName: 'delegate_to_subagent', displayName: '委派', commandId: 'turn', cursor: '1', status: 'succeeded',
      summary: '', detail: null, isError: false, startedAt: 'now', endedAt: 'now', detailState: 'absent', authorization: null }] },
    { kind: 'trace', key: 'late', commandId: 'turn', tools: [] },
  ], []);
  assert.deepEqual(batches([...items]).map(group => group.map(item => item.id)), [['1', '2'], ['3'], ['4']]);
  assert.deepEqual(result.after.get(0), [items[0]]);
  assert.deepEqual(result.after.get(1), items.slice(1));
});

test('只有确认停止后才统计终态，所有非成功终态计入失败并保留具体原因类别', () => {
  const failures = (['failed', 'cancelled', 'interrupted', 'exhausted'] as const).map(status => child(status, { status }));
  const pending = child('pending', { status: 'reconcile', stopConfirmed: false });
  const stopping = child('stopping', { status: 'stopping', stopConfirmed: false });
  const succeeded = child('ok');
  assert.deepEqual(partition([...failures, pending, stopping, succeeded]), { running: [pending, stopping], failed: failures, completed: [succeeded] });
  assert.deepEqual([...failures, pending, stopping].map(statusLabel), ['失败', '已取消', '已中断', '额度耗尽', '停止待核对', '停止中']);
});

const T0 = Date.parse('2025-01-01T00:00:00.000Z');
const iso = (seconds: number) => new Date(T0 + seconds * 1000).toISOString();
const trace = (commandId: string, status: 'running' | 'succeeded' | 'failed' | 'cancelled', endedAt: string | null = iso(600)) =>
  ({ commandId, status, startedAt: iso(0), endedAt });

test('选轮：有委派的活动命令优先，否则取最新委派所属轮，旧轮只按自身轨迹判断结束', () => {
  // 服务端列表按 created_at 降序。
  const items = [child('b', { parentCommandId: 'second', createdAt: iso(20) }), child('a', { parentCommandId: 'first', createdAt: iso(10) })];
  const traces = [trace('first', 'succeeded'), trace('second', 'succeeded')];
  const active = selectRound(items, 'first', traces)!;
  assert.equal(active.commandId, 'first');
  assert.deepEqual(active.main, { kind: 'active', startedAt: iso(0) });
  // 新命令尚无委派时继续展示最近一轮，且不能套用新命令的运行状态。
  const fallback = selectRound(items, 'third', traces)!;
  assert.equal(fallback.commandId, 'second');
  assert.equal(fallback.main.kind, 'ended');
  assert.equal(selectRound(items, null, [trace('second', 'running', null)])!.main.kind, 'unknown');
  assert.equal(selectRound(items, null, [])!.main.kind, 'unknown');
  assert.equal(selectRound([], 'third', traces), null);
});

test('同轮委派按 createdAt 升序排列', () => {
  const items = [child('late', { createdAt: iso(30) }), child('early', { createdAt: iso(5) }), child('other', { parentCommandId: 'x', createdAt: iso(1) })];
  assert.deepEqual(selectRound(items, 'turn', [])!.items.map(item => item.id), ['early', 'late']);
});

test('汇总对改动文件与提交去重', () => {
  const summary = summarizeRound([
    child('1', { changedFiles: ['a/x.ts', 'b/y.ts'], commitHashes: ['abc1234567'] }),
    child('2', { changedFiles: ['a/x.ts', 'a/y.ts'], commitHashes: ['abc1234567', 'def7654321'] }),
    child('3', { status: 'failed' }),
    child('4', { status: 'running', stopConfirmed: false }),
  ]);
  assert.equal(summary.total, 4);
  assert.equal(summary.changedFiles, 3);
  assert.deepEqual(summary.commits, ['abc1234567', 'def7654321']);
  assert.deepEqual([summary.completed.length, summary.failed.length, summary.running.length], [2, 1, 1]);
});

test('时限从 createdAt 起算，剩余不足 20% 或 60 秒才提示', () => {
  const running = (fields: Partial<SubagentListItem>) => child('r', { status: 'running', stopConfirmed: false, createdAt: iso(0), startedAt: iso(30), ...fields });
  const long = running({ maxMillis: 600_000 });
  assert.equal(lowBudget(long, T0 + 479_000), null);
  assert.deepEqual(lowBudget(long, T0 + 481_000), { deadlineMs: T0 + 600_000, leftMs: 119_000 });
  const short = running({ maxMillis: 100_000 });
  assert.equal(lowBudget(short, T0 + 40_000), null);
  assert.deepEqual(lowBudget(short, T0 + 41_000), { deadlineMs: T0 + 100_000, leftMs: 59_000 });
  assert.deepEqual(lowBudget(short, T0 + 200_000), { deadlineMs: T0 + 100_000, leftMs: 0 });
  assert.equal(lowBudget(running({ maxMillis: 100_000, stopConfirmed: true }), T0 + 90_000), null);
  assert.equal(lowBudget(running({ maxMillis: 100_000, status: 'stopping' }), T0 + 90_000), null);
});

test('排队超过 5 秒才绘制；startedAt 缺失时不伪造执行段', () => {
  const span = 120_000;
  const quick = laneGeometry(child('q', { createdAt: iso(0), startedAt: iso(5), endedAt: iso(60) }), T0, span, T0 + 90_000);
  assert.equal(quick.queue, null);
  assert.ok(Math.abs(quick.run!.left - 5 / 120 * 100) < 1e-9 && Math.abs(quick.run!.width - 55 / 120 * 100) < 1e-9);
  const slow = laneGeometry(child('s', { createdAt: iso(0), startedAt: iso(6), endedAt: iso(60) }), T0, span, T0 + 90_000);
  assert.equal(slow.queue?.ms, 6000);
  const waiting = laneGeometry(child('w', { status: 'preparing', stopConfirmed: false, createdAt: iso(0), startedAt: null, endedAt: null }), T0, span, T0 + 30_000);
  assert.equal(waiting.run, null);
  assert.equal(waiting.queue?.ms, 30_000);
});

test('几何值钳制在 [0,100] 且为有限数', () => {
  const values = (geometry: ReturnType<typeof laneGeometry>) => [geometry.queue?.left, geometry.queue?.width, geometry.run?.left, geometry.run?.width, geometry.limit?.left]
    .filter(value => value !== undefined) as number[];
  const outside = laneGeometry(child('o', { status: 'running', stopConfirmed: false, createdAt: iso(-60), startedAt: iso(-50), endedAt: null, maxMillis: 1000 }), T0, 120_000, T0 + 500_000);
  const broken = laneGeometry(child('b', { createdAt: 'bad', startedAt: 'bad', endedAt: null }), T0, 120_000, T0);
  for (const value of [...values(outside), ...values(broken)]) assert.ok(Number.isFinite(value) && value >= 0 && value <= 100, String(value));
  assert.deepEqual(outside.run, { left: 0, width: 100 });
});

test('刻度跨度至少 2 分钟按间隔取整，运行中补“现在”并省略相撞刻度', () => {
  const short = buildAxis(30_000, false);
  assert.equal(short.spanMs, 120_000);
  assert.deepEqual(short.ticks.map(tick => tick.label), ['0', '2 分']);
  const running = buildAxis(400_000, true);
  assert.equal(running.spanMs, 480_000);
  assert.deepEqual(running.ticks.map(tick => tick.label), ['0', '2 分', '4 分', '现在']);
  const long = buildAxis(50 * 60_000, false);
  assert.ok(long.ticks.length >= 5 && long.ticks.length <= 7, String(long.ticks.length));
  assert.ok(buildAxis(NaN, true).ticks.every(tick => Number.isFinite(tick.pct)));
});

test('本轮用时：主轮结束取轨迹结束时刻，仍有委派运行时取当前时刻', () => {
  const items = [child('1', { createdAt: iso(10), startedAt: iso(11), endedAt: iso(100) })];
  assert.equal(roundElapsedMs(selectRound(items, null, [trace('turn', 'succeeded', iso(300))])!, T0 + 999_000), 300_000);
  const running = [child('1', { status: 'running', stopConfirmed: false, createdAt: iso(10), startedAt: iso(11), endedAt: null })];
  assert.equal(roundElapsedMs(selectRound(running, 'turn', [trace('turn', 'running', null)])!, T0 + 50_000), 50_000);
});

test('任务历史同命令同批次也不跨运行合并，未定位调用不从工具行移除', () => {
  const items = [child('a', { taskRunId: 'r1' }), child('b', { taskRunId: 'r2' }), child('legacy')];
  const result = collaboration([child('missing', { parentCommandId: 'other' }), ...items.reverse()], [
    { kind: 'trace', key: 'trace', commandId: 'turn', tools: [] },
    { kind: 'trace', key: 'detached', commandId: 'other', unanchored: true, tools: [] },
  ], [], 'task');
  assert.deepEqual(batches(result.after.get(0)!).map(group => group.map(item => item.id)), [['a'], ['b'], ['legacy']]);
  assert.equal(result.calls.has('call:missing'), false);
});

const run = { taskId: 'task', runId: 'r2', sessionId: 'work', commandId: 'turn', status: 'running', stopConfirmed: false, createdAt: iso(0), updatedAt: iso(10) } as const;
const facts = (currentRunId: string | null): TaskFacts => ({ task: { taskId: 'task', currentRunId }, runs: [run] });

test('当前现场仅取同任务同会话的当前运行，跨命令但不跨运行，缺失归属不推断', () => {
  const current = child('current', { taskId: 'task', taskRunId: 'r2', createdAt: iso(1) });
  const later = { ...current, id: 'later', parentCommandId: 'other', createdAt: iso(2) };
  const items = [later, current, { ...current, taskRunId: 'r1' }, { ...current, taskRunId: null },
    { ...current, parentSessionId: 'other' }, { ...current, taskId: 'other' }];
  const select = (detail: TaskFacts | null) => selectTaskRound(items, 'task', 'work', detail);
  assert.deepEqual(select(facts('r2'))?.items, [current, later]);
  for (const detail of [null, { task: facts('r2').task }, { ...facts('r2'), runs: [{ ...run, sessionId: 'other' }] }]) {
    assert.equal(select(detail), null);
  }
  assert.equal(selectTaskRound([{ ...current, taskRunId: null }], 'task', 'work', facts('r2')), null);
  for (const detail of [facts(null), facts('r3')]) assert.equal(select(detail)?.main.kind, 'unknown');
});

test('新运行首次委派前保留最近有委派的结束轮，关闭键不跨运行', () => {
  const previous = { ...run, stopConfirmed: true, startedAt: iso(1), executionEndedAt: iso(9) };
  const older = { ...previous, runId: 'r1', createdAt: iso(-10), startedAt: iso(-9) };
  const next = { ...facts('r3'), runs: [older, { ...run, runId: 'r3', createdAt: iso(11) }, previous] };
  const done = child('done', { taskId: 'task', taskRunId: 'r2' });
  const items = [{ ...done, taskRunId: 'r1' }, done];
  const ended = selectTaskRound(items, 'task', 'work', next)!;
  assert.deepEqual(ended.items, [done]);
  assert.deepEqual(ended.main, { kind: 'ended', startedAt: iso(1), endedAt: iso(9) });
  assert.equal(roundKey('work', ended), 'work:r2');
  const resumed = { ...done, taskRunId: 'r3' };
  const active = selectTaskRound([...items, resumed], 'task', 'work', next)!;
  assert.deepEqual(active.items, [resumed]);
  assert.equal(active.main.kind, 'task');
  assert.equal(roundKey('work', active), 'work:r3');
});

test('子项全部结束仍保留主运行状态，确认停止后同轮可关闭', () => {
  const items = [child('done', { taskId: 'task', taskRunId: 'r2' })];
  assert.equal(selectTaskRound([], 'task', 'work', facts('r2')), null);
  for (const [status, label] of [['preparing', '准备中'], ['running', '执行中'], ['stopping', '停止中'], ['recovery', '停止待核对'], ['paused', '停止待核对']] as const) {
    const detail = { ...facts('r2'), runs: [{ ...run, status }] };
    const round = selectTaskRound(items, 'task', 'work', detail)!;
    assert.deepEqual(round.main, { kind: 'task', label, startedAt: iso(0) });
    assert.equal(summarizeRound(round.items).completed.length, 1);
    const ended = selectTaskRound(items, 'task', 'work', { ...facts(null), runs: [{ ...run, status, stopConfirmed: true }] })!;
    assert.deepEqual(ended.main, { kind: 'ended', startedAt: iso(0), endedAt: iso(10) });
    assert.equal(roundKey('work', ended), roundKey('work', round));
    assert.equal(summarizeRound(ended.items).running.length, 0);
  }
});

test('会话历史超过百项读全，缓存尾页未结束的委派继续核对', async () => {
  const items = Array.from({ length: 205 }, (_, i) => child(String(i), { taskRunId: `r${Math.floor(i / 100)}`, stopConfirmed: i !== 204 }));
  const read = async (offset: number) => ({ items: items.slice(offset, offset + 100), total: items.length,
    nextOffset: offset + 100 < items.length ? offset + 100 : null });
  const page = await readHistory(read, null);
  assert.deepEqual(page.items, items);
  items[204] = { ...items[204]!, stopConfirmed: true };
  assert.deepEqual((await readHistory(read, page)).items, items);
});

test('慢返回的旧运行或已离开的会话不能覆盖当前运行', async () => {
  const old = Promise.withResolvers<TaskFacts>();
  const leaving = Promise.withResolvers<TaskFacts>();
  const responses = [old.promise, Promise.resolve(facts('r2')), leaving.promise];
  const published: TaskFacts[] = [];
  const reader = taskRunReader(() => responses.shift()!, detail => { if (detail) published.push(detail); });
  const first = reader.refresh();
  await reader.refresh();
  old.resolve(facts('r1'));
  await first;
  const last = reader.refresh();
  reader.stop();
  leaving.resolve(facts('r3'));
  await last;
  assert.deepEqual(published, [facts('r2')]);
});

test('全局委派轨迹使用运行记录中的目标项目名并打开对应过程', () => {
  let opened = '';
  const item = child('global', { parentSessionId: 'global-coordinator', title: '核对说明', targetProject: { projectId: 'b', name: '项目乙' } });
  const link = subagentToolLink(item, T0, () => { opened = item.id; });
  assert.equal(link.text, '项目乙 · 核对说明');
  assert.match(link.label, /项目乙/);
  link.open();
  assert.equal(opened, item.id);
});

test('subagentToolLink 生成统一轨迹委派步骤条数据：智能体前置，区分成功、运行中与失败摘要', () => {
  const noop = () => {};
  const ok = subagentToolLink(child('ok', { title: '扫描令牌逃逸', elapsedMs: 18_000 }), T0 + 20_000, noop);
  assert.equal(ok.action, '委派');
  assert.equal(ok.actor, '检查员');
  assert.equal(ok.text, '扫描令牌逃逸');
  assert.equal(ok.state, 'succeeded');
  assert.equal(ok.status, '');
  assert.equal(ok.meta, '0:18');

  const running = subagentToolLink(child('run', {
    mode: 'write',
    status: 'running',
    stopConfirmed: false,
    createdAt: iso(0),
    elapsedMs: 5_000,
  }), T0 + 42_000, noop);
  assert.equal(running.actor, '检查员');
  assert.equal(running.state, 'running');
  assert.equal(running.status, '分工写');
  assert.equal(running.meta, '0:42');

  const failed = subagentToolLink(child('fail', {
    status: 'failed',
    summary: '未检出远端分支',
    elapsedMs: 11_000,
  }), T0 + 20_000, noop);
  assert.equal(failed.actor, '检查员');
  assert.equal(failed.state, 'failed');
  assert.equal(failed.status, '未检出远端分支');
  assert.equal(failed.meta, '0:11');

  const failedEmpty = subagentToolLink(child('fail-empty', {
    status: 'interrupted',
    summary: '   ',
    elapsedMs: 9_000,
  }), T0 + 20_000, noop);
  assert.equal(failedEmpty.state, 'failed');
  assert.equal(failedEmpty.status, '已中断');
  assert.equal(failedEmpty.meta, '0:09');
});
