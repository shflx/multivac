import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { AnalysisStore } from '../src/modules/analysis/analysis-store.js';
import { remoteRouteAllowed } from '../src/adapters/http/remote-policy.js';

test('分析本重开后保留独立身份，删除时级联移除子记录和上传文件', () => {
  const root = mkdtempSync(join(process.cwd(), '.analysis-test-'));
  let store = new AnalysisStore(root);
  try {
    const first = store.create('原名');
    const second = store.create('第二本');
    const files = store.files(first.id);
    mkdirSync(files, { recursive: true });
    writeFileSync(join(files, 'upload'), '资料');
    store.db.prepare('INSERT INTO project_link VALUES(?,?,?)').run(first.id, 'project', 0);
    store.db.prepare('INSERT INTO note VALUES(?,?,0,?,1,?)').run('note', first.id, '标题', '[]');
    store.db.prepare('INSERT INTO source VALUES(?,?,?)').run('source', first.id, JSON.stringify({ id: 'source', kind: 'text', name: '资料', checked: true, pageCount: 1 }));
    store.rename(first.id, '新名');
    store.close();
    store = new AnalysisStore(root);
    assert.equal(store.get(first.id).name, '新名');
    assert.equal(store.get(first.id).conversationId, first.conversationId);
    assert.notEqual(store.get(second.id).conversationId, first.conversationId);
    store.remove(first.id);
    assert.equal(existsSync(files), false);
    assert.deepEqual(store.list().map(book => book.id), [second.id]);
    for (const table of ['source', 'project_link', 'note', 'conversation']) {
      assert.equal(store.db.prepare(`SELECT count(*) AS count FROM ${table} WHERE notebook_id=?`).get(first.id)?.count, 0);
    }
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('分析本接口不在远程白名单', () => {
  for (const method of ['GET', 'POST', 'PUT', 'DELETE']) {
    for (const path of ['/api/analysis', '/api/analysis/example', '/api/analysis/example/sources']) {
      assert.equal(remoteRouteAllowed(method, path), false);
    }
  }
});
