import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { crc32 } from 'node:zlib';
import sharp from 'sharp';
import { WHITEBOARD_LIMITS as limits } from '@multivac/contracts';
import { createMultivacApplication } from '../src/bootstrap/application.js';
import { WhiteboardService } from '../src/application/whiteboard-service.js';
import { SqliteWhiteboardRepository, WHITEBOARD_MIGRATION } from '../src/storage/sqlite-whiteboard-repository.js';
import { testApplicationEnvironment } from './fixtures/test-environment.js';

const token = 'whiteboard-test-token-with-more-than-32-bytes';
const remote = { host: 'remote.example', origin: 'https://remote.example' };
const hash = (data: Buffer) => createHash('sha256').update(data).digest('hex');
const root = '/api/whiteboard';
const imageId = 'a'.repeat(64);
const image = { type: 'image', id: 'i', fileId: imageId, x: 0, y: 0, width: 1, height: 1, angle: 0, version: 1, scale: [1, 1] };
const scene = { format: 1, background: '#fff', elements: [image] };

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'whiteboard-http-'));
  const app = createMultivacApplication({ ...testApplicationEnvironment(dir), MULTIVAC_MODE: 'production',
    MULTIVAC_REMOTE_ENABLED: '1', MULTIVAC_REMOTE_TOKEN: token, MULTIVAC_REMOTE_ORIGIN: remote.origin });
  t.after(async () => {
    app.server.closeAllConnections();
    await new Promise<void>(resolve => app.server.close(() => resolve()));
    await app.close();
    await rm(dir, { recursive: true, force: true });
  });
  await app.ready;
  await new Promise<void>(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const address = app.server.address();
  assert.ok(address && typeof address === 'object');
  const { port } = address;
  function http(path: string, method = 'GET', data?: Buffer | string, headers: Record<string, string> = {}) {
    return new Promise<{ status: number; headers: import('node:http').IncomingHttpHeaders; data: Buffer; json: () => ReturnType<typeof JSON.parse> }>((resolve, reject) => {
      const req = request({ hostname: '127.0.0.1', port, path, method, headers: {
        ...(typeof data === 'string' ? { 'content-type': 'application/json' } : {}), ...headers,
      } }, res => {
        const buffers: Buffer[] = [];
        res.on('data', chunk => buffers.push(chunk));
        res.on('end', () => {
          const bytes = Buffer.concat(buffers);
          resolve({ status: res.statusCode!, headers: res.headers, data: bytes, json: () => JSON.parse(bytes.toString()) });
        });
      });
      req.on('error', reject);
      if (data) req.write(data);
      req.end();
    });
  }
  const initial = await http(root);
  assert.equal(initial.status, 200);
  assert.equal(initial.headers['cache-control'], 'no-store');
  const scope: string = initial.json().scope;
  const post = (write: object) => http(`${root}/commands`, 'POST', JSON.stringify({ scope, ...write }));
  return { http, post, scope, dbPath: app.paths.databasePath };
}

test('HTTP 白板命令：严格输入、幂等、冲突分码、过期点和损坏内容保护', async t => {
  const { http, post, dbPath } = await fixture(t);
  const command = { commandId: 'abc', expectedRevision: 0, kind: 'clear' };
  assert.equal((await http(root, 'POST')).status, 405);
  assert.equal((await http(`${root}/points/../commands`, 'POST', JSON.stringify(command))).status, 400);
  assert.equal((await http(`${root}/points?limit=51`)).status, 400);
  assert.equal((await http(`${root}/points?before=0&before=1`)).status, 400);
  assert.equal((await http(`${root}/commands`, 'POST', '{')).status, 400);
  assert.equal((await http(`${root}/commands`, 'POST', '{}', { 'content-type': 'application/jsonp' })).status, 415);
  assert.equal((await http(`${root}/commands`, 'POST', ' '.repeat(limits.commandBytes + 1))).status, 413);
  assert.equal((await post({ ...command, zoom: 1 })).status, 400);
  assert.equal((await post({ ...command, scope: 'c'.repeat(32) })).json().error.code, 'SCOPE_CHANGED');
  assert.equal((await post({ ...command, kind: 'save', scene })).status, 422);
  assert.equal((await http(`${root}/commands/abc`)).status, 404);
  const first = await post(command);
  assert.equal(first.status, 200);
  const receipt = first.json();
  assert.deepEqual((await http(`${root}/commands/abc`)).json(), receipt);
  assert.deepEqual((await post({ kind: 'clear', expectedRevision: 0, commandId: 'abc' })).json(), receipt);
  assert.equal((await post({ ...command, expectedRevision: 1 })).json().error.code, 'COMMAND_REUSED');
  const stale = await post({ ...command, commandId: 'def' });
  assert.equal(stale.status, 409);
  assert.equal(stale.json().error.code, 'REVISION_CONFLICT');
  assert.equal(stale.json().error.currentRevision, 1);
  assert.equal((await http(`${root}/points`)).json().items[0].id, receipt.pointId);
  const db = new DatabaseSync(dbPath);
  t.after(() => db.close());
  db.exec("UPDATE whiteboard_point SET expires_at='1970-01-01T00:00:00.000Z'");
  assert.equal((await post({ kind: 'restore', expectedRevision: 1, commandId: 'r', pointId: receipt.pointId })).status, 410);
  db.exec("UPDATE whiteboard_head SET scene_json='private'");
  const bad = await http(root);
  assert.equal(bad.status, 500);
  assert.equal(bad.headers['cache-control'], 'no-store');
  assert.doesNotMatch(bad.data.toString(), /private|stack/);
});

test('真实图片流限额、摘要、伪格式和多帧校验；场景只带引用元数据', async t => {
  const { http, post, scope } = await fixture(t);
  const headers = { 'content-type': 'application/octet-stream', 'x-whiteboard-scope': scope };
  const upload = (data: Buffer) => http(`${root}/images/${hash(data)}`, 'PUT', data, headers);
  const data = await sharp({ create: { width: 1, height: 1, channels: 3, background: 'blue' } }).png().toBuffer();
  const id = hash(data);
  assert.equal((await http(`${root}/images/${id}`)).status, 404);
  assert.equal((await http(`${root}/images/${id}`, 'PUT', data)).status, 400);
  assert.equal((await http(`${root}/images/${id}`, 'PUT', data, { ...headers, 'content-type': 'image/png' })).status, 415);
  assert.equal((await http(`${root}/images/${imageId}`, 'PUT', data, headers)).status, 400);
  assert.equal((await upload(Buffer.alloc(limits.imageBytes + 1))).status, 413);
  assert.equal((await upload(Buffer.from('<svg/>'))).status, 415);
  const gif = await sharp(Buffer.from([0, 0, 0, 255, 0, 0]), { raw: { width: 1, height: 2, channels: 3, pageHeight: 1 } }).gif().toBuffer();
  assert.equal((await upload(gif)).status, 415);
  const chunk = Buffer.alloc(20);
  chunk.writeUInt32BE(8); chunk.write('acTL', 4); chunk.writeUInt32BE(2, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, 16)), 16);
  assert.equal((await upload(Buffer.concat([data.subarray(0, 33), chunk, data.subarray(33)]))).status, 415);
  const meta = (await upload(data)).json();
  assert.deepEqual(meta, { id, width: 1, height: 1, bytes: data.length, mime: 'image/png' });
  assert.deepEqual((await upload(data)).json(), meta);
  assert.deepEqual((await http(root)).json().images, []);
  assert.equal((await post({ kind: 'save', commandId: 'image', expectedRevision: 0, scene: { ...scene, elements: [{ ...image, fileId: id }] } })).status, 200);
  const replay = await post({ kind: 'save', commandId: 'image', expectedRevision: 0, scene: { elements: [{ ...image, fileId: id }], background: '#fff', format: 1 } });
  assert.equal(replay.json().revision, 1);
  assert.deepEqual((await http(root)).json().images, [meta]);
  const result = await http(`${root}/images/${id}`);
  assert.equal(result.headers['content-type'], meta.mime);
  assert.equal(result.headers['x-content-type-options'], 'nosniff');
  assert.equal(result.headers['cache-control'], 'no-store');
  assert.deepEqual(result.data, data);
});

test('远程登录后仍拒绝所有白板路由', async t => {
  const { http } = await fixture(t);
  const login = await http('/api/access/login', 'POST', JSON.stringify({ token }), remote);
  assert.equal(login.status, 200);
  const cookie = login.headers['set-cookie']![0]!.split(';')[0]!;
  for (const [path, method] of [['', 'GET'], ['/points', 'GET'], ['/commands', 'POST'], ['/commands/abc', 'GET'],
    [`/images/${imageId}`, 'GET'], [`/images/${imageId}`, 'PUT']] as const) {
    assert.equal((await http(root + path, method, undefined, { ...remote, cookie })).status, 403);
  }
});

test('启动维护回收孤图，关闭取消每日后续清理', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(WHITEBOARD_MIGRATION);
  const repo = new SqliteWhiteboardRepository(db);
  const add = () => repo.putImage(repo.snapshot().scope, { id: imageId, bytes: 1, mime: 'image/png', width: 1, height: 1 }, Buffer.of(0), new Date(0).toISOString());
  add();
  const stop = new WhiteboardService(repo).startMaintenance();
  t.mock.timers.tick(1);
  assert.equal(repo.image(imageId), undefined);
  add();
  stop();
  t.mock.timers.tick(86400001);
  assert.ok(repo.image(imageId));
});
