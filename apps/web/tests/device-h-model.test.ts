import assert from 'node:assert/strict';
import test from 'node:test';
import type { DeviceSession } from '@multivac/contracts';
import {
  activityTime, alignedScrollTop, composerHeight, conversationStatus, desktopOnlyContext, groupSessions, projectTitles,
} from '../src/app/device/chat-model.js';

const NOW = new Date(2026, 6, 20, 15, 0);
const at = (month: number, day: number, hour = 9) => new Date(2026, month - 1, day, hour).toISOString();

function session(id: string, patch: Partial<DeviceSession> = {}): DeviceSession {
  return { sessionId: id, title: id, workspaceId: 'w', createdAt: at(7, 1), projectTitle: null, ...patch } as DeviceSession;
}

const ids = (groups: ReturnType<typeof groupSessions>) =>
  groups.map(group => [group.id, group.sessions.map(item => item.sessionId)]);

test('输入框按整行增高，最多五行', () => {
  assert.equal(composerHeight(0), 24);
  assert.equal(composerHeight(24.6), 24);
  assert.equal(composerHeight(48), 48);
  assert.equal(composerHeight(60), 72);
  assert.equal(composerHeight(480), 120);
});

test('输入框滚动停在整行', () => {
  assert.equal(alignedScrollTop(11), 0);
  assert.equal(alignedScrollTop(13), 24);
  assert.equal(alignedScrollTop(50), 48);
});

test('等待授权优先于运行中，再按最近活动分组并倒序', () => {
  const sessions = [
    session('old', { lastActivityAt: at(7, 2) }),
    session('early', { lastActivityAt: at(7, 20, 8) }),
    session('late', { lastActivityAt: at(7, 20, 12) }),
    session('run', { navigationRun: { processing: true, cursor: '1' } } as Partial<DeviceSession>),
    session('ask', { navigationRun: { processing: true, cursor: '1' } } as Partial<DeviceSession>),
  ];
  const groups = groupSessions(sessions, { query: '', project: null, waiting: new Set(['ask']), now: NOW });
  assert.deepEqual(ids(groups), [['attention', ['ask']], ['running', ['run']], ['today', ['late', 'early']], ['earlier', ['old']]]);
});

test('关键词与项目同时筛选，不返回空分组', () => {
  const sessions = [
    session('a', { title: '修复 Login', projectTitle: '甲' }),
    session('b', { title: '修复 login', projectTitle: '乙' }),
    session('c', { title: '其他', projectTitle: '甲' }),
  ];
  const options = { query: ' login ', project: '甲', waiting: new Set<string>(), now: NOW };
  assert.deepEqual(ids(groupSessions(sessions, options)), [['earlier', ['a']]]);
  assert.deepEqual(groupSessions(sessions, { ...options, query: '没有' }), []);
  assert.equal(projectTitles([...sessions, session('d')]).length, 2);
});

test('列表时间当天写时刻，跨年写年份', () => {
  assert.equal(activityTime(at(7, 20, 8), NOW), '08:00');
  assert.equal(activityTime(at(7, 2), NOW), '7月2日');
  assert.equal(activityTime(new Date(2025, 11, 31, 9).toISOString(), NOW), '2025年12月31日');
});

test('只允许发送本会话的消息引用', () => {
  const quote = { sourceRuntimeSessionId: 'r', sourceRuntimeEntryId: 'e', sourceRole: 'assistant' as const, text: '引用' };
  const none = { quote: null, readingQuote: null };
  assert.equal(desktopOnlyContext(none, 's'), false);
  assert.equal(desktopOnlyContext({ ...none, quote }, 's'), false);
  assert.equal(desktopOnlyContext({ ...none, quote: { ...quote, sourceSessionId: 's' } }, 's'), false);
  assert.equal(desktopOnlyContext({ ...none, quote: { ...quote, sourceSessionId: 'other' } }, 's'), true);
  assert.equal(desktopOnlyContext({ ...none, quote: {
    sourceKind: 'file', sourceSessionId: 's', sourceFile: { root: '/a', path: 'b' }, text: 'x',
  } }, 's'), true);
  assert.equal(desktopOnlyContext({ ...none, dailyItems: [{}] }, 's'), true);
});

test('页头状态：授权、停止、运行用时与上轮结果', () => {
  const base = { awaiting: false, cancelling: false, running: false, trace: undefined, now: NOW.getTime() };
  const trace = { status: 'running' as const, startedAt: new Date(NOW.getTime() - 65_000).toISOString() };
  assert.equal(conversationStatus(base).text, '空闲');
  assert.equal(conversationStatus({ ...base, running: true, trace }).text, '运行中 · 1:05');
  assert.equal(conversationStatus({ ...base, running: true, cancelling: true, trace }).text, '正在停止');
  assert.equal(conversationStatus({ ...base, running: true, awaiting: true, trace }).text, '等待授权');
  assert.equal(conversationStatus({ ...base, trace: { ...trace, status: 'cancelled' } }).text, '已停止');
});
