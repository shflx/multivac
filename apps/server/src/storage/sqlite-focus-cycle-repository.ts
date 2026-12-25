import type { DatabaseSync } from 'node:sqlite';
import { Type } from 'typebox';
import { InboxItemSchema } from '@multivac/contracts';
import { conflict, parseCycle, type FocusPlan, type FocusRepository, type FocusSnapshot } from '../modules/focus-cycle.js';
import { checkSchema } from '../modules/validation.js';
import { runInTransaction } from './sqlite-transaction.js';

export const FOCUS_CYCLE_MIGRATION = `
  CREATE TABLE IF NOT EXISTS focus_cycle (
    singleton INTEGER PRIMARY KEY CHECK(singleton=1), revision INTEGER NOT NULL,
    record_json TEXT NOT NULL, captured_json TEXT NOT NULL
  ) STRICT;
`;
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

  current(): FocusSnapshot {
    const snapshot = this.read();
    if (!snapshot) throw new Error('专注循环尚未初始化。');
    return snapshot;
  }

  update(plan: (current: FocusSnapshot | null) => FocusPlan | null, capture: (previous: ReadonlySet<string>) => ReadonlySet<string>): FocusPlan | null {
    return runInTransaction(this.database, () => {
      const current = this.read();
      const next = plan(current);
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
      }
      return next;
    });
  }
}
