import type { DatabaseSync } from 'node:sqlite';
import { Type } from 'typebox';
import { FocusTimeSchema, InboxItemSchema } from '@multivac/contracts';
import { conflict, elapsed, parseCycle, type FocusUpdate, type FocusPlan, type FocusRepository, type FocusSnapshot } from '../modules/focus-cycle.js';
import { checkSchema } from '../modules/validation.js';
import { runInTransaction } from './sqlite-transaction.js';

export const FOCUS_CYCLE_MIGRATION = `
  CREATE TABLE IF NOT EXISTS focus_cycle (
    singleton INTEGER PRIMARY KEY CHECK(singleton=1), revision INTEGER NOT NULL,
    record_json TEXT NOT NULL, captured_json TEXT NOT NULL
  ) STRICT;
`;
export const FOCUS_TIME_MIGRATION = `
  CREATE TABLE IF NOT EXISTS focus_time_meta (
    singleton INTEGER PRIMARY KEY CHECK(singleton=1), started_at INTEGER NOT NULL CHECK(started_at>=0)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS focus_time_segment (
    closed_revision INTEGER PRIMARY KEY CHECK(closed_revision>0),
    phase TEXT NOT NULL CHECK(phase IN ('focus','harvest','rest')),
    started_at INTEGER NOT NULL CHECK(started_at>=0), ended_at INTEGER NOT NULL CHECK(ended_at>started_at)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS focus_time_segment_end ON focus_time_segment(ended_at);
`;

function trackingStart(value: unknown): number {
  if (!checkSchema(FocusTimeSchema, value)) throw new Error('专注循环记录起点无效。');
  return value;
}

const Captured = Type.Array(InboxItemSchema.properties.id);

export class SqliteFocusCycleRepository implements FocusRepository {
  constructor(private readonly database: DatabaseSync) {}

  private read(): FocusSnapshot | null {
    const row = this.database.prepare('SELECT * FROM focus_cycle WHERE singleton=1').get();
    if (!row) return null;
    const record: unknown = JSON.parse(String(row.record_json));
    const ids: unknown = JSON.parse(String(row.captured_json));
    if (!record || typeof record !== 'object' || 'revision' in record || !checkSchema(Captured, ids)) {
      throw new Error('专注循环记录损坏。');
    }
    return { cycle: parseCycle({ ...record, revision: row.revision }), captured: new Set(ids) };
  }

  private trackingStartedAt(): number {
    return trackingStart(this.database.prepare('SELECT started_at FROM focus_time_meta WHERE singleton=1').get()?.started_at);
  }

  current(): FocusSnapshot {
    this.trackingStartedAt();
    const snapshot = this.read();
    if (!snapshot) throw new Error('专注循环尚未初始化。');
    return snapshot;
  }

  update(plan: (current: FocusSnapshot | null) => FocusUpdate, capture: (previous: ReadonlySet<string>) => ReadonlySet<string>): FocusPlan | null {
    return runInTransaction(this.database, () => {
      const current = this.read();
      const update = plan(current);
      if (update.kind === 'initialize') {
        this.database.prepare('INSERT INTO focus_time_meta VALUES (1, ?) ON CONFLICT(singleton) DO NOTHING')
          .run(trackingStart(update.at));
      }
      const start = this.trackingStartedAt();
      const next = update.kind === 'initialize' ? update.initial : update.plan;
      if (!next) return null;
      const { revision, ...record } = parseCycle(next.cycle);
      const previous = current?.captured ?? new Set<string>();
      const ids = [...(next.capture ? capture(previous) : previous)];
      if (!checkSchema(Captured, ids)) throw new Error('拉取身份无效。');
      const values = [revision, JSON.stringify(record), JSON.stringify(ids)];
      if (!current) {
        this.database.prepare('INSERT INTO focus_cycle VALUES (1, ?, ?, ?)').run(...values);
      } else {
        const result = this.database.prepare(`UPDATE focus_cycle SET revision=?, record_json=?, captured_json=?
          WHERE singleton=1 AND revision=?`).run(...values, current.cycle.revision);
        if (!result.changes) conflict();
        const segment = next.closeAt === null ? null : elapsed(current.cycle, start, next.closeAt);
        if (segment) {
          this.database.prepare('INSERT INTO focus_time_segment VALUES (?, ?, ?, ?)')
            .run(revision, segment.phase, segment.startedAt, segment.endedAt);
        }
      }
      return next;
    });
  }
}
