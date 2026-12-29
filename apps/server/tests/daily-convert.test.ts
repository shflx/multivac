import { DailyQuery } from '../src/application/daily-query.js';
import assert from 'node:assert/strict';
import { DailyService } from '../src/application/daily-service.js';
import { TaskAttachmentService } from '../src/application/task-attachment-service.js';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { Check } from 'typebox/value';
import { DailyPageSchema } from '@multivac/contracts';
import { TaskService } from '../src/application/task-service.js';
import { DailyImageService } from '../src/modules/daily/daily-images.js';
import { SqliteAssistantStore } from '../src/storage/sqlite-assistant-store.js';
import { allowsDevice as remoteRouteAllowed } from './fixtures/device-policy.js';
import { createDailyRequestHandler } from '../src/adapters/http/daily-routes.js';
import { ImageService } from '../src/application/image-service.js';

test('转换与任务创建共同回滚，原命令重放只返回一个未启动任务', async () => {
  const root = await mkdtemp(join(tmpdir(), 'daily-convert-'));
  const path = join(root, 'store.sqlite');
  const store = new SqliteAssistantStore(path);
  const injector = new DatabaseSync(path);
  try {
    const projectId = 'project-1';
    store.projects.create({ projectId, name: 'multivac', defaultConstraints: '', createdAt: new Date().toISOString(), directories: [{ kind: 'managed', path: root }] });
    const tasks = new TaskService({ afterCommit: () => {}, facts: store.taskFacts, requireProject: id => assert.equal(id, projectId), defaultAgentId: () => 'reviewer' });
    const [issue] = store.daily.command({ kind: 'create', commandId: 'new-issue', items: [{ title: '空行丢失',
      date: null, time: null, deadline: null, important: false, projectId: null, source: { label: '微信', quote: '空行全没了' } }] }).items;
    assert.ok(issue);
    const service = new DailyService(store.daily);
    const command = { kind: 'convert' as const, commandId: 'convert', id: issue.id, revision: issue.revision, title: '修复复制时空行丢失', projectId };
    injector.exec(`CREATE TRIGGER reject_daily_update BEFORE UPDATE ON app_daily_item BEGIN SELECT RAISE(ABORT, 'injected'); END;`);
    await assert.rejects(service.convert(command, tasks), /injected/u);
    assert.equal(tasks.list({}).total, 0);
    assert.equal(store.daily.list('later', 'UTC', 0, 50).total, 1);
    injector.exec('DROP TRIGGER reject_daily_update');
    const create = { kind: 'createWithTask' as const, commandId: 'together', projectId, title: '任务',
      draft: { title: '新事项', date: null, time: null, deadline: null, important: false, projectId: null, source: null } };
    injector.exec(`CREATE TRIGGER reject_receipt BEFORE INSERT ON app_daily_command BEGIN SELECT RAISE(ABORT, 'injected'); END;`);
    await assert.rejects(service.convert(create, tasks), /injected/);
    assert.equal(tasks.list({}).total, 0);
    assert.equal(store.daily.list('doing', 'UTC', 0, 50).total, 0);
    injector.exec('DROP TRIGGER reject_receipt');
    const receipt = await service.convert(command, tasks);
    assert.deepEqual(await service.convert(command, tasks), receipt);
    assert.equal(tasks.list({}).total, 1);
    const converted = receipt.items[0];
    assert.equal(converted?.phase.state, 'doing');
    assert.equal(converted?.completedAt, null);
    assert.deepEqual(store.daily.pendingSessionActions(), []);
    await assert.rejects(service.convert({ ...command, commandId: 'again', revision: 2 }, tasks), /未关联任务/);
    const task = tasks.get(receipt.createdTaskId);
    assert.equal(task.status, 'idle');
    assert.equal(task.agentId, 'reviewer');
    assert.equal(task.currentRunId, null);
    assert.equal(task.projectId, projectId);
    assert.equal(task.goal, '空行丢失\n\n原话：空行全没了');
    assert.equal(store.daily.list('doing', 'UTC', 0, 50).total, 1);
    assert.equal(store.daily.list('done', 'UTC', 0, 50).total, 0);
    assert.equal(remoteRouteAllowed('POST', '/api/daily/convert'), true);
    const together = await service.convert(create, tasks);
    assert.deepEqual(await service.convert(create, tasks), together);
    assert.equal(together.items[0]?.revision, 1);
    assert.equal(tasks.get(together.createdTaskId).status, 'idle');
    await assert.rejects(service.convert({ ...create, title: '不同' }, tasks), { status: 409 });
    assert.equal(tasks.list({}).total, 2);
  } finally {
    injector.close(); store.close();
    await rm(root, { recursive: true, force: true });
  }
});

// 1x1 透明 PNG，用于验证日常图片存储与事项绑定。
const TINY_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

test('日常事项可附带图片，上传去重且编辑时保留图片', async () => {
  const root = await mkdtemp(join(tmpdir(), 'daily-images-'));
  const store = new SqliteAssistantStore(join(root, 'store.sqlite'));
  const images = new DailyImageService(store.daily, join(root, 'daily-images'));
  try {
    const first = await images.upload('截图.png', TINY_PNG);
    const duplicate = await images.upload('重命名截图.png', TINY_PNG);
    assert.equal(first.id, duplicate.id);
    assert.equal(first.mimeType, 'image/png');
    assert.equal(duplicate.name, '重命名截图.png');

    const loaded = await images.read(first.id);
    assert.equal(loaded.image.mimeType, 'image/png');
    assert.deepEqual(loaded.data, Buffer.from(TINY_PNG, 'base64'));

    const created = store.daily.command({
      kind: 'create',
      commandId: 'with-images',
      items: [
        { title: '核对发票', date: '2026-11-28', time: null, deadline: null, important: false, projectId: null, source: null, images: [first] },
        { title: '修复弹窗遮挡', date: null, time: null, deadline: null, important: false, projectId: null, source: null, images: [first] },
      ],
    }).items;
    assert.equal(created.length, 2);
    assert.deepEqual(created[0]?.images, [first]);
    assert.deepEqual(created[1]?.images, [first]);

    assert.equal(remoteRouteAllowed('POST', '/api/daily/images'), true);
    assert.equal(remoteRouteAllowed('GET', `/api/daily/images/${first.id}`), true);
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('事项图片随新建会话进入草稿图片，随转任务成为任务附件', async () => {
  const root = await mkdtemp(join(tmpdir(), 'daily-image-handoff-'));
  const store = new SqliteAssistantStore(join(root, 'store.sqlite'));
  const dailyImages = new DailyImageService(store.daily, join(root, 'daily-images'));
  const sessionImages = new ImageService(store.images, join(root, 'images'), () => {});
  const projectId = 'project-1';
  store.projects.create({ projectId, name: 'multivac', defaultConstraints: '', createdAt: new Date().toISOString(), directories: [{ kind: 'managed', path: root }] });
  const tasks: TaskService = new TaskService({ afterCommit: () => {}, facts: store.taskFacts, requireProject: id => assert.equal(id, projectId),
    attachmentInputs: { list: taskId => taskAttachments.list({ taskId }), claim: (draft, id) => taskAttachments.claim(draft, id),
      preview: draftId => taskAttachments.list({ draftId }) } });
  const taskAttachments = new TaskAttachmentService(store.taskAttachments, join(root, 'attachments'), tasks, store.taskRuns);
  // 首次打开写入草稿，之后打开以用户草稿为准。
  let opens = 0;
  const sessions = { openWithDraft: async (input: { sessionId: string; title: string }) => ({
    session: { sessionId: input.sessionId, title: input.title, workspaceId: 'default' }, seeded: opens++ === 0,
  }) };
  const handler = createDailyRequestHandler(store.daily, undefined, tasks, sessions as never, dailyImages, taskAttachments, sessionImages);
  const server = createServer((req, res) => { void handler(req, res).catch(() => { res.writeHead(500).end(); }); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const post = async (path: string, body: unknown) => {
    const response = await fetch(`http://127.0.0.1:${port}/api/daily${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal(response.status, 200, await response.clone().text());
    return response.json() as Promise<any>;
  };
  try {
    const image = await dailyImages.upload('界面截图.png', TINY_PNG);
    const service = new DailyService(store.daily);
    const create = { kind: 'createWithTask' as const, title: '任务', commandId: 'images', projectId,
      draft: { title: '事项', date: null, time: null, deadline: null, important: false, projectId, source: null, images: [image, { ...image, id: 'missing' }] } };
    await assert.rejects(service.convert(create, tasks, dailyImages, taskAttachments), /图片不存在/);
    assert.equal(store.taskAttachments.totalBytes(), 0);
    assert.equal(tasks.list({}).total, 0);
    assert.deepEqual(store.daily.work.targets(), []);
    const [item, issue] = store.daily.command({ kind: 'create', commandId: 'handoff', items: [
      { title: '看截图讨论', date: null, time: null, deadline: null, important: false, projectId: null, source: null, images: [image] },
      { title: '修复截图里的错位', date: null, time: null, deadline: null, important: false, projectId: null, source: null, images: [image] },
    ] }).items;
    assert.ok(item && issue);

    const opened = await post('/session', { commandId: 'session', id: item.id, revision: item.revision });
    assert.equal(opened.images.length, 1);
    assert.equal(opened.images[0].name, '界面截图.png');
    assert.equal(opened.images[0].image.sessionId, opened.session.sessionId);
    const copied = await sessionImages.read(opened.session.sessionId, opened.images[0].image.id);
    assert.deepEqual(copied.data, Buffer.from(TINY_PNG, 'base64'));
    const reopened = await post('/session', { commandId: 'session', id: item.id, revision: item.revision });
    assert.equal(reopened.session.sessionId, opened.session.sessionId);
    assert.deepEqual(reopened.images, []);

    const receipt = await post('/convert', { kind: 'convert', commandId: 'convert-with-image', id: issue.id, revision: issue.revision, title: '修复截图里的错位', projectId });
    const taskId = receipt.createdTaskId;
    const url = `http://127.0.0.1:${port}/api/daily`;
    const desktop = await (await fetch(url)).json();
    assert.ok(Check(DailyPageSchema, desktop));
    assert.equal(desktop.links?.[issue.id]?.[0]?.type, 'task');
    assert.equal(desktop.links?.[issue.id]?.[0]?.taskId, taskId);
    assert.equal(desktop.links?.[issue.id]?.[0]?.label, '未启动');
    assert.deepEqual(desktop.items, receipt.items);
    const later = await (await fetch(`${url}?view=later`)).json();
    assert.equal(later.links[item.id][0].sessionId, opened.session.sessionId);
    assert.equal(later.links[item.id][0].running, null);
    const headers = { 'sec-ch-ua-mobile': '?1', 'content-type': 'application/json' };
    const mobile = await (await fetch(url, { headers })).json();
    assert.deepEqual(mobile, { items: receipt.items, total: 1, nextOffset: null });
    assert.equal((await fetch(`${url}/convert`, { headers, method: 'POST' })).status, 403);
    const stale = await fetch(url, { headers, method: 'POST', body: JSON.stringify({
      kind: 'memo', id: issue.id, revision: 1, memo: '旧版本', commandId: 'mobile',
    }) });
    assert.equal(stale.status, 409);
    assert.deepEqual((await stale.json()).error.current, receipt.items[0]);
    const uploaded = taskAttachments.list({ taskId });
    assert.equal(uploaded.length, 1);
    assert.equal(uploaded[0]?.taskId, taskId);
    assert.equal(uploaded[0]?.name, '界面截图.png');
    assert.deepEqual((await taskAttachments.read({ taskId }, uploaded[0]!.id)).data, Buffer.from(TINY_PNG, 'base64'));
    await post('/convert', { kind: 'convert', commandId: 'convert-with-image', id: issue.id, revision: issue.revision, title: '修复截图里的错位', projectId });
    assert.equal(taskAttachments.list({ taskId }).length, 1);
    const valid = { ...create, draft: { ...create.draft, images: [image] } };
    const results = await Promise.all([1, 2].map(() => service.convert(valid, tasks, dailyImages, taskAttachments)));
    assert.deepEqual(results[0], results[1]);
    assert.equal(store.taskAttachments.totalBytes(), 2 * image.bytes);
  } finally {
    await new Promise(resolve => server.close(resolve));
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('待归档随事项撤销，归档记录和自动恢复依据共同提交', async () => {
  const root = await mkdtemp(join(tmpdir(), 'daily-session-archive-'));
  const path = join(root, 'store.sqlite');
  const store = new SqliteAssistantStore(path);
  const injector = new DatabaseSync(path);
  try {
    const [item] = store.daily.command({ kind: 'create', commandId: 'item', items: [{ title: '梳理资料',
      date: null, time: null, deadline: null, important: false, projectId: null, source: null }] }).items;
    assert.ok(item);
    const { sessionId } = store.daily.reserveSession({ commandId: 'open', id: item.id, revision: item.revision });
    const at = '2026-11-29T00:00:00.000Z';
    store.sessions.insertIfAbsent({ sessionId, title: item.title, kind: 'work', workspaceId: 'default', createdAt: at,
      workingDirectory: { kind: 'session-temp', path: root } });
    const complete = (revision: number, completed: boolean) => store.daily.command({
      kind: 'complete', commandId: `complete-${revision}`, id: item.id, revision, completed, confirmRunning: true,
    });
    complete(2, true);
    assert.equal(store.daily.pendingSessionActions()[0]?.action, 'archive');
    complete(3, false);
    complete(2, true); // 重放旧完成命令不会重新排队。
    assert.deepEqual(store.daily.pendingSessionActions(), []);
    injector.prepare("INSERT INTO app_daily_link VALUES ('session',?,?,?,?)").run('second', item.id, 'created', at);
    injector.prepare("INSERT INTO app_daily_link VALUES ('session',?,?,?,?)").run('external', item.id, 'claimed', at);
    complete(4, true);
    assert.deepEqual(new Set(store.daily.pendingSessionActions().map(row => row.sessionId)), new Set([sessionId, 'second']));

    const archive = () => store.daily.commitSessionArchive(item.id, sessionId, () => store.sessions.archive(sessionId, at));
    injector.exec(`CREATE TRIGGER reject_archive_marker BEFORE UPDATE ON app_daily_session_action BEGIN SELECT RAISE(ABORT, 'injected'); END;`);
    assert.throws(archive, /injected/u);
    assert.equal(store.sessions.get(sessionId)?.archivedAt, null);
    assert.equal(store.daily.pendingSessionActions()[0]?.action, 'archive');
    injector.exec('DROP TRIGGER reject_archive_marker');
    assert.equal(archive()?.archivedAt, at);
    assert.deepEqual(store.daily.pendingSessionActions().map(row => row.sessionId), ['second']);
    store.daily.clearSessionAction(item.id, 'second');
    complete(5, false);
    assert.deepEqual(store.daily.pendingSessionActions(), [{ itemId: item.id, sessionId, action: 'restore', archivedAt: at }]);
  } finally {
    injector.close(); store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('预占按命令重放，锚点落库后重启只推进未完成待办，移出或删除不补链', async () => {
  const root = await mkdtemp(join(tmpdir(), 'daily-activation-'));
  const path = join(root, 'store.sqlite');
  let store = new SqliteAssistantStore(path);
  try {
    const draft = { title: '整理', date: null, time: null, deadline: null, important: false, projectId: null, source: null };
    const { items } = store.daily.command({ kind: 'create', commandId: 'items', items: [draft, draft, draft] });
    const commands = items.map(({ id, revision }) => ({ id, revision, commandId: `open-${id}` }));
    const reservations = commands.map(command => store.daily.reserveSession(command));
    const [first, parked, done] = reservations;
    assert.ok(first && parked && done);
    assert.equal(store.daily.reserveSession(commands[0]!).sessionId, first.sessionId);
    assert.equal(first.item.revision, 2);
    const at = new Date().toISOString();
    for (const { sessionId } of reservations) {
      store.sessions.insertIfAbsent({ sessionId, title: draft.title, kind: 'work', workspaceId: 'default', createdAt: at,
        workingDirectory: { kind: 'session-temp', path: root } });
      store.bindings.insertIfAbsent({ assistantSessionId: sessionId, harness: 'pi', runtimeSessionId: sessionId,
        runtimeSessionRef: join(root, `${sessionId}.jsonl`), updatedAt: at });
    }
    using db = new DatabaseSync(path);
    db.exec(`INSERT INTO assistant_command_receipt(command_id,assistant_id,kind,payload_fingerprint,dispatch_mode,phase,created_at,updated_at)
      SELECT assistant_id,assistant_id,'send','hash','prompt','terminal',updated_at,updated_at FROM assistant_session_binding`);
    assert.equal(store.daily.activateMessagedItems(), 0);
    for (const { sessionId } of reservations) store.commands.preparePromptAnchor(sessionId, null);
    store.commands.anchorPrompt(parked.sessionId, 'user');
    assert.equal(store.daily.activateMessagedItems(), 1);
    store.daily.command({ kind: 'park', commandId: 'park', id: parked.item.id, revision: 3 });
    store.daily.command({ kind: 'complete', commandId: 'done', id: done.item.id, revision: 2, completed: true, confirmRunning: true });
    store.commands.anchorPrompt(done.sessionId, 'user');
    store.commands.anchorPrompt(first.sessionId, 'user');
    store.close();
    store = new SqliteAssistantStore(path);
    assert.equal(store.daily.activateMessagedItems(), 1);
    assert.equal(store.daily.activateMessagedItems(), 0);
    assert.equal(store.daily.get(first.item.id)?.revision, 3);
    assert.equal(store.daily.get(first.item.id)?.phase.state, 'doing');
    assert.equal(store.daily.get(parked.item.id)?.phase.state, 'parked');
    assert.equal(store.daily.get(done.item.id)?.phase.state, 'todo');
    assert.ok(store.daily.get(done.item.id)?.completedAt);
    const ref = { type: 'session' as const, sessionId: done.sessionId };
    store.daily.command({ kind: 'unlink', id: done.item.id, commandId: 'unlink', ref, revision: 3 }, new DailyQuery(store.daily.work));
    assert.deepEqual(store.daily.pendingSessionActions(), []);
    assert.throws(() => store.daily.reserveSession(commands[2]!), { status: 409 });
    assert.equal(store.sessions.get(done.sessionId)?.dailyBound, undefined);
    store.daily.command({ kind: 'delete', id: first.item.id, commandId: 'delete', revision: 3 });
    assert.throws(() => store.daily.reserveSession(commands[0]!), { status: 409 });
    assert.equal(store.sessions.get(first.sessionId)?.archivedAt, null);
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});
