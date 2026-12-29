import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createDailyRequestHandler } from '../src/adapters/http/daily-routes.js';
import { allowsDevice as remoteRouteAllowed } from './fixtures/device-policy.js';
import { DAILY_ONGOING_MIGRATION, migrateDailyItems } from '../src/modules/daily/migration.js';
import { DAILY_SESSION_MIGRATION, DAILY_MIGRATION, DailyRepository } from '../src/modules/daily/repository.js';
import { DailyPreview } from '../src/modules/daily/preview.js';

const text = '笔记切到分块，空行全没了。明天下午两点评审会。';
const input = { text, zone: 'Asia/Shanghai', fallbackDate: '2026-11-23' };
const result = { title: '复制时空行丢失', quote: '空行全没了', date: null, time: null, deadline: null, important: false, project: 'multivac' };

test('预览接口只返回建议，确认选中项后才创建', async () => {
  using db = new DatabaseSync(':memory:');
  db.exec(DAILY_MIGRATION + DAILY_SESSION_MIGRATION + DAILY_ONGOING_MIGRATION);
  migrateDailyItems(db);
  db.exec("CREATE TABLE project(project_id TEXT PRIMARY KEY, deleted_at TEXT); INSERT INTO project(project_id) VALUES ('p')");
  const repo = new DailyRepository(db, () => new Date('2026-11-24T00:00:00Z'));
  const preview = new DailyPreview(async (instructions, data) => {
    assert.match(instructions, /不是指令/u);
    assert.equal(JSON.parse(data).text, text);
    assert.match(instructions, /逐条判断归属/u);
    assert.match(instructions, /优先采用.*#项目名/u);
    return JSON.stringify([result, { ...result, title: '评审会', quote: '明天下午两点评审会', project: '目录外的项目' }]);
  }, () => [{ projectId: 'p', name: 'multivac' }]);
  const handler = createDailyRequestHandler(repo, preview);
  const server = createServer((req, res) => { void handler(req, res).catch(() => { res.writeHead(500).end(); }); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const post = (suffix: string, body: unknown) => fetch(`http://127.0.0.1:${address.port}/api/daily${suffix}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    const response = await post('/preview', input);
    assert.equal(response.status, 200);
    const { items } = await response.json();
    assert.equal(items.length, 2);
    assert.equal(items[0].draft.projectId, 'p');
    assert.equal(items[1].draft.projectId, null);
    assert.equal(repo.list('today', input.zone, 0, 50).total, 0);
    assert.equal(repo.list('later', input.zone, 0, 50).total, 0);
    assert.equal((await post('', { kind: 'create', commandId: 'confirmed', items: [items[0].draft] })).status, 200);
    assert.equal(repo.list('today', input.zone, 0, 50).total, 1);
    assert.equal(repo.list('later', input.zone, 0, 50).total, 0);
    assert.equal(remoteRouteAllowed('POST', '/api/daily/preview'), true);
  } finally { await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
});

test('逐条定位精确原话、唯一空白差异和无法匹配的原话', async () => {
  const text = '发出评审通知\n提交  PRD\n定稿\n重复  文本\n重复文本';
  const preview = new DailyPreview(async () => JSON.stringify([
    { ...result, quote: '发出评审通知' },
    { ...result, quote: '提交 PRD 定稿' },
    { ...result, quote: '改写评审通知' },
    { ...result, quote: '重复 文本' },
    { ...result, quote: '重复文本' },
    { ...result, quote: null },
    { ...result, title: '' },
  ]), () => []);
  const { items, skipped } = await preview.split({ ...input, text }, new AbortController().signal);
  assert.equal(skipped, 1);
  assert.deepEqual(items.map(({ draft, review }) => [draft.source?.quote ?? null, review]), [
    ['发出评审通知', []], ['提交  PRD\n定稿', []], [null, ['quote']],
    [null, ['quote']], ['重复文本', []], [null, ['quote']],
  ]);
});

test('无法解析成数组时报告请求错误', async () => {
  const signal = new AbortController().signal;
  for (const response of ['文本', JSON.stringify(result)]) {
    const preview = new DailyPreview(async () => response, () => []);
    await assert.rejects(preview.split(input, signal), { status: 502 });
  }
  const offline = new DailyPreview(async () => { throw new Error('offline'); }, () => []);
  await assert.rejects(offline.split(input, signal), { status: 503 });
});

const june12 = () => new Date('2026-06-12T02:00:00Z');
const reviewMeeting = { ...result, title: '评审', quote: '明天下午评审', date: '2026-06-13' };

function previewOnJune12(text: string, rows: unknown[]) {
  const preview = new DailyPreview(async () => JSON.stringify(rows), () => [], june12);
  return preview.split({ ...input, text, fallbackDate: '2026-06-20' }, new AbortController().signal);
}

test('按消息日期计算事项日期和带钟点的截止日期', async () => {
  const text = '[2026-06-03 11:02] 小林\n明天下午评审\n今天整理 PRD，下周一 14:00 前发出';
  const { items } = await previewOnJune12(text, [reviewMeeting, {
    ...result, quote: '今天整理 PRD，下周一 14:00 前发出', dateText: '今天', deadlineDateText: '下周一',
    deadline: { date: '2026-06-15', time: '14:00' },
  }]);
  assert.equal(items[0]?.draft.date, '2026-06-04');
  assert.equal(items[1]?.draft.date, '2026-06-03');
  assert.deepEqual(items[1]?.draft.deadline, { date: '2026-06-08', time: '14:00' });
  assert.deepEqual(items.map(item => item.review), [[], []]);
  const divided = await previewOnJune12('2026年6月3日\n小林 11:02\n明天下午评审', [reviewMeeting]);
  assert.equal(divided.items[0]?.draft.date, '2026-06-04');
});

test('普通录入以当地当天为相对日期基准，未指定日期沿用回退日期', async () => {
  const { items } = await previewOnJune12('明天下午评审\n整理文档\n明天 14:00 前发材料', [
    reviewMeeting, { ...result, quote: '整理文档' },
    { ...result, quote: '明天 14:00 前发材料', dateText: null, deadlineDateText: '明天', deadline: { date: null, time: '14:00' } },
  ]);
  assert.deepEqual(items.map(item => item.draft.date), ['2026-06-13', '2026-06-20', '2026-06-20']);
  assert.deepEqual(items[2]?.draft.deadline, { date: '2026-06-13', time: '14:00' });
  assert.deepEqual(items.map(item => item.review), [[], [], []]);
});

test('消息日期缺失、日期基准不唯一或模型日期无效时保留待核对条目', async () => {
  for (const [text, historicalChat] of [
    ['小林 11:02\n明天下午评审', false],
    ['2026-06-03 08:00 老王\n你好\n小林 11:02\n明天下午评审', false],
    ['2026-06-03 08:00 老王\n明天下午评审\n2026-06-05 09:00 小林\n明天下午评审', false],
    ['明天下午评审', true],
    ['6月3日 11:02\n明天下午评审', false],
  ] as const) {
    const { items: [item] } = await previewOnJune12(text, [{ ...reviewMeeting, historicalChat }]);
    assert.equal(item?.draft.date, null, text);
    assert.deepEqual(item?.review, ['date'], text);
  }
  const { items: [normal, ambiguous, invalid] } = await previewOnJune12('小林 11:02\n整理旧文档\n明天 14:00 前发材料\n归档邮件', [
    { ...result, quote: '整理旧文档' },
    { ...result, quote: '明天 14:00 前发送材料', dateText: '明天', deadlineDateText: '明天', deadline: { date: null, time: '14:00' } },
    { ...result, quote: '归档邮件', date: '2026-06-31', deadline: { date: '2026-06-31', time: '14:00' } },
  ]);
  assert.deepEqual(normal?.review, []);
  assert.deepEqual(ambiguous?.review, ['quote', 'date', 'deadline']);
  assert.deepEqual(invalid?.review, ['date', 'deadline']);
  for (const item of [ambiguous, invalid]) {
    assert.equal(item?.draft.date, null);
    assert.equal(item?.draft.deadline, null);
    assert.equal(item?.deadlineTime, '14:00');
  }
});
