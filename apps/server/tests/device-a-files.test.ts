import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import { GLOBAL_ASSISTANT_SESSION_ID as globalId, IMAGE_LIMITS, TASK_ATTACHMENT_LIMITS } from '@multivac/contracts';
import { createImageRequestHandler } from '../src/adapters/http/image-routes.js';
import { markRemoteRequest, type DeviceScope } from '../src/adapters/http/remote-policy.js';
import { createTaskAttachmentHandler } from '../src/adapters/http/task-attachment-routes.js';
import { ImageService } from '../src/application/image-service.js';
import { TaskAttachmentReader } from '../src/application/task-attachment-reader.js';
import { createMultivacApplication } from '../src/bootstrap/application.js';
import { FakeCoordinatorAdapter } from '../src/runtime/executors/fake-coordinator-adapter.js';
import { SqliteAssistantStore } from '../src/storage/sqlite-assistant-store.js';
import { testApplicationEnvironment } from './fixtures/test-environment.js';

async function listen(server: Server) {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return `http://127.0.0.1:${address.port}`;
}
async function close(server: Server) {
  await new Promise<void>(resolve => server.close(() => resolve()));
}
const png = () => sharp({ create: { width: 8, height: 8, channels: 3, background: 'red' } }).png().toBuffer();
const work = 'work-a';
const other = 'work-b';
const files = (sid: string, draft: string) => `/api/sessions/${sid}/attachment-drafts/${draft}/attachments`;

test('工作会话：设备上传、真实消息受理与工具读取使用同一份附件；跨会话、迟到、未发送和重绑拒绝', async () => {
  const root = await mkdtemp(join(tmpdir(), 'multivac-device-files-'));
  const adapter = new FakeCoordinatorAdapter();
  const app = createMultivacApplication(testApplicationEnvironment(root), { coordinatorAdapter: adapter });
  let current = true, archived = false, revokeAfterBody = false;
  const scope: DeviceScope = {
    current: () => current,
    session: id => id === globalId ? { kind: 'global' } : id === 'run' ? { kind: 'run', runId: 'r', taskId: 't' }
      : id === other || id === work && !archived ? { kind: 'work' } : null,
  };
  const canSendMessageFiles = (id: string) => ['work', 'global'].includes(scope.session(id)?.kind ?? '');
  const handle = createTaskAttachmentHandler(app.taskAttachments, canSendMessageFiles);
  const device = createServer((req, res) => {
    markRemoteRequest(req, scope);
    if (revokeAfterBody) req.once('end', () => { current = false; });
    void handle(req, res).then(found => { if (!found) res.writeHead(404).end(); });
  });
  try {
    await app.ready;
    const base = await listen(app.server), remote = await listen(device);
    const post = (path: string, body: unknown) => fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    assert.ok((await post('/api/sessions', { sessionId: work, title: work })).ok);
    const attachmentDraftId = randomUUID(), attachmentId = randomUUID();
    const path = files(work, attachmentDraftId);
    const put = (url: string, body = '原件哨兵') => fetch(remote + url + '?name=user.md', { method: 'PUT', body });
    assert.equal((await put(`${path}/${attachmentId}`)).status, 200);
    assert.equal((await fetch(remote + files(other, attachmentDraftId))).status, 409);
    assert.equal((await fetch(remote + files('run', attachmentDraftId))).status, 403);
    assert.equal((await fetch(`${remote}/api/task-attachment-drafts/${attachmentDraftId}/attachments`)).status, 403);
    assert.equal((await put(`${files(globalId, randomUUID())}/${randomUUID()}`)).status, 200);
    await assert.rejects(app.taskAttachments.upload({ sessionId: work, draftId: attachmentDraftId }, randomUUID(), 'large', Buffer.alloc(TASK_ATTACHMENT_LIMITS.bytes + 1)), /上限/);
    assert.equal((await fetch(`${remote}${path}/${randomUUID()}?name=%2Fprivate%2Ffile`, { method: 'PUT', body: 'path' })).status, 409);
    const host = { context: () => null, supportsImages: () => true, lease: () => 1024 * 1024 };
    const reader = new TaskAttachmentReader(app.taskAttachments, { ...host, canSendMessageFiles });
    const signal = new AbortController().signal;
    const input = { attachmentDraftId, attachmentId };
    await assert.rejects(reader.read(work, input, signal), /已随本会话/);
    const image = await fetch(`${base}/api/sessions/${work}/images`, { method: 'POST', body: await png() });
    assert.equal(image.status, 200);
    const { id } = await image.json() as { id: string };
    const message = { commandId: randomUUID(), assistantSessionId: work, text: '读取附件', attachmentDraftId, imageIds: [id], contextRefs: [] };
    const send = (command = message) => post(`/api/sessions/${work}/turns`, command);
    const sent = await send();
    assert.equal(sent.status, 200, await sent.text());
    assert.equal((await send()).status, 200);
    const prompt = adapter.calls.findLast(call => call.method === 'prompt');
    assert.ok(prompt?.method === 'prompt');
    assert.equal(prompt.context?.current?.attachments?.attachments[0]?.id, attachmentId);
    assert.ok(!JSON.stringify(prompt.context).includes(root));
    assert.match((await reader.list(work, { attachmentDraftId }, signal)).content, /user.md/);
    assert.match((await reader.read(work, input, signal)).content, /原件哨兵/);
    await assert.rejects(new TaskAttachmentReader(app.taskAttachments, host).read(work, input, signal));
    await assert.rejects(reader.read(other, input, signal));
    await assert.rejects(reader.read(work, { ...input, taskId: 't' }, signal));
    assert.ok((await send({ ...message, commandId: randomUUID() })).status >= 400);
    assert.equal((await put(`${path}/${randomUUID()}`)).status, 409);
    assert.equal(await (await fetch(`${remote}${path}/${attachmentId}/content`)).text(), '原件哨兵');
    archived = true;
    await assert.rejects(reader.read(work, input, signal));
    assert.equal((await fetch(remote + path)).status, 403);
    archived = false;
    revokeAfterBody = true;
    const late = randomUUID();
    assert.equal((await put(`${files(work, late)}/${randomUUID()}`)).status, 403);
    assert.deepEqual(app.taskAttachments.list({ sessionId: work, draftId: late }), []);
  } finally {
    await close(device);
    await app.close();
    await close(app.server);
    await rm(root, { recursive: true, force: true });
  }
});

test('设备图片：仅全局和工作可上传；Run 只读绑定的消息图片；解绑、撤销与归档拒绝', async () => {
  const root = await mkdtemp(join(tmpdir(), 'multivac-device-images-'));
  const store = new SqliteAssistantStore(':memory:');
  const images = new ImageService(store.images, root, () => {});
  let current = true, bound = '', revokeAfterBody = false;
  const scope: DeviceScope = {
    current: () => current,
    session: id => id === globalId ? { kind: 'global' } : id === work ? { kind: 'work' }
      : id === 'run' ? { kind: 'run', taskId: 't', runId: 'r' } : null,
  };
  const handle = createImageRequestHandler(images, (sid, image, run) => sid === 'run' && run.runId === 'r' && image === bound);
  const server = createServer((req, res) => {
    markRemoteRequest(req, scope);
    if (revokeAfterBody) req.once('end', () => { current = false; });
    void handle(req, res);
  });
  try {
    const base = await listen(server);
    const url = (sid: string) => `${base}/api/sessions/${sid}/images`;
    const data = await png();
    const upload = (sid: string, body = data) => fetch(url(sid), { method: 'POST', body });
    assert.equal((await upload(globalId)).status, 200);
    assert.equal((await upload(work)).status, 200);
    assert.equal((await upload('archived')).status, 403);
    assert.equal((await upload('run')).status, 403);
    await assert.rejects(images.upload(work, Buffer.alloc(IMAGE_LIMITS.bytes + 1)), /上限/);
    const image = await images.upload('run', data, true);
    const path = `${url('run')}/${image.id}`;
    assert.equal((await fetch(path)).status, 403);
    assert.equal((await fetch(`${path}/content`)).status, 403);
    bound = image.id;
    assert.equal((await fetch(path)).status, 200);
    assert.deepEqual(Buffer.from(await (await fetch(`${path}/content`)).arrayBuffer()), data);
    assert.equal((await fetch(path, { method: 'DELETE' })).status, 403);
    assert.equal((await fetch(`${url(work)}/${image.id}`)).status, 404);
    revokeAfterBody = true;
    assert.equal((await upload(work, Buffer.from('late'))).status, 403);
    assert.equal((await fetch(path)).status, 403);
  } finally {
    await close(server);
    images.dispose(); store.close();
    await rm(root, { recursive: true, force: true });
  }
});
