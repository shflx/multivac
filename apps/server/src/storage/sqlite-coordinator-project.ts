import type { DatabaseSync } from 'node:sqlite';
import { SetCoordinatorProjectSchema, type SetCoordinatorProject } from '@multivac/contracts';
import { Type } from 'typebox';
import { checkSchema as Check } from '../modules/validation.js';

const RecordSchema = Type.Pick(SetCoordinatorProjectSchema, ['projectId', 'revision']);
type AssociationRecord = Type.Static<typeof RecordSchema>;

function decode(row: unknown): AssociationRecord | undefined {
  if (row === undefined) return undefined;
  if (!Check(RecordSchema, row)) throw new Error('关联项目记录无效。');
  return { ...row };
}

export const COORDINATOR_PROJECT_MIGRATION = `
  CREATE TABLE IF NOT EXISTS coordinator_project_command (
    revision INTEGER PRIMARY KEY,
    command_id TEXT NOT NULL UNIQUE,
    project_id TEXT
  ) STRICT;
`;

/** 最新命令行即当前关联；不引用项目外键，以保留并呈现已失效的关联。 */
export class SqliteCoordinatorProject {
  constructor(private readonly database: DatabaseSync) {}

  current(): AssociationRecord {
    const row = this.database.prepare('SELECT project_id AS projectId, revision FROM coordinator_project_command ORDER BY revision DESC LIMIT 1').get();
    return decode(row) ?? { projectId: null, revision: 0 };
  }

  command(commandId: string): AssociationRecord | undefined {
    return decode(this.database.prepare('SELECT project_id AS projectId, revision - 1 AS revision FROM coordinator_project_command WHERE command_id = ?').get(commandId));
  }

  resetForTest(): void {
    this.database.exec('DELETE FROM coordinator_project_command');
  }

  append(command: SetCoordinatorProject): void {
    this.database.prepare('INSERT INTO coordinator_project_command (revision, command_id, project_id) VALUES (?, ?, ?)').run(command.revision + 1, command.commandId, command.projectId);
  }
}
