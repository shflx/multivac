import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { optimizeSqliteDatabase } from '../../storage/sqlite-statement-cache.js';
import type { AnalysisNotebook, AnalysisNoteSummary, AnalysisSource, AnalysisSummary } from '@multivac/contracts';
import { runInTransaction } from '../../storage/sqlite-transaction.js';

export class AnalysisError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

export function analysisName(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 200) {
    throw new AnalysisError('请输入 1–200 字的名称。');
  }
  return value.trim();
}

export interface StoredSource extends AnalysisSource {
  file?: string;
  pages?: string[];
  projectId?: string;
  resourceId?: string;
  mediaType?: string;
  snapshotAt?: string;
  url?: string;
}

const summarySql = `SELECT id, name, created_at AS createdAt, updated_at AS updatedAt,
  (SELECT count(*) FROM source WHERE notebook_id=notebook.id) AS sourceCount,
  (SELECT count(*) FROM project_link WHERE notebook_id=notebook.id) AS projectCount
  FROM notebook`;

type SummaryRow = ReturnType<DatabaseSync['prepare']>;
function summary(row: NonNullable<ReturnType<SummaryRow['get']>>): AnalysisSummary {
  return {
    id: String(row.id), name: String(row.name), createdAt: String(row.createdAt), updatedAt: String(row.updatedAt),
    sourceCount: Number(row.sourceCount), projectCount: Number(row.projectCount),
  };
}

export class AnalysisStore {
  readonly db: DatabaseSync;

  constructor(readonly root: string) {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(join(root, 'analysis.sqlite'));
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS notebook (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS source (
        id TEXT PRIMARY KEY, notebook_id TEXT NOT NULL REFERENCES notebook(id) ON DELETE CASCADE, data TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS project_link (
        notebook_id TEXT NOT NULL REFERENCES notebook(id) ON DELETE CASCADE,
        project_id TEXT NOT NULL, position INTEGER NOT NULL, PRIMARY KEY(notebook_id, project_id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS note (
        id TEXT PRIMARY KEY, notebook_id TEXT NOT NULL REFERENCES notebook(id) ON DELETE CASCADE,
        position INTEGER NOT NULL, title TEXT NOT NULL, revision INTEGER NOT NULL, content TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS conversation (
        id TEXT PRIMARY KEY, notebook_id TEXT NOT NULL UNIQUE REFERENCES notebook(id) ON DELETE CASCADE,
        data TEXT NOT NULL DEFAULT '[]'
      ) STRICT;
      CREATE INDEX IF NOT EXISTS source_notebook ON source(notebook_id);
      CREATE INDEX IF NOT EXISTS note_notebook ON note(notebook_id, position);
    `);
    optimizeSqliteDatabase(this.db, join(root, 'analysis.sqlite'));
  }

  list(): AnalysisSummary[] {
    return this.db.prepare(`${summarySql} ORDER BY updated_at DESC, id`).all().map(summary);
  }

  require(id: string): AnalysisSummary {
    const row = this.db.prepare(`${summarySql} WHERE id=?`).get(id);
    if (!row) throw new AnalysisError('分析本不存在。', 404);
    return summary(row);
  }

  get(id: string): AnalysisNotebook {
    const info = this.require(id);
    const sources = this.sources(id).map(({ id, name, kind, description, checked, pageCount, emptyPages }) =>
      ({ id, name, kind, description, checked, pageCount, ...(emptyPages ? { emptyPages } : {}) }));
    const notes: AnalysisNoteSummary[] = this.db.prepare('SELECT id,title,revision FROM note WHERE notebook_id=? ORDER BY position').all(id)
      .map(row => ({ id: String(row.id), title: String(row.title), revision: Number(row.revision) }));
    const conversation = this.db.prepare('SELECT id FROM conversation WHERE notebook_id=?').get(id)!;
    return { ...info, sources, projectIds: this.projects(id), notes, conversationId: String(conversation.id) };
  }

  sources(id: string): StoredSource[] {
    return this.db.prepare('SELECT data FROM source WHERE notebook_id=? ORDER BY rowid').all(id)
      .map(row => JSON.parse(String(row.data)) as StoredSource);
  }

  projects(id: string): string[] {
    return this.db.prepare('SELECT project_id FROM project_link WHERE notebook_id=? ORDER BY position').all(id)
      .map(row => String(row.project_id));
  }

  create(input: unknown): AnalysisNotebook {
    const name = analysisName(input);
    const id = randomUUID();
    const now = new Date().toISOString();
    runInTransaction(this.db, () => {
      this.db.prepare('INSERT INTO notebook VALUES(?,?,?,?)').run(id, name, now, now);
      this.db.prepare('INSERT INTO conversation(id,notebook_id) VALUES(?,?)').run(randomUUID(), id);
    });
    return this.get(id);
  }

  rename(id: string, input: unknown): AnalysisNotebook {
    this.require(id);
    this.db.prepare('UPDATE notebook SET name=?, updated_at=? WHERE id=?').run(analysisName(input), new Date().toISOString(), id);
    return this.get(id);
  }

  touch(id: string): void {
    this.db.prepare('UPDATE notebook SET updated_at=? WHERE id=?').run(new Date().toISOString(), id);
  }

  files(id: string): string { return join(this.root, 'files', this.require(id).id); }

  remove(id: string): void {
    rmSync(this.files(id), { recursive: true, force: true });
    this.db.prepare('DELETE FROM notebook WHERE id=?').run(id);
  }

  close(): void { this.db.close(); }
}
