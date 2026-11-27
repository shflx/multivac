import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { TaskService } from '../src/application/task-service.js';
import { SqliteAssistantStore } from '../src/storage/sqlite-assistant-store.js';
import { remoteRouteAllowed } from '../src/adapters/http/remote-policy.js';

test('转换与任务创建共同回滚，原命令重放只返回一个未启动任务', async () => {
  const root = await mkdtemp(join(tmpdir(), 'daily-convert-'));
  const path = join(root, 'store.sqlite');
  const store = new SqliteAssistantStore(path);
  const injector = new DatabaseSync(path);
  try {
    const projectId = 'project-1';
    store.projects.create({ projectId, name: 'multivac', defaultConstraints: '', createdAt: new Date().toISOString(), directories: [{ kind: 'managed', path: root }] });
    const tasks = new TaskService({ afterCommit: () => {}, facts: store.taskFacts, requireProject: id => assert.equal(id, projectId) });
    const [bug] = store.daily.command({ kind: 'create', commandId: 'new-bug', items: [{ kind: 'bug', title: '空行丢失',
      date: null, time: null, deadline: null, important: false, projectId: null, source: { label: '微信', quote: '空行全没了' } }] }).items;
    assert.ok(bug);
    const command = { commandId: 'convert', id: bug.id, revision: bug.revision, title: '修复复制时空行丢失', projectId };
    injector.exec(`CREATE TRIGGER reject_daily_update BEFORE UPDATE ON app_daily_item BEGIN SELECT RAISE(ABORT, 'injected'); END;`);
    assert.throws(() => store.daily.convert(command, tasks), /injected/u);
    assert.equal(tasks.list({}).total, 0);
    assert.equal(store.daily.list('bugs', 'UTC', 0, 50).total, 1);
    injector.exec('DROP TRIGGER reject_daily_update');
    const receipt = store.daily.convert(command, tasks);
    assert.deepEqual(store.daily.convert(command, tasks), receipt);
    assert.equal(tasks.list({}).total, 1);
    const converted = receipt.items[0];
    assert.ok(converted?.taskId);
    const task = tasks.get(converted.taskId);
    assert.equal(task.status, 'idle');
    assert.equal(task.currentRunId, null);
    assert.equal(task.projectId, projectId);
    assert.match(task.goal, /微信[\s\S]*空行全没了/u);
    assert.equal(store.daily.list('bugs', 'UTC', 0, 50).total, 0);
    assert.equal(store.daily.list('done', 'UTC', 0, 50).total, 1);
    assert.equal(remoteRouteAllowed('POST', '/api/daily/convert'), false);
  } finally {
    injector.close(); store.close();
    await rm(root, { recursive: true, force: true });
  }
});
