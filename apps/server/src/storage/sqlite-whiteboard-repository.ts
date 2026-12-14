import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { Type, type TSchema } from 'typebox';
import {
  WHITEBOARD_LIMITS as limits, WhiteboardImageMetaSchema, WhiteboardPointSchema, WhiteboardReceiptSchema,
  WhiteboardScopeSchema, type WhiteboardImageMeta, type WhiteboardReceipt, type WhiteboardScene, type WhiteboardWrite,
} from '@multivac/contracts';
import { checkSchema } from '../modules/validation.js';
import { inspectScene, readScene, WhiteboardError, type WhiteboardRepository } from '../modules/whiteboard/whiteboard.js';
import { runInTransaction } from './sqlite-transaction.js';

const empty = { format: 1, background: '#ffffff', elements: [] } satisfies WhiteboardScene;
const day = 86400000;
export const WHITEBOARD_MIGRATION = `
  CREATE TABLE IF NOT EXISTS whiteboard_head (
    singleton INTEGER PRIMARY KEY CHECK(singleton=1), scope TEXT NOT NULL UNIQUE,
    revision INTEGER NOT NULL CHECK(revision>=0), scene_json TEXT NOT NULL, updated_at TEXT
  ) STRICT;
  INSERT OR IGNORE INTO whiteboard_head VALUES (1, lower(hex(randomblob(16))), 0, '${JSON.stringify(empty)}', NULL);
  CREATE TABLE IF NOT EXISTS whiteboard_point (
    id TEXT PRIMARY KEY, source_revision INTEGER NOT NULL UNIQUE, reason TEXT NOT NULL CHECK(reason IN ('clear','replace','restore')),
    scene_json TEXT NOT NULL, element_count INTEGER NOT NULL, frame_count INTEGER NOT NULL, bytes INTEGER NOT NULL,
    created_at TEXT NOT NULL, expires_at TEXT NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS whiteboard_expiry ON whiteboard_point(expires_at);
  CREATE TABLE IF NOT EXISTS whiteboard_image (
    id TEXT PRIMARY KEY, mime TEXT NOT NULL, bytes INTEGER NOT NULL, width INTEGER NOT NULL, height INTEGER NOT NULL,
    data BLOB NOT NULL, created_at TEXT NOT NULL, orphan_since TEXT
  ) STRICT;
  CREATE INDEX IF NOT EXISTS whiteboard_orphan ON whiteboard_image(orphan_since);
  CREATE TABLE IF NOT EXISTS whiteboard_head_image (
    image_id TEXT PRIMARY KEY REFERENCES whiteboard_image(id) ON DELETE RESTRICT
  ) STRICT;
  CREATE TABLE IF NOT EXISTS whiteboard_point_image (
    point_id TEXT NOT NULL REFERENCES whiteboard_point(id) ON DELETE CASCADE,
    image_id TEXT NOT NULL REFERENCES whiteboard_image(id) ON DELETE RESTRICT,
    PRIMARY KEY(point_id,image_id)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS whiteboard_reverse ON whiteboard_point_image(image_id);
  CREATE TABLE IF NOT EXISTS whiteboard_receipt (
    command_id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, revision INTEGER NOT NULL UNIQUE, updated_at TEXT NOT NULL, point_id TEXT
  ) STRICT;
`;

const Head = Type.Object({
  scope: WhiteboardScopeSchema, revision: WhiteboardReceiptSchema.properties.revision,
  updatedAt: Type.Union([WhiteboardReceiptSchema.properties.updatedAt, Type.Null()]), json: Type.String(),
});
const unreferenced = `NOT EXISTS (SELECT 1 FROM whiteboard_head_image WHERE image_id=whiteboard_image.id)
  AND NOT EXISTS (SELECT 1 FROM whiteboard_point_image WHERE image_id=whiteboard_image.id)`;

function decode<T extends TSchema>(schema: T, row: unknown) {
  if (!checkSchema(schema, row)) throw new Error('白板数据损坏。');
  return row;
}

function storedScene(json: string) {
  try { return readScene(JSON.parse(json)); }
  catch { throw new Error('白板场景损坏。'); }
}

export class SqliteWhiteboardRepository implements WhiteboardRepository {
  constructor(private readonly db: DatabaseSync) {}

  private checkScope(scope: string) {
    const row = this.db.prepare('SELECT scope FROM whiteboard_head').get();
    if (row?.scope !== scope) throw new WhiteboardError(409, 'SCOPE_CHANGED', '白板数据根已切换。');
  }

  private head() {
    return decode(Head, this.db.prepare('SELECT scope,revision,updated_at AS updatedAt,scene_json AS json FROM whiteboard_head').get());
  }

  private metadata(id: string) {
    const row = this.db.prepare('SELECT id,mime,width,height,bytes FROM whiteboard_image WHERE id=?').get(id);
    return row && decode(WhiteboardImageMetaSchema, { ...row });
  }

  private images(ids: Set<string>) {
    let bytes = 0;
    let pixels = 0;
    return [...ids].map(id => {
      const meta = this.metadata(id);
      if (!meta) throw new WhiteboardError(422, 'MISSING_IMAGE', '请先补传白板图片。');
      bytes += meta.bytes;
      pixels += meta.width * meta.height;
      if (bytes > limits.sceneImageBytes || pixels > limits.scenePixels) throw new WhiteboardError(413, 'IMAGE_LIMIT', '当前白板图片总量超限。');
      return meta;
    });
  }

  snapshot() {
    const { json, ...head } = this.head();
    const { scene, images } = storedScene(json);
    return { ...head, scene, images: this.images(images) };
  }

  private lookup(id: string) {
    const row = this.db.prepare(`SELECT command_id AS commandId,revision,updated_at AS updatedAt,point_id AS pointId,fingerprint
      FROM whiteboard_receipt WHERE command_id=?`).get(id);
    if (!row) return;
    const { fingerprint, ...receipt } = row;
    return { fingerprint, receipt: decode(WhiteboardReceiptSchema, receipt) };
  }

  receipt(id: string) { return this.lookup(id)?.receipt; }

  points(before: number, limit: number, now: string) {
    const rows = this.db.prepare(`SELECT id, source_revision AS sourceRevision,reason,created_at AS createdAt,expires_at AS expiresAt,
      frame_count AS frames,element_count AS elements,bytes FROM whiteboard_point
      WHERE expires_at>? AND source_revision<? ORDER BY source_revision DESC LIMIT ?`).all(now, before, limit + 1);
    const items = rows.slice(0, limit).map(row => decode(WhiteboardPointSchema, row));
    return { items, nextBefore: rows.length > limit ? items.at(-1)!.sourceRevision : null };
  }

  private restore(id: string, now: string) {
    const row = this.db.prepare('SELECT scene_json,expires_at FROM whiteboard_point WHERE id=?').get(id);
    if (!row) throw new WhiteboardError(404, 'POINT_NOT_FOUND', '找不到恢复点。');
    if (typeof row.expires_at !== 'string' || typeof row.scene_json !== 'string') throw new Error('恢复点损坏。');
    if (row.expires_at <= now) throw new WhiteboardError(410, 'POINT_EXPIRED', '恢复点已过期。');
    return storedScene(row.scene_json);
  }

  apply(write: WhiteboardWrite, fingerprint: string, now: string): WhiteboardReceipt {
    const prepared = 'scene' in write ? inspectScene(write.scene) : undefined;
    return runInTransaction(this.db, () => {
      this.checkScope(write.scope);
      const prior = this.lookup(write.commandId);
      if (prior) {
        if (prior.fingerprint !== fingerprint) throw new WhiteboardError(409, 'COMMAND_REUSED', '命令参数不同。');
        return prior.receipt;
      }
      const head = this.head();
      if (head.revision !== write.expectedRevision) throw new WhiteboardError(409, 'REVISION_CONFLICT', '白板已有更新。', head.revision);
      const old = storedScene(head.json);
      const next = prepared ?? (write.kind === 'restore' ? this.restore(write.pointId, now) : inspectScene(empty));
      this.images(next.images);
      const reason = write.kind === 'save' ? (old.scene.elements.length && !next.scene.elements.length ? 'clear' : null) : write.kind;
      const pointId = reason ? randomBytes(16).toString('hex') : null;
      if (pointId) {
        const used = this.db.prepare('SELECT coalesce(sum(bytes),0) AS total FROM whiteboard_point').get();
        if (Number(used?.total) + old.bytes > limits.recoveryBytes) throw new WhiteboardError(413, 'RECOVERY_LIMIT', '恢复点空间不足，请等待旧点到期。');
        const expires = new Date(Date.parse(now) + limits.recoveryDays * day).toISOString();
        this.db.prepare(`INSERT INTO whiteboard_point VALUES (?,?,?,?,?,?,?,?,?)`)
          .run(pointId, head.revision, reason, old.json, old.scene.elements.length, old.frames, old.bytes, now, expires);
        const link = this.db.prepare('INSERT INTO whiteboard_point_image VALUES (?,?)');
        for (const id of old.images) link.run(pointId, id);
      }
      const revision = head.revision + 1;
      const updated = this.db.prepare('UPDATE whiteboard_head SET scene_json=?,updated_at=?,revision=? WHERE revision=?')
        .run(next.json, now, revision, head.revision);
      if (updated.changes !== 1 || !Number.isSafeInteger(revision)) throw new Error('白板版本更新异常。');
      this.db.exec('DELETE FROM whiteboard_head_image');
      const link = this.db.prepare('INSERT INTO whiteboard_head_image VALUES (?)');
      for (const id of next.images) link.run(id);
      this.db.exec('UPDATE whiteboard_image SET orphan_since=NULL WHERE id IN (SELECT image_id FROM whiteboard_head_image) AND orphan_since IS NOT NULL');
      this.markOrphans(now);
      this.db.prepare('INSERT INTO whiteboard_receipt VALUES (?,?,?,?,?)').run(write.commandId, fingerprint, revision, now, pointId);
      return { commandId: write.commandId, revision, updatedAt: now, pointId };
    });
  }

  putImage(scope: string, meta: WhiteboardImageMeta, data: Buffer, now: string) {
    return runInTransaction(this.db, () => {
      this.checkScope(scope);
      const found = this.metadata(meta.id);
      if (found) return found;
      const used = this.db.prepare('SELECT count(*) AS n,coalesce(sum(bytes),0) AS total FROM whiteboard_image').get();
      if (Number(used?.n) >= limits.libraryImages || Number(used?.total) + meta.bytes > limits.libraryBytes) {
        throw new WhiteboardError(413, 'LIBRARY_LIMIT', '白板图片库已满。');
      }
      this.db.prepare('INSERT INTO whiteboard_image VALUES (?,?,?,?,?,?,?,?)')
        .run(meta.id, meta.mime, meta.bytes, meta.width, meta.height, data, now, now);
      return meta;
    });
  }

  image(id: string) {
    const meta = this.metadata(id);
    if (!meta) return;
    const data = this.db.prepare('SELECT data FROM whiteboard_image WHERE id=?').get(id)?.data;
    if (!(data instanceof Uint8Array) || data.length !== meta.bytes) throw new Error('图片数据损坏。');
    return { meta, data };
  }

  private markOrphans(now: string) {
    this.db.prepare(`UPDATE whiteboard_image SET orphan_since=? WHERE orphan_since IS NULL AND ${unreferenced}`).run(now);
  }

  prune(now: string, batch: number) {
    return runInTransaction(this.db, () => {
      const points = this.db.prepare(`DELETE FROM whiteboard_point WHERE id IN
        (SELECT id FROM whiteboard_point WHERE expires_at<=? LIMIT ?)`).run(now, batch);
      this.markOrphans(now);
      const cutoff = new Date(Date.parse(now) - limits.orphanDays * day).toISOString();
      const images = this.db.prepare(`DELETE FROM whiteboard_image WHERE id IN
        (SELECT id FROM whiteboard_image WHERE orphan_since<=? AND ${unreferenced} LIMIT ?)`).run(cutoff, batch);
      return points.changes === batch || images.changes === batch;
    });
  }
}
