import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { SqliteAssistantStore } from '../src/storage/sqlite-assistant-store.js';
import { AnalysisStore } from '../src/modules/analysis/analysis-store.js';
import { SessionWorkingDirectories } from '../src/application/session-working-directories.js';
import { WorkspaceSessionService } from '../src/application/workspace-session-service.js';
import { resolveMultivacWorkPaths } from '../src/modules/sessions/work-paths.js';
import { TaskService } from '../src/application/task-service.js';
import { subagentRecord } from './fixtures/subagent-record.js';
import { DeviceSessionsSchema, GLOBAL_ASSISTANT_SESSION_ID } from '@multivac/contracts';
import { createDeviceSessionPolicy } from '../src/adapters/http/device-session-policy.js';
import { checkSchema } from '../src/modules/validation.js';

test('真实持久关系混排：只读分类和列表投影不依赖运行时、标题或当前任务状态', async t => {
  const root = mkdtempSync(join(tmpdir(), 'mv-device-policy-'));
  const file = join(root, 'store.sqlite'), store = new SqliteAssistantStore(file), db = new DatabaseSync(file);
  const analysis = new AnalysisStore(join(root, 'analysis'));
  t.after(() => { analysis.close(); db.close(); store.close(); rmSync(root, { recursive: true, force: true }); });
  const now = new Date().toISOString();
  const tasks = new TaskService({ facts: store.taskFacts, requireProject: () => {}, afterCommit: () => {} });
  const task = tasks.create({ commandId: 'create', title: '工作', goal: '核对' }).task;
  const child = subagentRecord('child', root);
  store.subagents.save(child);
  store.projects.create({ projectId: 'p', name: '项目', defaultConstraints: '', createdAt: now, directories: [{ kind: 'mounted', path: root }] });
  for (const sessionId of ['work', 'child', 'run', 'archived', 'unbound', 'pending', 'orphan', 'project', 'book', 'note', 'timer', child.run.sessionId]) {
    store.sessions.insertIfAbsent({ sessionId, title: '工作', workspaceId: sessionId === 'project' ? 'p' : 'default',
      kind: 'work', createdAt: now, ...(sessionId === 'child' ? { parentSessionId: 'work', origin: { parentTitle: '工作', parentExcerpt: '不公开' } } : {}),
      workingDirectory: { kind: sessionId === 'orphan' ? 'worktree' : sessionId === 'project' ? 'project-mounted' : 'session-temp', path: join(root, sessionId) } });
    if (sessionId !== 'unbound') store.bindings.insertIfAbsent({ assistantSessionId: sessionId, harness: 'pi',
      runtimeSessionId: sessionId, runtimeSessionRef: join(root, sessionId, 'pi'), updatedAt: now });
  }
  store.sessions.archive('archived', now);
  db.exec(`PRAGMA foreign_keys=OFF;
    INSERT INTO app_note_discussion VALUES('note','missing-note','{}');
    INSERT INTO reading_discussion VALUES('book','missing-book','{}');
    INSERT INTO schedule_occurrence VALUES('o','s','now','manual','done','{"sessionId":"timer"}');`);
  store.taskRuns.save({ runId: 'r', taskId: task.taskId, sessionId: 'run', commandId: 'start', status: 'stopping',
    projectId: null, stopIntent: 'cancel', stopConfirmed: false, ownerId: 'owner', directory: null, baseline: null,
    scope: '', goal: '核对', pendingToolIds: [], toolFailures: 0, runtimeSessionId: null, runtimeEntryId: null,
    reason: '等待停止', createdAt: now, updatedAt: now });
  const dataDir = mkdtempSync(join(root, 'data-'));
  const unexpected = () => { throw new Error('不应创建运行时或新会话'); };
  const service = new WorkspaceSessionService({
    repository: store.sessions, workspaces: store.workspaces, sceneRepository: store.workspaceScenes, pageStateRepository: store.pageStates,
    workingDirectories: new SessionWorkingDirectories(resolveMultivacWorkPaths(join(root, 'work'), dataDir), store.sessions, dataDir),
    runtimes: { get: () => undefined, acquire: unexpected, release: unexpected },
    reset: { storage: store.sessions, managed: () => false, prepare: unexpected, finalize: unexpected },
    readSessionHistory: async () => ({ runtimeSessionId: 'work', messages: [] }), readSessionModel: unexpected,
  });
  const policy = createDeviceSessionPolicy(store, id => id === 'pending' || service.isResetting(id), () => false);
  const reset = service.reset('work', { commandId: 'reset' });
  assert.equal(policy.session('work'), null);
  assert.equal(policy.canSendMessageFiles('work'), false);
  assert.ok(!policy.list().sessions.some(item => item.sessionId === 'work'));
  await assert.rejects(reset, /无需重置/);
  assert.deepEqual(policy.session(GLOBAL_ASSISTANT_SESSION_ID), { kind: 'global' });
  assert.deepEqual(policy.session('run'), { kind: 'run', taskId: task.taskId, runId: 'r' });
  assert.equal(policy.canSendMessageFiles('run'), false);
  for (const id of ['work', 'child', 'project', GLOBAL_ASSISTANT_SESSION_ID]) assert.equal(policy.canSendMessageFiles(id), true);
  for (const id of ['archived', 'unbound', 'pending', 'orphan', 'book', 'note', 'timer', analysis.create('分析').conversationId, child.run.sessionId]) assert.equal(policy.session(id), null, id);
  const result = policy.list();
  assert.ok(checkSchema(DeviceSessionsSchema, result));
  assert.deepEqual(result.sessions.map(s => [s.sessionId, s.projectTitle]), [['work', null], ['child', null], ['project', '项目']]);
  assert.ok(!JSON.stringify(result).includes(root));
  store.tasks.save({ ...task, deletedAt: now }, task.revision);
  db.prepare('UPDATE project SET deleted_at=? WHERE project_id=?').run(now, 'p');
  assert.equal(policy.session('run'), null);
  assert.equal(policy.session('project'), null);
  assert.deepEqual(policy.list().sessions.map(s => s.sessionId), ['work', 'child']);
  db.exec('DROP TABLE schedule_occurrence');
  assert.equal(policy.session('work'), null);
});
