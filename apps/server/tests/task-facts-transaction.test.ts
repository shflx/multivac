import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import type { HumanRequest } from '@multivac/contracts';
import { TaskService, type TaskChange } from '../src/application/task-service.js';
import { createMultivacApplication } from '../src/bootstrap/application.js';
import { testApplicationEnvironment } from './fixtures/test-environment.js';
import { WorkbenchEvents } from '../src/application/workbench-events.js';
import { SqliteAssistantStore } from '../src/storage/sqlite-assistant-store.js';

function request(taskId: string): HumanRequest {
  const at = new Date().toISOString();
  return {
    requestId: 'request-1', taskId, runId: null, sessionId: null, kind: 'clarification', revision: 1, status: 'pending',
    question: '需要采用哪个来源？', artifactVersionId: null, authorizationRequestId: null,
    decision: null, answer: '', reason: '', createdAt: at, updatedAt: at,
  };
}

test('任务转换中后续写入失败时，人工请求、任务、回执与事件均不部分提交；同命令重试得到一致结果', async () => {
  const root = await mkdtemp(join(tmpdir(), 'multivac-task-facts-'));
  const path = join(root, 'store.sqlite');
  const store = new SqliteAssistantStore(path);
  // 另开连接安装故障触发器：任务行更新被拒绝，模拟同一事务中第二次写入失败。
  const injector = new DatabaseSync(path);
  const events = new WorkbenchEvents();
  const published: string[] = [];
  events.subscribe((event) => { published.push(event.type); });
  const tasks = new TaskService({ afterCommit: () => {}, facts: store.taskFacts, requireProject: () => {}, events });
  try {
    const task = tasks.create({ commandId: 'create', title: '请求核对', goal: '核对来源' }).task;
    published.length = 0;
    const ask = { commandId: 'ask', key: 'ask-key', kind: 'request', summary: '需要采用哪个来源？' };
    const change: TaskChange = (current, facts) => {
      facts.requests.save(request(current.taskId));
      return { ...current, status: 'waiting', pauseSource: 'human', reason: '需要采用哪个来源？' };
    };

    injector.exec(`CREATE TRIGGER fail_task_update BEFORE UPDATE ON task BEGIN SELECT RAISE(ABORT, 'injected'); END;`);
    assert.throws(() => tasks.transition(task.taskId, ask, change), /injected/);
    assert.equal(store.humanRequests.get('request-1'), null);
    assert.equal(tasks.get(task.taskId).revision, task.revision);
    assert.equal(tasks.commandRecorded('ask'), false);
    assert.deepEqual(store.tasks.events(task.taskId).map((event) => event.commandId), ['create']);
    assert.deepEqual(published, []);

    injector.exec('DROP TRIGGER fail_task_update');
    const first = tasks.transition(task.taskId, ask, change);
    assert.equal(first.task.status, 'waiting');
    assert.equal(store.humanRequests.get('request-1')?.taskId, task.taskId);
    assert.deepEqual(published, ['task.changed']);

    const replay = tasks.transition(task.taskId, ask, () => { throw new Error('重放不应重新执行转换。'); });
    assert.deepEqual(replay.task, first.task);
    assert.throws(() => tasks.transition(task.taskId, { ...ask, key: 'other' }, change), /同一个命令 ID/);
  } finally {
    injector.close();
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('旧库发布记录重启后保持原样，不进入 Inbox 或任务门禁；待处理人工请求仍阻止删除', async () => {
  const root = await mkdtemp(join(tmpdir(), 'multivac-inbox-archive-'));
  const open = () => createMultivacApplication(testApplicationEnvironment(root));
  let app = open();
  try {
    await app.ready;
    const task = app.tasks.create({ commandId: 'create', title: '旧任务', goal: '保留历史' }).task;
    const path = app.paths.databasePath;
    await app.close();
    const rows = ['pending', 'executing', 'unknown', 'denied', 'invalidated', 'succeeded'].map(status => {
      const id = `external:${status}`;
      return { id, record_json: JSON.stringify({
        id, sessionId: 'session', taskId: task.taskId, revision: 1, status,
        repository: '/repo', remote: 'origin', target: 'origin/main', ref: 'refs/heads/main', commit: 'a'.repeat(40),
        summary: '发布', account: 'Git', createdAt: task.createdAt, updatedAt: task.createdAt, result: '',
      }) };
    });
    const db = new DatabaseSync(path);
    try {
      const insert = db.prepare('INSERT INTO inbox_external VALUES (?, ?)');
      for (const row of rows) insert.run(row.id, row.record_json);
    } finally { db.close(); }

    for (let restart = 0; restart < 2; restart++) {
      app = open();
      await app.ready;
      const { inbox, tasks } = app;
      assert.deepEqual(inbox.page({ status: 'all' }), { items: [], total: 0, pendingCount: 0, unseenCount: 0, nextOffset: null });
      assert.equal(inbox.pendingDeliveryKinds().size, 0);
      for (const { id } of rows) {
        assert.throws(() => inbox.get(id), { code: 'NOT_FOUND' });
        assert.throws(() => inbox.updateState(id, { revision: 0, seen: true }), { code: 'NOT_FOUND' });
        await assert.rejects(inbox.decide(id, { commandId: id, decision: 'once', revision: 1 }), { code: 'NOT_FOUND' });
      }
      assert.equal(tasks.pendingRequest(task.taskId), false);
      if (restart === 0) await app.close();
    }
    const archive = new DatabaseSync(path, { readOnly: true });
    try {
      assert.deepEqual(archive.prepare('SELECT * FROM inbox_external ORDER BY rowid').all().map(row => ({ ...row })), rows);
    } finally { archive.close(); }
    const { tasks } = app;
    tasks.facts(facts => facts.requests.save(request(task.taskId)));
    assert.equal(tasks.pendingRequest(task.taskId), true);
    assert.equal(tasks.pendingRequest(task.taskId, 'request-1'), false);
    assert.throws(() => tasks.remove(task.taskId, { commandId: 'delete', revision: task.revision }), /待处理请求/);
    tasks.facts(facts => facts.requests.save({ ...request(task.taskId), status: 'answered', revision: 2 }));
    tasks.remove(task.taskId, { commandId: 'delete', revision: task.revision });
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('提交后的业务协作不经界面通知：没有界面订阅者时照常执行，单个失败不撤回已提交的事实', () => {
  const store = new SqliteAssistantStore(':memory:');
  const committed: string[] = [];
  let failing = false;
  const tasks = new TaskService({
    facts: store.taskFacts, requireProject: () => {},
    afterCommit: (task) => { committed.push(task.status); if (failing) throw new Error('协作失败'); },
  });
  const originalError = console.error;
  console.error = () => {};
  try {
    const task = tasks.create({ commandId: 'create', title: '协作', goal: '核对' }).task;
    assert.deepEqual(committed, ['idle']);
    failing = true;
    const paused = tasks.transition(task.taskId, { commandId: 'pause', key: 'pause', kind: 'pause', summary: '暂停' }, (current) => ({ ...current, status: 'paused', pauseSource: 'user' }));
    assert.equal(paused.task.status, 'paused');
    assert.equal(tasks.get(task.taskId).status, 'paused');
    assert.deepEqual(committed, ['idle', 'paused']);
  } finally {
    console.error = originalError;
    store.close();
  }
});
