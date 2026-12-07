import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { Type } from 'typebox';
import { NOTE_ACCESS_HEADER } from '@multivac/contracts';
import { ReadResponseCache } from '../src/adapters/http/read-response-cache.js';
import { checkSchema } from '../src/modules/validation.js';
import { databaseReadVersion, optimizeSqliteDatabase } from '../src/storage/sqlite-statement-cache.js';

test('optimizeSqliteDatabase 复用语句并在本地与跨连接写入时推进写版本', async () => {
  const root = await mkdtemp(join(tmpdir(), 'multivac-perf-sqlite-'));
  const dbPath = join(root, 'test.sqlite');
  const db = new DatabaseSync(dbPath);
  const external = new DatabaseSync(dbPath);
  try {
    db.exec('CREATE TABLE item (id TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;');
    optimizeSqliteDatabase(db, dbPath);

    const stmt1 = db.prepare('SELECT value FROM item WHERE id = ?');
    const stmt2 = db.prepare('SELECT value FROM item WHERE id = ?');
    assert.equal(stmt1, stmt2);

    const v0 = databaseReadVersion(db);
    db.prepare('INSERT INTO item VALUES (?, ?)').run('a', '1');
    const v1 = databaseReadVersion(db);
    assert.notEqual(v1, v0);

    // 另一连接写入同文件时，PRAGMA data_version 推进，版本令牌同样变化。
    external.prepare('INSERT INTO item VALUES (?, ?)').run('b', '2');
    const v2 = databaseReadVersion(db);
    assert.notEqual(v2, v1);

    // DDL 后清空旧语句缓存，不复用失效的 StatementSync。
    db.exec('CREATE TABLE item_extra (id TEXT PRIMARY KEY) STRICT;');
    const stmt3 = db.prepare('SELECT value FROM item WHERE id = ?');
    assert.notEqual(stmt3, stmt1);
  } finally {
    external.close();
    db.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('ReadResponseCache 在同版本复用响应、写入后立即失效，并绕过加密与远程请求', async () => {
  let version = '1:1';
  let protectedNotes = false;
  let handlerCalls = 0;
  let payloadValue = 'v1';

  const cache = new ReadResponseCache({
    readVersion: () => version,
    hasProtectedNotes: () => protectedNotes,
  });

  const server = http.createServer((request, response) => {
    const path = new URL(request.url ?? '/', 'http://localhost').pathname;
    const remote = request.headers['x-test-remote'] === '1';
    const execute = async () => {
      handlerCalls += 1;
      const body = JSON.stringify({ value: payloadValue, calls: handlerCalls });
      response.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      response.end(body);
    };
    const cached = cache.tryServe(request, response, path, remote);
    if (cached.hit) return;
    void (cached.capture ? cached.capture(execute) : execute());
  });

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const get = async (path: string, headers?: Record<string, string>) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, { headers });
    return { status: res.status, body: await res.json() as { value: string; calls: number } };
  };

  try {
    // 1. 首次读取落缓存，第二次命中不重跑业务处理器。
    assert.deepEqual((await get('/api/workspaces')).body, { value: 'v1', calls: 1 });
    assert.deepEqual((await get('/api/workspaces')).body, { value: 'v1', calls: 1 });

    // 2. 数据库写版本推进后立即失效，绝不返回旧值。
    payloadValue = 'v2';
    version = '2:1';
    assert.deepEqual((await get('/api/workspaces')).body, { value: 'v2', calls: 2 });
    assert.deepEqual((await get('/api/workspaces')).body, { value: 'v2', calls: 2 });

    // 3. 远程请求与带笔记凭证头的请求必须绕过缓存。
    assert.deepEqual((await get('/api/workspaces', { 'x-test-remote': '1' })).body, { value: 'v2', calls: 3 });
    assert.deepEqual((await get('/api/workspaces', { [NOTE_ACCESS_HEADER]: 'tok' })).body, { value: 'v2', calls: 4 });

    // 4. 启用受保护笔记后，笔记路径绕过缓存。
    assert.deepEqual((await get('/api/notes')).body, { value: 'v2', calls: 5 });
    assert.deepEqual((await get('/api/notes')).body, { value: 'v2', calls: 5 });
    protectedNotes = true;
    version = '3:1';
    assert.deepEqual((await get('/api/notes')).body, { value: 'v2', calls: 6 });
    assert.deepEqual((await get('/api/notes')).body, { value: 'v2', calls: 7 });

    // 5. 未列入白名单的动态接口不缓存。
    assert.deepEqual((await get('/api/runs')).body, { value: 'v2', calls: 8 });
    assert.deepEqual((await get('/api/runs')).body, { value: 'v2', calls: 9 });
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('checkSchema 在首次解释校验与后续编译校验间语义一致', () => {
  const Schema = Type.Object({
    id: Type.String({ minLength: 1, pattern: '^[a-z0-9-]+$' }),
    count: Type.Integer({ minimum: 0 }),
  }, { additionalProperties: false });

  // 首次走解释校验，第二次起走 JIT 编译校验，正反用例均应一致。
  for (let i = 0; i < 4; i += 1) {
    assert.equal(checkSchema(Schema, { id: 'abc-1', count: i }), true);
    assert.equal(checkSchema(Schema, { id: 'ABC!', count: 1 }), false);
    assert.equal(checkSchema(Schema, { id: 'abc-1', count: -1 }), false);
    assert.equal(checkSchema(Schema, { id: 'abc-1', count: 1, extra: true }), false);
  }
});
