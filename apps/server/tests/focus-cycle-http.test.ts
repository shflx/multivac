import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { Check } from 'typebox/value';
import { FocusTimeStatisticsSchema, DesktopClockSchema, GLOBAL_ASSISTANT_SESSION_ID, InboxViewPageSchema, WORKBENCH_SSE_EVENT_NAME, WINDOW_ID_HEADER } from '@multivac/contracts';
import { createMultivacApplication } from '../src/bootstrap/application.js';
import { openEventStream } from './fixtures/sse-client.js';
import { testApplicationEnvironment, testDataDir } from './fixtures/test-environment.js';

const clock = '/api/focus-cycle';
const view = '/api/inbox?view=cycle&status=all&limit=100&offset=0';
const pull = '/api/inbox/pull';

async function start(root: string) {
  const app = createMultivacApplication({ ...testApplicationEnvironment(root), MULTIVAC_E2E_CONTROL: '1' });
  await app.ready;
  await new Promise<void>(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const address = app.server.address();
  assert.ok(address && typeof address === 'object');
  const origin = `http://127.0.0.1:${address.port}`;
  return {
    app, port: address.port, origin,
    get: (path: string) => fetch(origin + path),
    post: (path: string, input: unknown, window = 'a') => fetch(origin + path, {
      method: 'POST', headers: { origin, [WINDOW_ID_HEADER]: window, 'content-type': 'application/json' }, body: JSON.stringify(input),
    }),
    async close() {
      app.server.closeAllConnections();
      await new Promise<void>(resolve => app.server.close(() => resolve()));
      await app.close();
    },
  };
}

test('真实双窗口竞争、投影缓存与事件、重启、Fake 重置', async () => {
  const root = await mkdtemp(join(tmpdir(), 'focus-http-'));
  let f = await start(root);
  const stream = openEventStream(f.port, '/api/events?windowId=observer');
  try {
    assert.equal((await stream.response).status, 200);
    const first = await f.get(clock);
    assert.equal(first.headers.get('cache-control'), 'no-store');
    const state = await first.json();
    assert.ok(Check(DesktopClockSchema, state));
    assert.equal(state.cycle.revision, 1);
    assert.equal((await f.get(`${view}&taskId=t`)).status, 400);
    assert.equal((await f.get(pull)).status, 404);
    assert.equal((await f.post(clock, { action: 'extend', revision: 1, extra: 'x'.repeat(140000) })).status, 413);
    assert.equal((await f.post(clock, { action: 'setMinutes', revision: 1, phase: 'focus', minutes: 181 })).status, 400);
    const command = { action: 'enter', phase: 'focus', revision: 1 };
    assert.equal((await fetch(f.origin + clock, { method: 'POST', body: JSON.stringify(command) })).status, 403);
    const results = await Promise.all(['a', 'b'].map(id => f.post(clock, command, id)));
    assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
    assert.deepEqual(await results.find(r => r.ok)!.json(), { revision: 2 });
    assert.equal((await results.find(r => !r.ok)!.json()).error.code, 'FOCUS_CONFLICT');
    assert.equal((await f.post(clock, command)).status, 409);
    const task = f.app.tasks.create({ commandId: 'create', title: '投影', goal: '核对' }).task;
    const request = f.app.humanRequests.create(task.taskId, 'clarification', '问题', 'ask');
    const page = await (await f.get(view)).json();
    assert.ok(Check(InboxViewPageSchema, page));
    assert.equal(page.pull.hasUnpulled, true);
    assert.equal(page.pendingCount, 0);
    assert.equal(page.items[0]!.id, request.requestId);
    assert.equal((await (await f.get('/api/inbox')).json()).pendingCount, 1);
    assert.deepEqual(await (await f.post(pull, { revision: 2 })).json(), { revision: 3 });
    const pulled = await (await f.get(view)).json();
    assert.deepEqual(pulled.visible, [{ id: request.requestId, via: 'pull' }]);
    assert.equal(pulled.pendingCount, 1);
    assert.equal((await f.post(pull, { revision: 3 })).status, 409);
    const events = () => stream.named(WORKBENCH_SSE_EVENT_NAME).map(frame => frame.data).filter(event => event.type === 'focus-cycle.changed');
    await stream.waitFor(() => events().length >= 2);
    assert.deepEqual(events().map(event => [event.revision, event.pulled]), [[2, false], [3, true]]);
    assert.equal(events()[1].origin.windowId, 'a');
    const saved = await (await f.get(clock)).json();
    stream.close(); await f.close();
    f = await start(root);
    assert.deepEqual((await (await f.get(clock)).json()).cycle, saved.cycle);
    assert.deepEqual((await (await f.get(view)).json()).visible, pulled.visible);
    assert.ok((await f.post('/api/__e2e/reset', {})).ok);
    assert.equal((await (await f.get(clock)).json()).cycle.revision, 1);
    assert.equal((await (await f.get(view)).json()).pendingCount, 0);
  } finally { stream.close(); await f.close(); await rm(root, { recursive: true, force: true }); }
});

test('开启和关闭循环均按原 Run、预算与验收门禁处理未拉取的真实请求', { skip: process.platform !== 'darwin' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'focus-run-'));
  const f = await start(root);
  const { tasks, taskExecution, artifacts, inbox } = f.app;
  try {
    for (const enabled of [true, false]) {
      if (!enabled) assert.ok((await f.post(clock, { revision: 1, action: 'disable' })).ok);
      const sessionId = `auth-${enabled}`;
      assert.ok((await f.post('/api/__e2e/tool-authorization', { timeoutMs: 100 })).ok);
      assert.ok((await f.post('/api/sessions', { sessionId, title: '授权' })).ok);
      const turn = await f.post(`/api/sessions/${sessionId}/turns`, {
        commandId: `command-${enabled}`, assistantSessionId: sessionId, text: '越界写入场景', contextRefs: [],
      });
      assert.equal((await turn.json()).terminalOutcome, 'cancelled');
      const [auth] = (await (await f.get(`/api/sessions/${sessionId}/authorizations`)).json()).requests;
      assert.equal(auth.status, 'expired');
      assert.equal(Date.parse(auth.expiresAt) - Date.parse(auth.createdAt), 100);
      const task = tasks.create({ commandId: `create-${enabled}`, title: '验收', goal: '核对', acceptance: true }).task;
      await taskExecution.control(task.taskId, { commandId: `start-${enabled}`, revision: task.revision, action: 'start' });
      await taskExecution.idle();
      const run = tasks.detail(task.taskId).runs![0]!;
      await artifacts.submit(task.taskId, { commandId: `submit-${enabled}`, revision: tasks.get(task.taskId).revision,
        runId: run.runId, title: '固定成果', text: '固定正文' });
      const budget = taskExecution.budget(task.taskId);
      assert.equal(budget.used.runs, 1);
      const full = inbox.page();
      assert.equal(full.pendingCount, 1);
      assert.equal((await (await f.get(view)).json()).pendingCount, enabled ? 0 : 1);
      const review = full.items[0]!;
      assert.equal(review.kind, 'review');
      const query = await f.post('/api/assistant/turns', {
        commandId: `query-${enabled}`, assistantSessionId: GLOBAL_ASSISTANT_SESSION_ID,
        text: '内部工具：list_inbox', contextRefs: [],
      });
      assert.equal((await query.json()).terminalOutcome, 'succeeded');
      const session = await (await f.get('/api/assistant/session')).json();
      assert.ok(session.messages.at(-1).text.includes(`multivac://inbox/${review.id}`));
      await inbox.decide(review.id, { commandId: `accept-${enabled}`, revision: review.revision, decision: 'accept' });
      assert.equal(tasks.get(task.taskId).status, 'done');
      assert.deepEqual(taskExecution.budget(task.taskId), budget);
    }
  } finally { await f.close(); await rm(root, { recursive: true, force: true }); }
});

test('统计仅本机同源 GET 且必填唯一时区，包含当前倒计时，损坏不泄漏内容', async () => {
  const root = await mkdtemp(join(tmpdir(), 'focus-http-'));
  const f = await start(root);
  const db = new DatabaseSync(join(testDataDir(root), 'multivac.sqlite'));
  const path = `${clock}/statistics`;
  const url = `${path}?timeZone=Asia%2FShanghai`;
  try {
    for (const query of ['', 'timeZone=', 'timeZone=NotAZone', 'timeZone=UTC&timeZone=UTC', 'days=7',
      'timeZone=UTC&days=30', 'timeZone=UTC&projectId=p', `timeZone=${'a'.repeat(101)}`]) {
      assert.equal((await f.get(`${path}?${query}`)).status, 400);
    }
    assert.equal((await f.post(url, {})).status, 405);
    assert.equal((await fetch(f.origin + url, { headers: { origin: 'https://other.example' } })).status, 403);
    assert.equal((await f.get(`${clock}?timeZone=UTC`)).status, 400);
    const response = await f.get(url);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const data = await response.json();
    assert.ok(Check(FocusTimeStatisticsSchema, data));
    assert.equal(data.timeZone, 'Asia/Shanghai');
    assert.equal(data.revision, 1);
    assert.equal(data.running?.phase, 'harvest');
    const segments = data.daily.flatMap(day => day.segments);
    assert.equal(segments[0]?.startedAt, data.trackingStartedAt);
    assert.equal(segments.at(-1)?.endedAt, data.serverNow);
    assert.ok(segments.every(s => s.phase === 'harvest'));
    assert.ok((await f.post(clock, { action: 'disable', revision: 1 })).ok);
    const stopped = await (await f.get(url)).json();
    assert.equal(stopped.revision, 2);
    assert.equal(stopped.running, null);
    assert.ok(Check(FocusTimeStatisticsSchema, stopped));
    assert.equal(stopped.daily.flatMap(day => day.segments)[0]?.startedAt, data.trackingStartedAt);
    db.exec(`UPDATE focus_cycle SET record_json='secret'`);
    const broken = await f.get(url);
    assert.equal(broken.status, 500);
    assert.deepEqual((await broken.json()).error, { code: 'INTERNAL_ERROR', message: '专注循环请求处理失败。' });
  } finally { db.close(); await f.close(); await rm(root, { recursive: true, force: true }); }
});
