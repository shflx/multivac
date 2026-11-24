import { randomUUID } from 'node:crypto';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { analysisEvidenceLabel, NOTE_BODY_LIMIT, parseAnalysisEvidence, type CreateNote, type Note, type NoteVersionList } from '@multivac/contracts';
import { runInTransaction } from '../../storage/sqlite-transaction.js';
import { AnalysisError, analysisName, type AnalysisStore } from './analysis-store.js';

function noteContent(body: unknown): string {
  if (typeof body !== 'string' || body.length > NOTE_BODY_LIMIT) throw new AnalysisError(`笔记正文最多 ${NOTE_BODY_LIMIT} 字。`);
  return body;
}

export function plainAnalysisEvidence(body: string): string {
  const changes: { start: number; end: number; text: string }[] = [];
  const visit = (node: ReturnType<typeof fromMarkdown>['children'][number] | ReturnType<typeof fromMarkdown>) => {
    if ('url' in node && node.type === 'link') {
      const evidence = parseAnalysisEvidence(node.url);
      const start = node.position?.start.offset, end = node.position?.end.offset;
      if (evidence && start !== undefined && end !== undefined) changes.push({ start, end, text: analysisEvidenceLabel(evidence, true).replace(/[\\`*_{}\[\]<>|~]/gu, '\\$&').replace(/[\r\n]+/gu, ' ') });
    }
    if ('children' in node) for (const child of node.children) visit(child as Parameters<typeof visit>[0]);
  };
  visit(fromMarkdown(body));
  for (const { start, end, text } of changes.reverse()) body = body.slice(0, start) + text + body.slice(end);
  return body;
}

export class AnalysisNotes {
  constructor(private readonly store: AnalysisStore, private readonly createLibraryNote: (input: CreateNote) => Note) {
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS note_version (
        note_id TEXT NOT NULL REFERENCES note(id) ON DELETE CASCADE, revision INTEGER NOT NULL,
        data TEXT NOT NULL, PRIMARY KEY(note_id, revision)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS note_save (
        note_id TEXT NOT NULL REFERENCES note(id) ON DELETE CASCADE, command_id TEXT NOT NULL,
        request TEXT NOT NULL, revision INTEGER NOT NULL, PRIMARY KEY(note_id, command_id)
      ) STRICT;
    `);
  }

  get(bookId: string, id: string, revision?: number): Note {
    const current = this.store.db.prepare('SELECT revision FROM note WHERE notebook_id=? AND id=?').get(bookId, id);
    if (!current) throw new AnalysisError('笔记不存在。', 404);
    const row = this.store.db.prepare('SELECT data FROM note_version WHERE note_id=? AND revision=?').get(id, revision ?? Number(current.revision));
    if (!row) throw new AnalysisError('笔记版本不存在。', 404);
    return JSON.parse(String(row.data)) as Note;
  }

  versions(bookId: string, id: string, before?: number): NoteVersionList {
    const current = this.get(bookId, id);
    const rows = this.store.db.prepare('SELECT data FROM note_version WHERE note_id=? AND revision<? ORDER BY revision DESC LIMIT 51').all(id, before ?? current.revision + 1);
    const versions = rows.slice(0, 50).map(row => {
      const { body: _body, ...summary } = JSON.parse(String(row.data)) as Note;
      return summary;
    });
    return { versions, latestRevision: current.revision, nextBefore: rows.length > 50 ? versions.at(-1)!.revision : null };
  }

  private snapshot(note: Note) {
    this.store.db.prepare('INSERT INTO note_version VALUES(?,?,?)').run(note.id, note.revision, JSON.stringify(note));
  }

  create(bookId: string, input: Record<string, unknown>): Note {
    this.store.require(bookId);
    const now = new Date().toISOString();
    const note: Note = { id: randomUUID(), title: analysisName(input.title ?? '未命名笔记'), body: noteContent(input.body ?? ''), revision: 1, createdAt: now, updatedAt: now };
    runInTransaction(this.store.db, () => {
      this.store.db.prepare('INSERT INTO note SELECT ?, ?, COALESCE(MAX(position), -1)+1, ?, ?, ? FROM note WHERE notebook_id=?')
        .run(note.id, bookId, note.title, note.revision, note.body, bookId);
      this.snapshot(note);
      this.store.touch(bookId);
    });
    return note;
  }

  update(bookId: string, id: string, input: Record<string, unknown>): Note {
    const { commandId, expectedRevision } = input;
    if (typeof commandId !== 'string' || !/^[\w.:-]{1,128}$/u.test(commandId)) throw new AnalysisError('保存命令无效。');
    const title = typeof input.title === 'string' && input.title.length <= 200 ? input.title : analysisName(input.title);
    const body = noteContent(input.body);
    const request = JSON.stringify({ title, body, expectedRevision });
    return runInTransaction(this.store.db, () => {
      const current = this.get(bookId, id);
      const previous = this.store.db.prepare('SELECT request,revision FROM note_save WHERE note_id=? AND command_id=?').get(id, commandId);
      if (previous) {
        if (previous.request !== request) throw new AnalysisError('保存命令已用于其他内容。', 409);
        return this.get(bookId, id, Number(previous.revision));
      }
      if (expectedRevision !== current.revision) throw new AnalysisError('笔记已有新版本，请核对最新内容。', 409);
      const note = { ...current, title, body, revision: current.revision + 1, updatedAt: new Date().toISOString() };
      this.store.db.prepare('UPDATE note SET title=?,content=?,revision=? WHERE id=?').run(title, body, note.revision, id);
      this.snapshot(note);
      this.store.db.prepare('INSERT INTO note_save VALUES(?,?,?,?)').run(id, commandId, request, note.revision);
      this.store.touch(bookId);
      return note;
    });
  }

  sort(bookId: string, ids: unknown) {
    const current = this.store.get(bookId).notes;
    if (!Array.isArray(ids) || ids.length !== current.length || new Set(ids).size !== ids.length || ids.some(id => !current.some(note => note.id === id))) throw new AnalysisError('笔记列表已变化，请重新读取后排序。', 409);
    runInTransaction(this.store.db, () => {
      const update = this.store.db.prepare('UPDATE note SET position=? WHERE notebook_id=? AND id=?');
      ids.forEach((id, index) => update.run(index, bookId, id));
      this.store.touch(bookId);
    });
    return this.store.get(bookId);
  }

  remove(bookId: string, id: string, expectedRevision: unknown) {
    const current = this.get(bookId, id);
    if (current.revision !== expectedRevision) throw new AnalysisError('笔记已有新版本，请核对后再删除。', 409);
    this.store.db.prepare('DELETE FROM note WHERE id=?').run(id);
    this.store.touch(bookId);
    return { id, deleted: true as const };
  }

  export(bookId: string, id: string, input: Record<string, unknown>): Note {
    const { commandId, exportId, revision } = input;
    if (typeof commandId !== 'string' || !/^[a-f0-9-]{36}$/u.test(commandId) || typeof exportId !== 'string' || !/^[a-f0-9-]{36}$/u.test(exportId) || !Number.isSafeInteger(revision)) throw new AnalysisError('导出参数无效。');
    const note = this.get(bookId, id, Number(revision));
    return this.createLibraryNote({ commandId, id: exportId, title: note.title, body: noteContent(plainAnalysisEvidence(note.body)) });
  }
}
