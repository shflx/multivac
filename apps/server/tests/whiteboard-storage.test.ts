import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { WHITEBOARD_LIMITS as limits, type WhiteboardWrite } from '@multivac/contracts';
import { readWrite } from '../src/modules/whiteboard/whiteboard.js';
import { SqliteAssistantStore, WHITEBOARD_VERSION } from '../src/storage/sqlite-assistant-store.js';
import { SqliteWhiteboardRepository, WHITEBOARD_MIGRATION } from '../src/storage/sqlite-whiteboard-repository.js';

const time = (days: number) => new Date(days * 86400000).toISOString();
const frame = { type: 'frame', id: 'f', name: '画框', x: 0, y: 0, width: 1, height: 1, angle: 0, version: 1 } as const;
const scene = { format: 1 as const, elements: [frame], background: '#fff' };
const meta = { id: 'a'.repeat(64), bytes: 1, width: 1, height: 1, mime: 'image/png' as const };
const photo = { type: 'image' as const, id: 'i', fileId: meta.id, x: 0, y: 0, width: 1, height: 1, angle: 0, version: 1, scale: [1, 1] as [1, 1] };
const illustrated = { ...scene, elements: [frame, photo] };

function fixture(t: TestContext) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(WHITEBOARD_MIGRATION);
  const repo = new SqliteWhiteboardRepository(db);
  const { scope } = repo.snapshot();
  function apply(commandId: string, expectedRevision: number, input: Pick<WhiteboardWrite, 'kind'> & { scene?: unknown; pointId?: string }, day = 0) {
    const write = { commandId, expectedRevision, scope, ...input };
    return repo.apply(readWrite(write), JSON.stringify(write), time(day));
  }
  return { db, repo, scope, apply };
}

test('同基线只有一次提交，回执重放不推进；删除全部留点，恢复可逆且支持游标', t => {
  const { repo, apply } = fixture(t);
  const first = apply('a', 0, { kind: 'save', scene });
  assert.equal(first.pointId, null);
  assert.throws(() => apply('b', 0, { kind: 'replace', scene }), { currentRevision: 1 });
  const cleared = apply('b', 1, { kind: 'save', scene: { ...scene, elements: [] } });
  assert.deepEqual(apply('a', 0, { kind: 'save', scene }), first);
  assert.throws(() => apply('a', 0, { kind: 'clear' }), { code: 'COMMAND_REUSED' });
  assert.equal(repo.snapshot().revision, 2);
  const restored = apply('c', 2, { kind: 'restore', pointId: cleared.pointId! });
  assert.deepEqual(repo.snapshot().scene, scene);
  apply('d', 3, { kind: 'restore', pointId: restored.pointId! });
  assert.deepEqual(repo.snapshot().scene.elements, []);
  const page = repo.points(4, 2, time(0));
  assert.deepEqual(page.items.map(p => p.sourceRevision), [3, 2]);
  const tail = repo.points(page.nextBefore!, 2, time(0));
  assert.equal(tail.items[0]?.reason, 'clear');
  assert.equal(tail.items[0]?.frames, 1);
  assert.equal(tail.nextBefore, null);
});

test('建点后回执插入失败，场景、点和图片引用全部回滚；损坏场景拒绝覆盖', t => {
  const { db, repo, scope, apply } = fixture(t);
  repo.putImage(scope, meta, Buffer.of(0), time(0));
  apply('a', 0, { kind: 'save', scene: illustrated });
  db.exec(`CREATE TRIGGER fault BEFORE INSERT ON whiteboard_receipt BEGIN SELECT RAISE(ABORT, 'fault'); END`);
  assert.throws(() => apply('b', 1, { kind: 'clear' }), /fault/);
  assert.equal(repo.receipt('b'), undefined);
  assert.deepEqual(repo.snapshot().scene, illustrated);
  assert.equal(repo.points(2, 1, time(0)).items.length, 0);
  assert.equal(db.prepare('SELECT image_id FROM whiteboard_head_image').get()?.image_id, meta.id);
  assert.equal(db.prepare('SELECT * FROM whiteboard_point_image').get(), undefined);
  db.exec(`DROP TRIGGER fault; UPDATE whiteboard_head SET scene_json='{}'`);
  assert.throws(() => apply('b', 1, { kind: 'save', scene }), /损坏/);
  assert.throws(() => repo.snapshot(), /损坏/);
});

test('共享图片最后一个点过期才开始宽限；重引取消清理，回执不跟随点删除', t => {
  const { repo, scope, apply } = fixture(t);
  repo.putImage(scope, meta, Buffer.of(0), time(0));
  apply('a', 0, { kind: 'save', scene: illustrated });
  const first = apply('b', 1, { kind: 'replace', scene: illustrated });
  apply('c', 2, { kind: 'clear' }, 10);
  const restore = { kind: 'restore' as const, pointId: first.pointId! };
  assert.throws(() => apply('d', 3, restore, 30), { status: 410 });
  assert.equal(repo.points(4, 10, time(30)).items.length, 1);
  repo.prune(time(30), 10);
  assert.throws(() => apply('d', 3, restore, 30), { status: 404 });
  assert.deepEqual(repo.receipt('b'), first);
  repo.prune(time(40), 10);
  repo.prune(time(46), 10);
  assert.ok(repo.image(meta.id));
  apply('d', 3, { kind: 'save', scene: illustrated }, 46);
  repo.prune(time(48), 10);
  apply('e', 4, { kind: 'save', scene }, 48);
  repo.prune(time(54), 10);
  assert.ok(repo.image(meta.id));
  repo.prune(time(55), 10);
  assert.equal(repo.image(meta.id), undefined);
});

test('图片库、场景像素和恢复点空间满时拒绝写入，不提前清除', t => {
  const { db, repo, scope, apply } = fixture(t);
  const elements = Array.from('abcde', c => {
    const id = c.repeat(64);
    repo.putImage(scope, { ...meta, id, width: 4000, height: 4000 }, Buffer.of(0), time(0));
    return { ...photo, fileId: id, id: c };
  });
  assert.throws(() => apply('a', 0, { kind: 'replace', scene: { ...scene, elements } }), { code: 'IMAGE_LIMIT' });
  apply('a', 0, { kind: 'replace', scene });
  db.prepare('UPDATE whiteboard_point SET bytes=?').run(limits.recoveryBytes);
  assert.throws(() => apply('b', 1, { kind: 'clear' }), { code: 'RECOVERY_LIMIT' });
  assert.equal(repo.snapshot().revision, 1);
  db.prepare('UPDATE whiteboard_image SET bytes=?').run(limits.libraryBytes);
  assert.throws(() => repo.putImage(scope, { ...meta, id: 'f'.repeat(64) }, Buffer.of(0), time(0)), { code: 'LIBRARY_LIMIT' });
  while (repo.prune(time(7), 2)) { /* 分批回收未绑定的上传 */ }
  assert.equal(repo.image(meta.id), undefined);
});

test('旧库升级前备份，重复打开保留 scope 和场景', t => {
  const dir = mkdtempSync(join(tmpdir(), 'whiteboard-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const path = join(dir, 'db');
  new SqliteAssistantStore(path).close();
  const legacy = new DatabaseSync(path);
  legacy.exec(`DROP TABLE whiteboard_head; DELETE FROM schema_migrations WHERE version >= ${WHITEBOARD_VERSION}`);
  legacy.close();
  const store = new SqliteAssistantStore(path);
  const { scope } = store.whiteboard.snapshot();
  store.whiteboard.apply({ scope, commandId: 'a', expectedRevision: 0, kind: 'save', scene }, 'a', time(0));
  store.close();
  const reopened = new SqliteAssistantStore(path);
  assert.deepEqual(reopened.whiteboard.snapshot(), { scope, scene, images: [], revision: 1, updatedAt: time(0) });
  reopened.close();
  const backups = readdirSync(dir).filter(name => name.endsWith('.bak'));
  assert.equal(backups.length, 1);
  const backup = new DatabaseSync(join(dir, backups[0]!), { readOnly: true });
  assert.equal(backup.prepare("SELECT 1 FROM sqlite_schema WHERE name='whiteboard_head'").get(), undefined);
  backup.close();
});
