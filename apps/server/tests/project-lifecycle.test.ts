import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { DEFAULT_AGENT_ID, type ProjectDeletionBlocker } from '@multivac/contracts';
import { createMultivacApplication } from '../src/bootstrap/application.js';
import { FakeCoordinatorAdapter } from '../src/runtime/executors/fake-coordinator-adapter.js';
import { makeOccurrence } from '../src/modules/schedules/occurrence.js';
import { SqliteAssistantStore } from '../src/storage/sqlite-assistant-store.js';
import { testApplicationEnvironment, testDataDir, testWorkRoot } from './fixtures/test-environment.js';
import { subagentRecord } from './fixtures/subagent-record.js';
import { configureScriptedModel, startScriptedModel } from './fixtures/scripted-model.js';

async function fixture(t: TestContext, adapter: FakeCoordinatorAdapter | 'pi' = new FakeCoordinatorAdapter()) {
  const root = mkdtempSync(join(tmpdir(), 'project-lifecycle-'));
  const path = join(testDataDir(root), 'multivac.sqlite');
  const env = testApplicationEnvironment(root);
  if (adapter === 'pi') {
    const model = await startScriptedModel();
    t.after(() => model.close());
    await configureScriptedModel(join(testDataDir(root), 'pi'), model.endpoint);
    writeFileSync(join(testDataDir(root), 'model-settings.json'), JSON.stringify({ revision: 0, commands: [], defaultProfileId: 'local',
      profiles: [{ profileId: 'local', displayName: '本机模型', provider: 'local-scripted', modelId: 'scripted', protocol: 'openai-completions', endpoint: model.endpoint }] }));
    model.script({ text: '历史回复' });
    env.MULTIVAC_MODE = 'development';
    env.MULTIVAC_FAKE_ASSISTANT = '0';
  }
  const start = async () => {
    const app = createMultivacApplication(env, adapter === 'pi' ? {} : { coordinatorAdapter: adapter });
    await app.ready;
    await new Promise<void>(resolve => app.server.listen(0, '127.0.0.1', resolve));
    const address = app.server.address();
    assert.ok(address && typeof address === 'object');
    const origin = `http://127.0.0.1:${address.port}`;
    const api = async (route: string, body?: unknown, method = body === undefined ? 'GET' : 'POST') => {
      const response = await fetch(`${origin}/api/${route}`, { method, headers: { origin, 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      return { status: response.status, body: await response.json() };
    };
    return { app, api, origin, async close() {
      await new Promise<void>(resolve => app.server.close(() => resolve()));
      await app.close();
    } };
  };
  let running = await start();
  const db = new DatabaseSync(path);
  t.after(async () => { db.close(); await running.close(); rmSync(root, { recursive: true, force: true }); });
  const { app, api } = running;
  const { project } = (await api('projects', { name: 'Atlas' })).body;
  const projectId = project.projectId;
  const route = `projects/${projectId}`;
  const preview = async () => {
    const response = await api(`${route}/delete-preview`);
    assert.equal(response.status, 200, JSON.stringify(response.body));
    return response.body;
  };
  const command = async () => ({ commandId: 'delete', name: project.name, fingerprint: (await preview()).fingerprint });
  const task = (commandId: string) => app.tasks.create({ commandId, title: commandId, projectId, goal: '保留记录' }).task;
  const schedule = () => app.schedules.create('work', { commandId: 'plan', name: '关联安排', action: {
    kind: 'agent', projectId, directory: null, instruction: '检查', agentId: DEFAULT_AGENT_ID,
    budget: { maxMillis: 30000, maxOutputBytes: 32000, maxToolCalls: 10 } },
    rule: { kind: 'daily', time: '09:00' }, timeZone: 'UTC', missedPolicy: 'skip' });
  return { ...running, project, projectId, route, preview, command, task, schedule, db, root, path,
    restart: async () => { await running.close(); running = await start(); return running; } };
}

function snapshot(paths: string[]) {
  return paths.map(path => [path, readdirSync(path, { recursive: true, withFileTypes: true }).map(entry =>
    [entry.parentPath, entry.name, entry.isFile() ? readFileSync(join(entry.parentPath, entry.name)) : null])]);
}

test('预览过期、名称不符、事务尾部失败均零修改；并发幂等，重启和恢复只恢复项目', async t => {
  const { api, app, root, project, projectId, route, db, command, task, schedule, preview, restart } = await fixture(t);
  const managed = project.directories[0].path;
  const mounted = join(root, 'mounted');
  const resources = join(testWorkRoot(root), 'project-resources', projectId);
  const temp = join(testWorkRoot(root), 'sessions', 'legacy');
  const paths = [managed, mounted, resources, temp];
  for (const path of paths) {
    mkdirSync(join(path, 'empty'), { recursive: true });
    writeFileSync(join(path, 'data'), `保留 ${path}`);
  }
  assert.equal((await api(route, { directories: [managed, mounted] }, 'PATCH')).status, 200);
  assert.equal((await api('sessions', { sessionId: 'work', workspaceId: projectId, title: '工作' })).status, 201);
  db.prepare("UPDATE assistant_session_registry SET working_directory_kind='session-temp', working_directory_path=? WHERE session_id='work'").run(temp);
  db.exec(`INSERT INTO tool_authorization_request(request_id,assistant_id,tool_name,tool_call_id,requested_path,target_path,working_directory_kind,working_directory_path,status,created_at,expires_at)
    VALUES ('auth','work','read','call','/file','/file','session-temp','/work','approved','now','later')`);
  db.prepare("INSERT INTO tool_authorization_grant VALUES ('grant','project',NULL,?,'read','/file','auth','now',NULL,0,NULL)").run(projectId);
  const plan = schedule();
  const stale = await command();
  const { taskId } = task('one');
  const state = () => ['project', 'assistant_session_registry', 'task', 'task_event', 'task_command', 'schedule', 'tool_authorization_grant',
    'workspace_scene', 'project_lifecycle_command', 'temp_directory_cleanup'].map(table => db.prepare(`SELECT * FROM ${table}`).all());
  const before = state(), files = snapshot(paths);
  const result = await api(`${route}/delete`, stale);
  assert.equal(result.status, 409);
  assert.deepEqual(result.body.preview, await preview());
  const input = await command();
  assert.equal((await api(`${route}/delete`, { ...input, name: 'atlas' })).status, 409);
  assert.deepEqual(state(), before);
  db.exec("CREATE TRIGGER fail BEFORE INSERT ON project_lifecycle_command BEGIN SELECT RAISE(ABORT,'fail'); END;");
  assert.equal((await api(`${route}/delete`, input)).status, 500);
  assert.deepEqual(state(), before);
  db.exec('DROP TRIGGER fail');
  const [a, b] = await Promise.all([api(`${route}/delete`, input), api(`${route}/delete`, input)]);
  assert.equal(a.status, 200, JSON.stringify(a.body));
  assert.deepEqual(b, a);
  const p = a.body.preview;
  assert.deepEqual([p.archiveSessions, p.cancelTasks, p.pauseSchedules, p.revokeGrants], [1, 1, 1, 1]);
  assert.deepEqual(p.retainedDirectories, [{ kind: 'managed', path: managed }, { kind: 'resources', path: resources }]);
  assert.equal((await api(`${route}/delete`, { ...input, commandId: 'again' })).status, 404);
  assert.equal((await api(`${route}/restore`, { commandId: 'delete' })).status, 409);
  assert.equal((await api('projects')).body.projects.length, 0);
  assert.equal((await api('workspaces')).body.workspaces.length, 1);
  assert.equal((await api('projects/deleted')).body.projects[0].name, 'Atlas');
  assert.equal((await api('sessions?workspace=all&archived=include')).body.sessions[0].workspaceId, projectId);
  assert.ok((await api('sessions?workspace=all&archived=include')).body.sessions[0].archivedAt);
  assert.equal((await api('sessions/work/session')).status, 200);
  assert.equal((await api('sessions/work/restore', {})).status, 404);
  assert.equal((await api('sessions/work/turns', { assistantSessionId: 'work', commandId: 'late', text: '迟到', contextRefs: [] })).status, 404);
  assert.equal(app.tasks.list({ projectId }).tasks[0]?.status, 'cancelled');
  assert.throws(() => task('new'));
  assert.throws(() => app.schedules.control('work', { commandId: 'trigger', scheduleId: plan.scheduleId, revision: 2, operation: 'trigger' }));
  assert.deepEqual(snapshot(paths), files);
  const next = await restart();
  assert.deepEqual(await next.api(`${route}/delete`, input), a);
  assert.equal((await next.api(route)).status, 404);
  assert.equal(db.prepare('SELECT * FROM temp_directory_cleanup').all().length, 0);
  assert.deepEqual(snapshot(paths), files);
  const replacement = (await next.api('projects', { name: 'atlas' })).body.project;
  assert.notEqual(replacement.directories[0].path.toLowerCase(), managed.toLowerCase());
  const restore = () => next.api(`${route}/restore`, { commandId: 'restore' });
  assert.equal((await restore()).status, 409);
  await next.api(`projects/${replacement.projectId}`, { name: 'Other' }, 'PATCH');
  renameSync(mounted, `${mounted}-gone`);
  const restored = await restore();
  assert.equal(restored.status, 200);
  assert.deepEqual(restored.body.unavailableDirectories, [{ kind: 'mounted', path: mounted }]);
  assert.deepEqual(await restore(), restored);
  assert.equal(next.app.tasks.get(taskId).status, 'cancelled');
  assert.equal(next.app.schedules.get(plan.scheduleId).state, 'paused');
  assert.ok(db.prepare('SELECT revoked_at FROM tool_authorization_grant').get()?.revoked_at);
  assert.ok((await next.api('sessions?workspace=all&archived=include')).body.sessions[0].archivedAt);
  assert.equal((await next.api('sessions/work/restore', {})).status, 200);
});

test('旧库重复升级：保留项目、工作区、名称与迁移前备份', t => {
  const root = mkdtempSync(join(tmpdir(), 'legacy-project-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, 'db');
  const initial = new SqliteAssistantStore(path);
  initial.projects.create({ projectId: 'old', name: '历史', createdAt: 'now', defaultConstraints: '', directories: [{ kind: 'managed', path: root }] });
  initial.close();
  const db = new DatabaseSync(path);
  db.exec(`DROP TABLE project_lifecycle_command; ALTER TABLE project DROP COLUMN deleted_at;
    ALTER TABLE assistant_session_registry DROP COLUMN project_archive_command;
    DROP TABLE focus_time_meta; DROP TABLE focus_time_segment;
    DELETE FROM schema_migrations WHERE version>=88`);
  db.close();
  for (let i = 0; i < 2; i++) {
    const upgraded = new SqliteAssistantStore(path);
    assert.equal(upgraded.workspaces.get('old')?.name, '历史');
    assert.deepEqual(upgraded.projects.deleted(), []);
    upgraded.close();
  }
  assert.equal(readdirSync(root).filter(item => item.endsWith('.bak')).length, 1);
});

test('阻塞清单覆盖归档前的工作会话、终端、后台进程、全局委派、触发、人工请求、所有在途任务与强制取消', async t => {
  const { api, route, projectId, project, path, task, schedule, command, db } = await fixture(t);
  const directory = project.directories[0].path;
  const input = await command();
  const plan = schedule();
  await api('sessions', { sessionId: 'work', workspaceId: projectId, title: '工作' });
  const store = new SqliteAssistantStore(path);
  const expected = new Map<string, string>();
  try {
    const now = new Date().toISOString();
    const child = subagentRecord('delegate', directory);
    child.run.targetProject = { projectId, name: project.name };
    store.subagents.save(child);
    expected.set('delegate', 'subagent');
    store.terminals.insert({ terminalId: 'terminal', instanceId: 'instance', projectId, directory, title: '终端',
      preset: { kind: 'blank' }, status: 'starting', createdAt: now, instanceStartedAt: now, lastActivityAt: now,
      unread: false, notificationCount: 0, closedAt: null, lastExit: null });
    store.terminals.replace({ ...store.terminals.get('terminal')!, status: 'stop-unconfirmed' }, 'instance');
    expected.set('terminal', 'terminal');
    db.prepare("INSERT INTO managed_process VALUES ('proc','proc-command',?)").run(JSON.stringify({ public: {
      processId: 'proc', taskId: null, runId: null, sessionId: 'work', revision: 1, name: '服务', command: 'server',
      state: 'recovery', requiredWhileRunning: false, startedAt: now, endedAt: null, port: null, exitCode: null, reason: '' } }));
    expected.set('proc', 'process');
    db.exec(`INSERT INTO tool_authorization_request(request_id,assistant_id,tool_name,tool_call_id,requested_path,target_path,working_directory_kind,working_directory_path,status,created_at,expires_at)
      VALUES ('permission','work','read','call','/file','/file','session-temp','/work','pending','now','later')`);
    expected.set('work', 'session');
    const occurrence = makeOccurrence(plan, 'occurrence', now, 'manual');
    store.schedules.saveOccurrence({ ...occurrence, status: 'reconcile' });
    expected.set('occurrence', 'occurrence');
    for (const status of ['queued', 'running', 'waiting', 'review', 'recovery', 'cancelled'] as const) {
      const item = task(status);
      store.tasks.save({ ...item, status }, 1);
      expected.set(item.taskId, 'task');
      if (status === 'cancelled') {
        store.taskRuns.save({ runId: 'lease', taskId: item.taskId, commandId: 'start', sessionId: 'other', projectId,
          status: 'stopping', stopIntent: 'cancel', stopConfirmed: false, ownerId: 'owner', directory: null, baseline: null,
          scope: '', goal: '核对', pendingToolIds: [], toolFailures: 0, runtimeSessionId: null, runtimeEntryId: null,
          reason: '等待停止', createdAt: now, updatedAt: now });
        store.tasks.save({ ...item, status, deletedAt: now, forceCancellation: { at: now, runId: 'lease', pendingToolIds: [], nativePendingIds: [], requiredProcessIds: [] } }, 1);
      }
    }
    const human = task('pending');
    store.humanRequests.save({ requestId: 'question', taskId: human.taskId, sessionId: null, runId: null, kind: 'clarification',
      revision: 1, status: 'pending', question: '请确认', artifactVersionId: null, authorizationRequestId: null,
      decision: null, answer: '', reason: '', createdAt: now, updatedAt: now });
    expected.set(human.taskId, 'task');
    const response = await api(`${route}/delete`, input);
    assert.equal(response.status, 409, JSON.stringify(response.body));
    const { preview } = response.body;
    assert.deepEqual(new Map(preview.blockers.map((b: ProjectDeletionBlocker) => [b.id, b.kind])), expected);
    assert.equal((await api(`${route}/delete`, { ...input, fingerprint: preview.fingerprint })).status, 409);
    assert.equal(store.sessions.get('work')?.archivedAt, null);
    assert.equal(store.schedules.get(plan.scheduleId)?.state, 'active');
    assert.equal(store.terminals.get('terminal')?.status, 'stop-unconfirmed');
  } finally {
    db.exec('DELETE FROM subagent_run; DELETE FROM managed_process; DELETE FROM task_run; DELETE FROM schedule_occurrence;');
    store.close();
  }
});

test('任务慢准入和 Codex 异步准备不能越过删除提交', async t => {
  const { api, app, projectId, route, task, command, path } = await fixture(t);
  const { TerminalService } = await import('../src/application/terminal-service.js');
  const { WorkbenchEvents } = await import('../src/application/workbench-events.js');
  const item = task('slow');
  const input = await command();
  const store = new SqliteAssistantStore(path);
  const gate = Promise.withResolvers<void>();
  const terminals = new TerminalService(store.terminals, id => store.projects.get(id)!, new WorkbenchEvents(),
    () => assert.fail('不应启动终端'), { endpoint: async () => 'local', createThread: async () => { await gate.promise; return 'thread'; }, close: async () => {} });
  const admit = app.agents.admit.bind(app.agents);
  t.mock.method(app.agents, 'admit', async (id: string) => { await gate.promise; return admit(id); });
  const launch = app.taskExecution.control(item.taskId, { action: 'start', commandId: 'start', revision: item.revision });
  const terminal = terminals.open({ projectId, preset: { kind: 'codex', argv: [] }, size: { cols: 80, rows: 24 } });
  try {
    const deleted = await api(`${route}/delete`, input);
    gate.resolve();
    const results = await Promise.allSettled([launch, terminal]);
    assert.equal(deleted.status, 200);
    assert.deepEqual(results.map(r => r.status), ['rejected', 'rejected']);
    assert.equal(store.taskRuns.list(item.taskId).length, 0);
    assert.deepEqual(store.terminals.list(projectId), []);
  } finally { gate.resolve(); await terminals.close(); store.close(); }
});

test('发送和排队在预览后开始，确认时拒绝且不停止回复', async t => {
  const gate = Promise.withResolvers<void>();
  const adapter = new FakeCoordinatorAdapter({ promptCompletionBarrier: gate.promise });
  const { api, projectId, route, command, db } = await fixture(t, adapter);
  await api('sessions', { sessionId: 'busy', workspaceId: projectId, title: '运行中' });
  const input = await command();
  const send = (id: string) => api('sessions/busy/turns', { commandId: id, assistantSessionId: 'busy', text: id, contextRefs: [] });
  const first = send('first');
  const second = send('second');
  try {
    for (let i = 0; i < 100 && !db.prepare("SELECT 1 FROM assistant_command_receipt WHERE assistant_id='busy'").get(); i++) {
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    const result = await api(`${route}/delete`, input);
    assert.equal(result.status, 409, JSON.stringify(result.body));
    assert.equal(result.body.preview.blockers[0].id, 'busy');
    assert.equal(db.prepare("SELECT archived_at FROM assistant_session_registry WHERE session_id='busy'").get()?.archived_at, null);
  } finally { gate.resolve(); await Promise.all([first, second]); }
});

test('取消停止已核实的任务，终态不变，历史名称、事件和依赖关系可查', async t => {
  const { task, route, projectId, api, app, command, path } = await fixture(t);
  const store = new SqliteAssistantStore(path);
  try {
    const items = (['idle', 'paused', 'failed', 'done', 'cancelled'] as const).map(status => {
      const item = task(status);
      store.tasks.save({ ...item, status }, item.revision);
      return { ...item, status };
    });
    const input = await command();
    const first = items[0]!;
    app.tasks.update(first.taskId, { commandId: 'edit', revision: 1, patch: { title: '调整后的任务' } });
    const stale = await api(`${route}/delete`, input);
    assert.equal(stale.status, 409);
    assert.equal(stale.body.preview.cancelTasks, 3);
    const response = await api(`${route}/delete`, await command());
    assert.equal(response.status, 200);
    assert.equal(store.projects.names([projectId]).get(projectId), 'Atlas');
    assert.equal(store.workspaces.historicalProjectId(projectId), projectId);
    for (const item of items.slice(0, 3)) {
      const detail = app.tasks.detail(item.taskId);
      assert.equal(detail.task.status, 'cancelled');
      assert.equal(detail.events[0]?.kind, 'cancel');
    }
    for (const item of items.slice(3)) assert.deepEqual(app.tasks.get(item.taskId), item);
  } finally { store.close(); }
});

test('删除期间 HTTP 和 Agent 均不能移除历史任务；恢复后可移除', async t => {
  const { api, app, projectId, route, command, task, db } = await fixture(t, new FakeCoordinatorAdapter({ promptScenario: 'internalTools' }));
  const { taskId } = task('history');
  assert.equal((await api(`${route}/delete`, await command())).status, 200);
  const { revision } = app.tasks.get(taskId);
  const state = () => ['task', 'task_event', 'task_command'].map(table => db.prepare(`SELECT * FROM ${table}`).all());
  const before = state();
  const remove = () => api(`tasks/${taskId}`, { commandId: 'remove', revision }, 'DELETE');
  const response = await remove();
  assert.equal((await api('assistant/turns', { commandId: 'agent', assistantSessionId: 'global-coordinator',
    text: `内部工具：delete_task ${JSON.stringify({ taskId, revision })}`, contextRefs: [] })).status, 200);
  assert.equal(response.status, 404);
  assert.match(response.body.error.message, /项目不存在或已删除/);
  assert.match((await api('assistant/session')).body.messages.at(-1).text, /项目不存在或已删除/);
  assert.throws(() => app.tasks.createGroup({ commandId: 'group', projectId, title: '新组' }), /项目不存在或已删除/);
  assert.deepEqual(state(), before);
  assert.equal(app.tasks.list({ projectId }).total, 1);
  assert.equal((await api(`${route}/restore`, { commandId: 'restore' })).status, 200);
  assert.equal((await remove()).status, 200);
  assert.equal(app.tasks.list({ projectId }).total, 0);
});

test('项目删除期间保留先前归档的临时目录和到期计划，恢复后继续清理', async t => {
  const { api, projectId, route, command, root, db, restart } = await fixture(t);
  const temp = join(testWorkRoot(root), 'sessions', 'arch');
  assert.equal((await api('sessions', { sessionId: 'arch', workspaceId: projectId, title: '已归档' })).status, 201);
  mkdirSync(temp, { recursive: true });
  writeFileSync(join(temp, 'data'), '保留');
  db.prepare("UPDATE assistant_session_registry SET working_directory_kind='session-temp', working_directory_path=? WHERE session_id='arch'").run(temp);
  assert.equal((await api('sessions/arch/archive', {})).status, 200);
  assert.equal((await api(`${route}/delete`, await command())).status, 200);
  db.exec("UPDATE temp_directory_cleanup SET since='2000-01-01T00:00:00.000Z'");
  const plan = () => db.prepare("SELECT * FROM temp_directory_cleanup WHERE session_id='arch'").get();
  const original = plan();
  assert.ok(original);
  const next = await restart();
  assert.deepEqual(plan(), original);
  assert.equal(readFileSync(join(temp, 'data'), 'utf8'), '保留');
  assert.equal((await next.api(`${route}/restore`, { commandId: 'restore' })).status, 200);
  await restart();
  assert.ok(plan()?.trashed_at);
});

test('删除期间已退出终端不能改名、标已读或关闭，恢复后可操作', async t => {
  const { api, project, projectId, route, command, app } = await fixture(t);
  const now = new Date().toISOString();
  const instanceId = 'instance';
  app.terminals.repository.insert({ terminalId: 'terminal', instanceId, projectId, directory: project.directories[0].path, title: '终端',
    preset: { kind: 'blank' }, status: 'starting', createdAt: now, instanceStartedAt: now, lastActivityAt: now,
    unread: true, notificationCount: 1, closedAt: null, lastExit: null });
  const get = () => app.terminals.repository.get('terminal')!;
  app.terminals.repository.replace({ ...get(), status: 'exited', lastExit: { instanceId, reason: 'process-exit', code: 0, signal: null, occurredAt: now } }, instanceId);
  assert.equal((await api(`${route}/delete`, await command())).status, 200);
  const before = get();
  const edit = async () => [
    (await api('terminals/terminal', { title: '新名称' }, 'PATCH')).status,
    (await api('terminals/terminal/read', { instanceId })).status,
    (await api('terminals/terminal/close', { instanceId, confirmRunning: false })).status,
  ];
  assert.deepEqual(await edit(), [404, 404, 404]);
  assert.deepEqual(get(), before);
  assert.equal((await api(`${route}/restore`, { commandId: 'restore' })).status, 200);
  assert.deepEqual(await edit(), [200, 200, 200]);
  assert.equal(get().title, '新名称');
  assert.ok(get().closedAt);
});

test('删除项目后已回应的 Inbox 列表和详情仍标注原项目名', async t => {
  const { api, app, task, route, command } = await fixture(t);
  const { taskId } = task('source');
  const request = app.humanRequests.create(taskId, 'clarification', '采用哪个来源？', 'ask');
  await app.taskExecution.control(taskId, { commandId: 'pause', action: 'pause', revision: app.tasks.get(taskId).revision });
  await app.humanRequests.decide(request.requestId, { commandId: 'answer', revision: 1, decision: 'answer', answer: '项目资料' });
  assert.equal((await api(`${route}/delete`, await command())).status, 200);
  const page = await api(`inbox?status=all&taskId=${taskId}`);
  const detail = await api(`inbox/${request.requestId}`);
  for (const item of [page.body.items[0], detail.body.item]) {
    assert.equal(item.status, 'answered');
    assert.equal(item.sourceLabel, 'Atlas / source');
  }
});

test('真实 Pi：删除项目并重启后可读归档历史，用量统计保留原项目名', async t => {
  const { api, projectId, route, command, restart } = await fixture(t, 'pi');
  assert.equal((await api('sessions', { sessionId: 'history', workspaceId: projectId, title: '对话' })).status, 201);
  const turn = await api('sessions/history/turns', { commandId: 'ask', assistantSessionId: 'history', text: '历史问题', contextRefs: [] });
  assert.equal(turn.body.terminalOutcome, 'succeeded', JSON.stringify(turn.body));
  assert.equal((await api(`${route}/delete`, await command())).status, 200);
  const next = await restart();
  const history = await next.api('sessions/history/session');
  assert.equal(history.status, 200, JSON.stringify(history.body));
  assert.deepEqual(history.body.messages.map((message: { text: string }) => message.text), ['历史问题', '历史回复']);
  const usage = await next.api('usage?days=7');
  assert.equal(usage.body.distributions.project[0].key, `project:${projectId}`);
  assert.equal(usage.body.distributions.project[0].label, 'Atlas');
});
