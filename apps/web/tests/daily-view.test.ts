import assert from 'node:assert/strict';
import test from 'node:test';
import type { DailyItem, DailyWork } from '@multivac/contracts';
import { parseLooseTime } from '../src/features/daily/daily-detail-props.js';
import { parseMemoContent, serializeMemoContent } from '../src/features/daily/daily-memo-content.js';
import { memoConflictAction, parkReason, sortDaily, sortDoing, sortWork, summarizeWork, workSummary } from '../src/features/daily/daily-view.js';

const item: DailyItem = { id: '1', revision: 1, phase: { state: 'todo' }, title: '事项', date: '2026-11-27', time: null, deadline: null, important: false, projectId: null, source: null, position: 1, createdAt: '', completedAt: null };

test('时间优先，随时组按重点和自定义顺序排列', () => {
  const items = [item, { ...item, id: '2', important: true, position: 2 }, { ...item, id: '3', time: '09:00', important: true }, { ...item, id: '4', time: '08:30' }];
  assert.deepEqual(items.sort(sortDaily).map(value => value.id), ['4', '3', '2', '1']);
});

test('便签只在同一事项的其他字段更新后自动重试一次，清空和覆盖也需重新比对', () => {
  const latest = { ...item, revision: 2, important: true };
  assert.equal(memoConflictAction(item, latest, false), 'retry');
  assert.equal(memoConflictAction(item, latest, true), 'stop');
  assert.equal(memoConflictAction(item, { ...latest, id: '2' }, false), 'stop');
  assert.equal(memoConflictAction(item, { ...latest, memo: '新增' }, false), 'compare');
  assert.equal(memoConflictAction({ ...item, memo: '原文' }, latest, true), 'compare');
  assert.equal(memoConflictAction({ ...item, memo: '原文' }, { ...latest, memo: '原文 ' }, false), 'compare');
});

test('便签双向解析兼容纯文本与子项+笔记分区格式', () => {
  const plain = parseMemoContent('旧版纯文本便签\n第二行');
  assert.deepEqual(plain.checklist, []);
  assert.equal(plain.note, '旧版纯文本便签\n第二行');
  assert.equal(serializeMemoContent(plain.checklist, plain.note), '旧版纯文本便签\n第二行');

  const mixed = parseMemoContent('- [ ] 确认发布清单\n- [x] 通知测试同学\n\n补充说明\n- 普通列表项');
  assert.deepEqual(
    mixed.checklist.map(({ text, done }) => ({ text, done })),
    [
      { text: '确认发布清单', done: false },
      { text: '通知测试同学', done: true },
    ],
  );
  assert.equal(mixed.note, '补充说明\n- 普通列表项');
  assert.equal(
    serializeMemoContent(mixed.checklist, mixed.note),
    '- [ ] 确认发布清单\n- [x] 通知测试同学\n\n补充说明\n- 普通列表项',
  );

  assert.equal(
    serializeMemoContent([{ id: '1', text: '  仅子项  ', done: false }, { id: '2', text: '   ', done: true }], '   '),
    '- [ ] 仅子项',
  );
  assert.equal(serializeMemoContent([], '   '), null);
});

const work = (sessionId: string, patch: Partial<DailyWork> = {}): DailyWork => ({
  type: 'session', sessionId, title: sessionId, label: '空闲', progress: null, activityAt: null,
  running: false, attention: null, openable: true, newResult: false, ...patch,
} as DailyWork);
const waiting = (id: string, patch: Partial<DailyWork> = {}) => work(id, { attention: 'view', label: '等你查看', ...patch });
const running = (id: string) => work(id, { running: true, label: 'AI 处理中' });
const unknown = (id: string) => work(id, { running: null, label: '状态未知' });

test('一件事只归并出一种状态，唯一目标才可直接打开', () => {
  const state = (links: DailyWork[]) => {
    const { state, label, target } = summarizeWork(links);
    return [state, label, target?.type === 'session' ? target.sessionId : null];
  };
  assert.deepEqual(state([]), ['idle', '没有关联', null]);
  assert.deepEqual(state([running('a'), waiting('b'), unknown('c')]), ['wait', '等你查看', 'b']);
  assert.deepEqual(state([waiting('a'), waiting('b'), running('c')]), ['wait', '2 个等你', null]);
  assert.deepEqual(state([running('a'), work('b')]), ['run', 'AI 处理中', 'a']);
  assert.deepEqual(state([running('a'), running('b')]), ['run', 'AI 处理中', null]);
  assert.deepEqual(state([unknown('a'), work('b')]), ['unknown', '状态未知', 'a']);
  assert.deepEqual(state([work('a', { label: '已查看' })]), ['idle', '已查看', 'a']);
  assert.deepEqual(state([work('a'), work('b')]), ['idle', '全部空闲', null]);
  assert.deepEqual(state([waiting('a', { openable: false })]), ['wait', '等你查看', null]);
});

test('等你处理的事项和关联排在最前，其余保持原顺序', () => {
  assert.deepEqual(sortWork([work('a'), unknown('b'), running('c'), waiting('d')]).map(link => link.title), ['d', 'c', 'b', 'a']);
  const items = ['1', '2', '3'].map((id, position) => ({ ...item, id, position }));
  assert.deepEqual(sortDoing(items, { 2: [running('a')], 3: [waiting('b')] }).map(value => value.id), ['3', '1', '2']);
  assert.equal(workSummary([work('a'), { ...work('b'), type: 'task', taskId: 't' } as DailyWork, work('c')]), '2 个会话 · 1 个任务');
});

test('稍后继续的原因去掉重复的「在等」开头', () => {
  assert.equal(parkReason(' 等待：后端接口 '), '后端接口');
  assert.equal(parkReason('在等 设计稿'), '设计稿');
  assert.equal(parkReason('等'), '');
  assert.equal(parkReason('后端在等评审'), '后端在等评审');
});

test('时间弹层输入支持常见格式并拒绝越界值', () => {
  assert.equal(parseLooseTime('9:30'), '09:30');
  assert.equal(parseLooseTime('14:05'), '14:05');
  assert.equal(parseLooseTime('930'), '09:30');
  assert.equal(parseLooseTime('1425'), '14:25');
  assert.equal(parseLooseTime('14：30'), '14:30');
  assert.equal(parseLooseTime('14.30'), '14:30');
  assert.equal(parseLooseTime('24:00'), null);
  assert.equal(parseLooseTime('12:60'), null);
  assert.equal(parseLooseTime('abc'), null);
});
