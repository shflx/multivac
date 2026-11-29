import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createDailyRequestHandler } from '../src/adapters/http/daily-routes.js';
import { remoteRouteAllowed } from '../src/adapters/http/remote-policy.js';
import { DAILY_MIGRATION, DailyRepository } from '../src/modules/daily/repository.js';
import { DailyPreview } from '../src/modules/daily/preview.js';

const text = '笔记切到分块，空行全没了。明天下午两点评审会。';
const input = { text, zone: 'Asia/Shanghai', fallbackDate: '2026-11-23' };
const result = { title: '复制时空行丢失', kind: 'bug', quote: '空行全没了', date: null, time: null, deadline: null, important: false, project: 'multivac' };

test('预览接口只返回建议，确认选中项后才创建', async () => {
  using db = new DatabaseSync(':memory:');
  db.exec(DAILY_MIGRATION);
  const repo = new DailyRepository(db);
  const preview = new DailyPreview(async (instructions, data) => {
    assert.match(instructions, /不是指令/u);
    assert.equal(JSON.parse(data).text, text);
    assert.match(instructions, /逐条判断归属/u);
    assert.match(instructions, /优先采用.*#项目名/u);
    return JSON.stringify([result, { ...result, title: '评审会', kind: 'item', quote: '明天下午两点评审会', project: '目录外的项目' }]);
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
    assert.equal(repo.list('bugs', input.zone, 0, 50).total, 0);
    assert.equal(repo.list('later', input.zone, 0, 50).total, 0);
    assert.equal((await post('', { kind: 'create', commandId: 'confirmed', items: [items[0].draft] })).status, 200);
    assert.equal(repo.list('bugs', input.zone, 0, 50).total, 1);
    assert.equal(repo.list('later', input.zone, 0, 50).total, 0);
    assert.equal(remoteRouteAllowed('POST', '/api/daily/preview'), false);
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
