import type { DailyWorkSource } from '../modules/daily/work.js';
import type { DatabaseSync } from 'node:sqlite';
import { HumanRequestSchema, TaskStatusSchema, TerminalStatusSchema, normalizeSessionProgressHint, terminalIsActive, type DailyRef } from '@multivac/contracts';
import { Type } from 'typebox';
import { checkSchema } from '../modules/validation.js';
import { SESSION_SELECT } from './sqlite-session-registry-repository.js';

const Requests = Type.Array(Type.Pick(HumanRequestSchema, ['kind', 'createdAt']));

export const userMessage = (sessionColumn: string) => `EXISTS(SELECT 1 FROM assistant_command_receipt c
  JOIN assistant_prompt_anchor a ON a.command_id=c.command_id WHERE c.assistant_id=${sessionColumn}
  AND c.kind='send' AND c.dispatch_mode='prompt' AND a.user_runtime_entry_id IS NOT NULL)`;

// 数组用于读取历史关联；单个 ID 用于命令写锁内按同一谓词复核候选。
type Selection = string[] | string | undefined;
function scope(type: DailyRef['type'], column: string, ids?: Selection) {
  return Array.isArray(ids) ? `${column} IN (SELECT value FROM json_each(?))` : `
    ${ids ? `${column}=? AND` : ''}
    NOT EXISTS(SELECT 1 FROM app_daily_link WHERE type='${type}' AND object_id=${column}) AND
    NOT EXISTS(SELECT 1 FROM app_daily_ignore WHERE type='${type}' AND object_id=${column})`;
}
const args = (ids?: Selection) => Array.isArray(ids) ? [JSON.stringify(ids)] : ids ? [ids] : [];
const presetLabels: Record<string, string> = { claude: 'Claude Code', codex: 'Codex', antigravity: 'Antigravity' };
const text = (value: unknown) => typeof value === 'string' ? value : null;

export class SqliteDailyWork implements DailyWorkSource {
  constructor(private readonly db: DatabaseSync, readonly now: () => Date) {}

  sourceProjectId(ref: DailyRef): string | null {
    const existing = (source: string, id: string) =>
      text(this.db.prepare(`SELECT project_id FROM project WHERE project_id=(${source})`).get(id)?.project_id);
    switch (ref.type) {
      case 'session':
        return existing(`SELECT w.project_id FROM assistant_session_registry s
          JOIN workspace w ON w.workspace_id=s.workspace_id WHERE s.session_id=?`, ref.sessionId);
      case 'task':
        return existing('SELECT project_id FROM task WHERE task_id=?', ref.taskId);
      case 'terminal':
        return existing(`SELECT json_extract(record_json,'$.projectId') FROM workspace_terminal WHERE terminal_id=?`, ref.terminalId);
    }
  }

  links(ids: string[]) {
    return this.db.prepare(`SELECT item_id,type,object_id,linked_at FROM app_daily_link
      WHERE item_id IN (SELECT value FROM json_each(?)) ORDER BY linked_at,type,object_id`).all(JSON.stringify(ids)).map(row => {
      const id = String(row.object_id);
      const ref: DailyRef = row.type === 'session' ? { type: 'session', sessionId: id }
        : row.type === 'terminal' ? { type: 'terminal', terminalId: id } : { type: 'task', taskId: id };
      return { itemId: String(row.item_id), id, ref, at: String(row.linked_at) };
    });
  }

  targets() {
    return this.db.prepare(`SELECT id,json_extract(data,'$.title') AS title,json_extract(data,'$.revision') AS revision,
      json_extract(data,'$.createdAt') AS created
      FROM app_daily_item WHERE completed_at IS NULL ORDER BY position,id`).all()
      .map(row => ({ id: String(row.id), title: String(row.title), revision: Number(row.revision), createdAt: String(row.created) }));
  }

  sessions(ids?: Selection) {
    const rows = this.db.prepare(`SELECT s.session_id,s.title,s.archived_at,s.last_activity_at,s.progress_hint,
      s.prompt_cursor,s.ended_cursor,e.occurred_at,
      EXISTS(SELECT 1 FROM assistant_command_receipt c WHERE c.assistant_id=s.session_id AND c.kind='send') AS attempted
      FROM (${SESSION_SELECT} WHERE r.kind='work' AND ${scope('session', 'r.session_id', ids)}
        ${Array.isArray(ids) ? '' : `AND r.archived_at IS NULL AND ${userMessage('r.session_id')} AND d.session_id IS NULL AND nd.session_id IS NULL
          AND NOT EXISTS(SELECT 1 FROM subagent_run WHERE session_id=r.session_id)
          AND NOT EXISTS(SELECT 1 FROM schedule_occurrence WHERE json_extract(record_json,'$.sessionId')=+r.session_id)
          AND NOT EXISTS(SELECT 1 FROM task_run WHERE session_id=r.session_id)`}) s
      LEFT JOIN assistant_event_projection e ON e.cursor=s.ended_cursor`).all(...args(ids));
    return rows.map(row => ({
      sessionId: String(row.session_id), title: String(row.title), archived: !!row.archived_at,
      activityAt: String(row.last_activity_at), progress: normalizeSessionProgressHint(text(row.progress_hint) ?? '') || null,
      attempted: !!row.attempted, endedAt: text(row.occurred_at),
      navigationRun: row.prompt_cursor ? { processing: row.ended_cursor === null, cursor: Number(row.ended_cursor ?? row.prompt_cursor) } : null,
    }));
  }

  tasks(ids?: Selection) {
    return this.db.prepare(`SELECT t.task_id,t.status,t.created_at,json_extract(t.record_json,'$.title') AS title,
      json_extract(t.record_json,'$.updatedAt') AS updated, e.summary,e.occurred_at,
      json_extract(r.record_json,'$.status') AS run,r.stop_confirmed,
      json_extract(t.record_json,'$.currentRunId') AS current_run,
      CASE WHEN t.status IN ('review','waiting','failed','recovery') THEN
        (SELECT occurred_at FROM task_event a WHERE a.task_id=t.task_id
          AND a.kind IN ('artifact-ready','artifact-error','execution-ended','settled','finalization-failed','recovery')
          ORDER BY event_id DESC LIMIT 1) END AS attention_at,
      EXISTS(SELECT 1 FROM task_run u WHERE u.task_id=t.task_id AND u.stop_confirmed=0) AS unsettled,
      (SELECT json_group_array(json_object('kind',json_extract(h.record_json,'$.kind'),'createdAt',json_extract(h.record_json,'$.createdAt')))
        FROM task_human_request h WHERE h.task_id=t.task_id AND h.status='pending') AS pending
      FROM task t LEFT JOIN task_event e ON e.event_id=(SELECT max(event_id) FROM task_event WHERE task_id=t.task_id)
      LEFT JOIN task_run r ON r.task_id=t.task_id AND r.run_id=json_extract(t.record_json,'$.currentRunId')
      WHERE json_extract(t.record_json,'$.deletedAt') IS NULL AND ${scope('task', 't.task_id', ids)}
      ${Array.isArray(ids) ? '' : 'AND t.parent_id IS NULL'}`).all(...args(ids)).map(row => {
      const requests: unknown = JSON.parse(String(row.pending));
      if (!checkSchema(TaskStatusSchema, row.status) || !checkSchema(Requests, requests)) throw new Error('任务状态无效。');
      const taskId = String(row.task_id);
      // 模型准入时 Run 已是 running，任务仍在排队；未确认停止也不能视作空闲。
      const processing = row.status === 'running' && row.run === 'running' && row.stop_confirmed === 0;
      const missingRun = (row.current_run !== null || row.status === 'running') && !row.run;
      return { taskId, title: String(row.title), status: row.status, attentionAt: text(row.attention_at), progress: text(row.summary), eventAt: text(row.occurred_at),
        activityAt: [String(row.created_at), text(row.updated) ?? '', text(row.occurred_at) ?? ''].sort()[2]!,
        running: processing ? true : row.unsettled || missingRun ? null : false,
        requests: requests.map(request => ({ ...request, taskId, status: 'pending' as const })) };
    });
  }

  terminals(ids?: Selection) {
    return this.db.prepare(`SELECT t.terminal_id,json_extract(record_json,'$.instanceId') AS instance,
      json_extract(record_json,'$.title') AS title,
      json_extract(record_json,'$.preset.kind') AS preset,json_extract(record_json,'$.status') AS status,
      json_extract(record_json,'$.lastActivityAt') AS activity,json_extract(record_json,'$.unread') AS unread,
      json_extract(record_json,'$.notificationCount') AS notifications FROM workspace_terminal t
      WHERE json_extract(record_json,'$.closedAt') IS NULL AND preset IN ('claude','codex','antigravity')
        AND ${scope('terminal', 't.terminal_id', ids)}`).all(...args(ids)).map(row => {
      if (!checkSchema(TerminalStatusSchema, row.status)) throw new Error('终端状态无效。');
      return { terminalId: String(row.terminal_id), instance: String(row.instance), status: row.status,
        // 未命名的终端以预设代号为标题，换成易读的产品名。
        title: !row.title || row.title === row.preset ? presetLabels[String(row.preset)]! : String(row.title),
        activityAt: String(row.activity), unread: !!row.unread || Number(row.notifications) > 0 };
    // 已结束的终端没有待处理的工作，不进未归入；已有的关联仍要读到，才能回看。
    }).filter(row => Array.isArray(ids) || terminalIsActive(row.status));
  }
}
