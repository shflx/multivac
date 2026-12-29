import assert from 'node:assert/strict';
import test from 'node:test';
import type { Task, TaskRelationSummary } from '@multivac/contracts';
import { taskLabel, taskColumn, matchesTask, plainSummary, radarGroup, taskStatusView } from '../src/features/tasks/task-panel-state.js';
const task = (id: string, status: Task['status'], completedAt: string | null = null): Task => ({ taskId: id, title: id, goal: '目标', scope: '', projectId: null, groupId: null, parentTaskId: null, dependencyIds: [], priority: 'medium', acceptance: true, acceptanceCriteria: '', revision: 1, status, sessionId: null, currentRunId: null, reason: '真实原因', nextStep: '下一步', createdAt: '', updatedAt: '', completedAt });
test('任务状态投影不掩盖执行失败，暂停可筛选', () => {
  assert.equal(taskColumn(task('failed', 'failed')), 'waiting');
  assert.equal(taskColumn(task('recover', 'recovery')), 'waiting');
  assert.equal(taskColumn(task('queue', 'queued')), 'idle');
  assert.equal(matchesTask(task('paused', 'paused'), '', 'all', 'paused', []), true);
});
test('行动优先分组：未确认停止仍算执行中，请求与异常先交给用户，排队暂停归待开始', () => {
  assert.equal(radarGroup(task('a', 'done'), [], true), 'running');
  assert.equal(radarGroup(task('a', 'cancelled'), [], true), 'running');
  assert.equal(radarGroup(task('a', 'done'), [], false), 'done');
  assert.equal(radarGroup(task('a', 'cancelled'), [], false), 'done');
  assert.equal(radarGroup(task('a', 'failed'), [], false), 'attention');
  assert.equal(radarGroup(task('a', 'recovery'), [], false), 'attention');
  assert.equal(radarGroup(task('a', 'review'), [], false), 'attention');
  const request = { taskId: 'a', status: 'pending', kind: 'clarification' } as Parameters<typeof radarGroup>[1][number];
  assert.equal(radarGroup(task('a', 'waiting'), [request], false), 'attention');
  assert.equal(radarGroup(task('a', 'waiting'), [], false), 'upcoming');
  assert.equal(radarGroup(task('a', 'running'), [], false), 'running');
  for (const status of ['idle', 'queued', 'paused'] as const) assert.equal(radarGroup(task('a', status), [], false), 'upcoming');
});
test('子任务执行进度即时呈现，正式交付状态和人工请求优先，处理中随父执行归入执行中', () => {
  const child: Task = { ...task('child', 'waiting'), executionTaskId: 'parent', executionProgress: 'pending' };
  assert.equal(taskLabel(child), '待处理');
  assert.equal(taskLabel({ ...child, executionProgress: 'processing' }), '处理中');
  assert.equal(taskLabel({ ...child, executionProgress: 'ready' }), '已处理，待核对');
  assert.equal(taskLabel({ ...child, executionProgress: 'paused' }), '待继续');
  assert.equal(taskLabel({ ...child, executionProgress: 'ready', status: 'review' }), '审核中');
  assert.equal(taskLabel({ ...child, executionProgress: 'ready', status: 'done' }), '已完成');
  assert.equal(taskLabel({ ...child, status: 'failed' }), '执行失败');
  assert.equal(radarGroup({ ...child, executionProgress: 'processing' }, [], false), 'running');
  assert.equal(radarGroup(child, [], false), 'upcoming');
  assert.equal(taskLabel(task('legacy', 'waiting')), '阻塞');
});
test('行内只标出例外状态，前置任务未满足的排队任务说明为被阻塞', () => {
  for (const status of ['idle', 'running', 'done'] as const) assert.equal(taskStatusView(task(status, status)).exceptional, false);
  for (const status of ['queued', 'paused', 'failed', 'recovery', 'cancelled'] as const) assert.equal(taskStatusView(task(status, status)).exceptional, true);
  const relation = (done: number) => ({ parent: null, children: { total: 0, done: 0 }, dependencies: { total: 1, done, firstUnmet: null } }) as unknown as TaskRelationSummary;
  assert.deepEqual(taskStatusView(task('queue', 'queued'), [], relation(0)), { label: '被阻塞', tone: 'waiting', exceptional: true });
  assert.equal(taskStatusView(task('queue', 'queued'), [], relation(1)).label, '排队中');
});
test('列表摘要去掉 Markdown 标记，保留普通符号与标识符', () => {
  assert.equal(plainSummary('## 目标\n\n- **保留** `筛选`\n1. 查看[文档](https://example.com)\n> 说明'), '目标 保留 筛选 查看文档 说明');
  assert.equal(plainSummary('核对 task_id 与 a * b * c'), '核对 task_id 与 a * b * c');
});
