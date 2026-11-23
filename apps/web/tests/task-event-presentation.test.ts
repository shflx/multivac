import assert from 'node:assert/strict';
import test from 'node:test';
import type { TaskEvent } from '@multivac/contracts';
import { formatEventTime, presentTaskEvents } from '../src/features/tasks/task-event-presentation.js';

let id = 0;
const event = (kind: string, summary: string): TaskEvent => ({ eventId: ++id, taskId: 't', commandId: `c${id}`, revision: id, kind, summary, occurredAt: '2026-11-07T11:12:00.000Z', task: {} as TaskEvent['task'] });

test('进展隐藏执行过程记录，执行节点与旧属性名改写为可读说法', () => {
  const presented = presentTaskEvents([
    event('request', '请验收「报告」版本 1。'),
    event('settled', '运行记录：settled。'),
    event('execution-ended', '运行记录：execution-ended。'),
    event('progress-resumed', '运行记录：progress-resumed。'),
    event('assistant.tool.ended', '运行记录：assistant.tool.ended。'),
    event('future-kind', '运行记录：future-kind。'),
    event('updated', '任务属性已更新：acceptance、scope。'),
    event('started', '运行记录：started。'),
  ]);
  assert.deepEqual(presented.map((item) => item.text), ['请验收「报告」版本 1。', '本轮执行结束', '修改了验收、范围', '开始执行']);
  assert.equal(presented[0]!.tone, 'milestone');
});

test('完成说明只记一句、状态码换成中文，相邻重复记录合并计数', () => {
  const presented = presentTaskEvents([
    event('completion-report', '工作会话 dc740eaa-27ff 提交完成说明：已实现图标设置'),
    event('queued', '等待前置任务「准备接口」进入审核中或已完成；当前 idle。'),
    event('queued', '等待前置任务「准备接口」进入审核中或已完成；当前 queued。'),
    event('start', '已受理任务启动请求。'),
    event('start', '已受理任务启动请求。'),
    event('resume', '已补充执行额度，受理任务继续请求。'),
    event('decision', '用户已回应人工请求。'),
  ]);
  assert.deepEqual(presented.map((item) => [item.text, item.count]), [['工作会话提交了完成说明', 1], ['等待前置任务「准备接口」进入审核中或已完成；前置任务目前未开始。', 1], ['等待前置任务「准备接口」进入审核中或已完成；前置任务目前排队中。', 1], ['启动任务', 2], ['补充执行额度并继续任务', 1], ['已回应请求', 1]]);
});

test('进展时间当天只显示时刻，其余带上月日', () => {
  const now = new Date(2026, 10, 22, 15, 0);
  assert.equal(formatEventTime(new Date(2026, 10, 22, 9, 5).toISOString(), now), '09:05');
  assert.equal(formatEventTime(new Date(2026, 10, 7, 19, 12).toISOString(), now), '11月7日 19:12');
});
