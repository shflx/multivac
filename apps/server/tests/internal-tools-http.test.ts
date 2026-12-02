import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  GLOBAL_ASSISTANT_SESSION_ID,
  dailyDate,
  shiftDailyDate,
  type AssistantSessionPageResponse,
  type CurrentViewSnapshot,
  type DailyDraft,
  type DailyItem,
} from '@multivac/contracts';
import { createMultivacApplication } from '../src/bootstrap/application.js';
import { openSessionEvents } from './fixtures/sse-client.js';
import { testApplicationEnvironment } from './fixtures/test-environment.js';

/**
 * 应用级内部工具：Fake 模式下按消息脚本调用内部工具，走真实的注册表、目录边界、项目与会话服务、SQLite 与 HTTP。
 * 全局 Multivac 可以调用，工具记录与公共事件只公开结果摘要与对象；工作会话中同名工具不可用。
 */

function httpJson(port: number, path: string, method = 'GET', body?: unknown): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const outgoing = request({
      hostname: '127.0.0.1', port, path, method,
      headers: body === undefined ? {} : { 'content-type': 'application/json' },
    }, (response) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      response.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ status: response.statusCode ?? 0, body: text ? JSON.parse(text) : undefined });
      });
    });
    outgoing.on('error', reject);
    outgoing.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

async function startApplication(root: string) {
  const app = createMultivacApplication(testApplicationEnvironment(root));
  await app.ready;
  await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const address = app.server.address();
  assert.ok(address && typeof address === 'object');
  return {
    port: address.port,
    stop() {
      app.server.closeAllConnections();
      app.server.close();
      app.close();
    },
  };
}

/** 会话的接口前缀：全局 Multivac 为 /api/assistant，工作会话为 /api/sessions/:id。 */
const base = (sessionId: string) =>
  sessionId === GLOBAL_ASSISTANT_SESSION_ID ? '/api/assistant' : `/api/sessions/${sessionId}`;

async function send(port: number, sessionId: string, commandId: string, text: string, view?: CurrentViewSnapshot) {
  const response = await httpJson(port, `${base(sessionId)}/turns`, 'POST', {
    commandId, assistantSessionId: sessionId, text, contextRefs: [], view,
  });
  assert.equal(response.body.terminalOutcome, 'succeeded', JSON.stringify(response.body));
  const page = await httpJson(port, `${base(sessionId)}/session`);
  assert.equal(page.status, 200);
  const snapshot = page.body as AssistantSessionPageResponse;
  return {
    tools: snapshot.toolExecutions?.filter((tool) => tool.commandId === commandId) ?? [],
    reply: snapshot.messages.at(-1)!,
  };
}

test('HTTP（Fake）：全局 Multivac 调用示例内部工具读到真实数据，只公开结果摘要；工作会话中同名工具不可用', async () => {
  const root = await mkdtemp(join(tmpdir(), 'multivac-internal-tools-http-'));
  const { port, stop } = await startApplication(root);
  let stream: ReturnType<typeof openSessionEvents> | undefined;
  try {
    const created = await httpJson(port, '/api/projects', 'POST', { name: '研究项目' });
    assert.equal(created.status, 201);
    const projectId = created.body.project.projectId as string;
    const cursor = (await httpJson(port, '/api/assistant/session')).body.eventCursor as string;
    stream = openSessionEvents(port, cursor, GLOBAL_ASSISTANT_SESSION_ID);
    await stream.opened;

    const listed = await send(port, GLOBAL_ASSISTANT_SESSION_ID, 'cmd-list', '看看有哪些工作区\n内部工具：list_workspaces');
    assert.equal(listed.tools.length, 1);
    const [tool] = listed.tools;
    assert.equal(tool!.toolName, 'list_workspaces');
    assert.equal(tool!.displayName, '列出工作区');
    assert.equal(tool!.status, 'succeeded');
    assert.equal(tool!.authorization, null);
    assert.deepEqual(tool!.result, {
      summary: '共 2 个工作区',
      refs: [
        { kind: 'workspace', workspaceId: projectId, label: '研究项目' },
        { kind: 'workspace', workspaceId: 'default', label: '默认工作区' },
      ],
    });
    assert.equal(listed.reply.role, 'assistant');
    assert.match(listed.reply.text, /共 2 个工作区：\n- \[研究项目\]\(multivac:\/\/workspace\//u);

    // 公共事件：结束事件只带公开的结果；工具正文（含目录路径）不进入工具事件，也没有授权请求。
    await stream.until((event) => event.type === 'assistant.run.succeeded' && event.commandId === 'cmd-list');
    const events = stream.events;
    const ended = events.find((event) => event.type === 'assistant.tool.ended' && event.commandId === 'cmd-list');
    assert.ok(ended?.type === 'assistant.tool.ended');
    assert.deepEqual(ended.data.result, tool!.result);
    // （Fake 把工具正文当作回复，回复正文照常公开；这里只看工具事件。）
    assert.equal(JSON.stringify(events.filter((event) => event.type.startsWith('assistant.tool.'))).includes('主目录'), false);
    assert.equal(events.some((event) => event.type.startsWith('assistant.authorization.')), false);

    // 参数校验失败：不执行，回复里是中文原因，工具记录没有公开结果。
    const invalid = await send(port, GLOBAL_ASSISTANT_SESSION_ID, 'cmd-invalid', '内部工具：list_workspaces {"workspaceId":"default"}');
    assert.equal(invalid.tools[0]!.status, 'failed');
    assert.equal(invalid.tools[0]!.result, undefined);
    assert.match(invalid.reply.text, /参数不符合要求：不支持参数 workspaceId/u);

    // 工作会话：没有注入内部工具，与 Pi 一样报告找不到，没有执行。
    assert.equal((await httpJson(port, '/api/sessions', 'POST', { sessionId: 'work-a', title: '工作会话' })).status, 201);
    const work = await send(port, 'work-a', 'cmd-work', '内部工具：list_workspaces');
    assert.equal(work.tools[0]!.status, 'failed');
    assert.equal(work.tools[0]!.result, undefined);
    assert.match(work.reply.text, /list_workspaces 没有完成：Tool list_workspaces not found/u);
  } finally {
    stream?.close();
    stop();
    await rm(root, { recursive: true, force: true });
  }
});

test('HTTP（Fake）：日常事项沿用页面的视图、时区和分页，查询前后记录一致', async () => {
  const root = await mkdtemp(join(tmpdir(), 'multivac-daily-query-'));
  const { port, stop } = await startApplication(root);
  try {
    const empty = await send(port, GLOBAL_ASSISTANT_SESSION_ID, 'daily-empty', '内部工具：list_daily_items');
    const emptyPage = JSON.parse(empty.reply.text);
    assert.deepEqual([emptyPage.total, emptyPage.nextOffset, emptyPage.items], [0, null, []]);
    assert.match(emptyPage.message, /没有符合条件的日常事项/u);

    const now = new Date();
    const utc = dailyDate(now, 'UTC');
    const timeZone = dailyDate(now, 'Pacific/Kiritimati') !== utc ? 'Pacific/Kiritimati' : 'Pacific/Honolulu';
    const today = dailyDate(now, timeZone);
    const draft: DailyDraft = {
      kind: 'item', title: '今日事项', date: today, time: null, deadline: null, important: false, projectId: null,
      source: { label: '原话', quote: '仅保存在事项里的原文' },
    };
    const created = await httpJson(port, '/api/daily', 'POST', { commandId: 'seed-daily', kind: 'create', items: [
      draft, { ...draft, title: '逾期事项', date: shiftDailyDate(today, -2) },
      { ...draft, title: '未来事项', date: shiftDailyDate(today, 2) }, { ...draft, title: '未排期事项', date: null },
      { ...draft, title: '已完成事项' }, { ...draft, title: '待处理的开发事项', kind: 'bug', date: null },
      { ...draft, title: '已完成的开发事项', kind: 'bug', date: null },
    ] });
    assert.equal(created.status, 200);
    for (const index of [4, 6]) {
      const { id, revision } = created.body.items[index] as DailyItem;
      assert.equal((await httpJson(port, '/api/daily', 'POST', { commandId: `finish-${index}`, kind: 'complete', id, revision, completed: true })).status, 200);
    }
    assert.equal((await httpJson(port, '/api/tasks', 'POST', { commandId: 'daily-task', title: '没有项目的正式任务', goal: '正式任务' })).status, 200);

    const windowView: CurrentViewSnapshot = { panel: 'home', narrow: false, workspace: null, management: null, timeZone };
    const query = (commandId: string, params: object) => send(port, GLOBAL_ASSISTANT_SESSION_ID, commandId, `内部工具：list_daily_items ${JSON.stringify(params)}`, windowView);
    const views = ['today', 'later', 'done', 'done-today', 'bugs'] as const;
    const page = async (view: typeof views[number], offset = 0, limit = 50) => {
      const result = await httpJson(port, `/api/daily?${new URLSearchParams({ view, zone: timeZone, offset: String(offset), limit: String(limit) })}`);
      assert.equal(result.status, 200);
      return result.body;
    };
    const snapshot = () => Promise.all(views.map(view => page(view)));
    const before = await snapshot();
    assert.deepEqual(before.map(value => value.total), [2, 2, 2, 2, 1]);

    for (const view of views) {
      let offset: number | null = 0;
      while (offset !== null) {
        const expected = await page(view, offset, 1);
        const { tools, reply } = await query(`daily-${view}-${offset}`, { ...(view === 'today' ? {} : { view }), offset, limit: 1 });
        assert.equal(tools[0]!.status, 'succeeded');
        assert.equal(tools[0]!.authorization, null);
        assert.equal(tools[0]!.result?.refs.length, 0);
        const result = JSON.parse(reply.text);
        assert.equal(result.view, view);
        assert.equal(result.timeZone, timeZone);
        assert.equal(result.offset, offset);
        assert.equal(result.total, expected.total);
        assert.equal(result.nextOffset, expected.nextOffset);
        assert.deepEqual(result.items, expected.items.map(({ title, kind, date, time, createdAt, completedAt }: DailyItem) => ({
          title, kind, date, time, completed: completedAt !== null,
          ...(kind === 'bug' ? { createdDate: dailyDate(new Date(createdAt), timeZone) } : {}),
          ...(completedAt ? { completedDate: dailyDate(new Date(completedAt), timeZone) } : {}),
        })));
        offset = result.nextOffset;
      }
    }
    const task = await send(port, GLOBAL_ASSISTANT_SESSION_ID, 'list-daily-task', '内部工具：list_tasks {"projectId":"daily"}');
    assert.match(task.reply.text, /没有项目的正式任务/u);
    assert.doesNotMatch(task.reply.text, /今日事项/u);
    const pastEnd = await query('daily-past-end', { view: 'bugs', offset: 1 });
    assert.match(JSON.parse(pastEnd.reply.text).message, /本页没有日常事项/u);
    const invalid = await query('daily-invalid-zone', { timeZone: 'Invalid/Zone' });
    assert.equal(invalid.tools[0]!.status, 'failed');
    assert.match(invalid.reply.text, /未读取日常事项：时区无效/u);
    assert.deepEqual(await snapshot(), before);
  } finally {
    stop();
    await rm(root, { recursive: true, force: true });
  }
});

test('HTTP（Fake）：发送时带上的当前视图只作为这一轮的来源交给 get_current_view，不进入幂等指纹；读取其他会话只公开摘要', async () => {
  const root = await mkdtemp(join(tmpdir(), 'multivac-query-tools-http-'));
  const { port, stop } = await startApplication(root);
  try {
    assert.equal((await httpJson(port, '/api/sessions', 'POST', { sessionId: 'work-a', title: '接口调研' })).status, 201);
    assert.equal((await httpJson(port, '/api/sessions', 'POST', { sessionId: 'work-b', title: '写周报' })).status, 201);
    await send(port, 'work-a', 'cmd-work', '先把接口列一下');

    const view = {
      panel: 'workspace', narrow: false,
      workspace: { workspaceId: 'default', scene: { parallelCount: 2, viewMode: 'parallel', slots: ['work-b', 'work-a'], focusedSessionId: 'work-a' } },
      management: null,
    };
    const body = {
      commandId: 'cmd-view', assistantSessionId: GLOBAL_ASSISTANT_SESSION_ID, contextRefs: [], view,
      text: '第二栏在做什么\n内部工具：get_current_view\n内部工具：read_session_recent {"sessionId":"work-a"}',
    };
    const accepted = await httpJson(port, '/api/assistant/turns', 'POST', body);
    assert.equal(accepted.body.terminalOutcome, 'succeeded', JSON.stringify(accepted.body));
    const page = (await httpJson(port, '/api/assistant/session')).body as AssistantSessionPageResponse;
    const reply = page.messages.at(-1)!.text;
    assert.match(reply, /- 第 2 栏：\[接口调研\]\(multivac:\/\/session\/work-a\)/u);
    const preview = JSON.parse(reply.slice(reply.indexOf('\n\n') + 2));
    assert.equal(preview.mode, 'recent-preview');
    assert.equal(preview.messages[0].role, 'user');
    assert.equal(preview.messages[0].body.text, '先把接口列一下');
    assert.equal(preview.messages[0].body.done, true);
    const tools = page.toolExecutions!.filter((tool) => tool.commandId === 'cmd-view');
    assert.deepEqual(tools.map((tool) => [tool.displayName, tool.result?.summary]), [
      ['读取当前视图', '工作区「默认工作区」· 并排 2 栏'],
      ['读取会话内容', '读取「接口调研」最近消息预览'],
    ]);
    // 工具记录只有摘要与对象，不带会话正文。
    assert.equal(JSON.stringify(tools).includes('先把接口列一下'), false);

    // 同一命令换一个视图重试：视图不属于发送内容，按重放返回原回执，不判为冲突。
    const retried = await httpJson(port, '/api/assistant/turns', 'POST', { ...body, view: { ...view, panel: 'home' } });
    assert.equal(retried.status, 200);
    assert.equal(retried.body.commandId, 'cmd-view');
    // 不合法的视图（多余字段）整体拒绝。
    const invalid = await httpJson(port, '/api/assistant/turns', 'POST', {
      ...body, commandId: 'cmd-invalid-view', view: { ...view, title: '伪造的标题' },
    });
    assert.equal(invalid.status, 400);

    // 没有带视图：如实说明拿不到。
    const withoutView = await send(port, GLOBAL_ASSISTANT_SESSION_ID, 'cmd-no-view', '这个是什么\n内部工具：get_current_view');
    assert.equal(withoutView.tools[0]!.status, 'failed');
    assert.match(withoutView.reply.text, /拿不到发起这条消息的窗口的当前视图/u);
  } finally {
    stop();
    await rm(root, { recursive: true, force: true });
  }
});

test('HTTP（Fake）：工作会话查询更新任务，重放幂等，版本与终态校验不绕过', async () => {
  const root = await mkdtemp(join(tmpdir(), 'multivac-work-task-tools-'));
  let app = await startApplication(root);
  try {
    const task = (await httpJson(app.port, '/api/tasks', 'POST', { commandId: 'task', title: '工作目标', goal: '核对真实范围' })).body.task;
    assert.equal((await httpJson(app.port, '/api/sessions', 'POST', { sessionId: 'work-task', title: '任务工作会话' })).status, 201);
    const queried = await send(app.port, 'work-task', 'query', `内部工具：list_tasks {"query":"工作目标"}\n内部工具：get_task ${JSON.stringify({ taskId: task.taskId })}\n内部工具：list_task_groups`);
    assert.equal(queried.tools.length, 3);
    assert.ok(queried.tools.every((tool) => tool.status === 'succeeded' && tool.authorization === null));
    const args = { taskId: task.taskId, revision: task.revision, patch: { title: '更新后的目标' } };
    const script = `内部工具：update_task#same-update ${JSON.stringify(args)}`;
    const updated = await send(app.port, 'work-task', 'update', script);
    assert.equal(updated.tools[0]!.status, 'succeeded');
    const latest = () => httpJson(app.port, `/api/tasks/${task.taskId}`);
    assert.equal((await latest()).body.task.title, '更新后的目标');
    assert.equal((await latest()).body.task.status, 'idle');
    const replay = await send(app.port, 'work-task', 'replay', script);
    assert.match(JSON.stringify(replay.reply), /任务属性已保存/);
    assert.equal((await latest()).body.task.revision, task.revision + 1);
    const stale = await send(app.port, 'work-task', 'stale', `内部工具：update_task ${JSON.stringify(args)}`);
    assert.equal(stale.tools[0]!.status, 'failed');
    for (const name of ['control_task', 'delete_task', 'respond_task_request', 'create_task', 'list_workspaces']) {
      const denied = await send(app.port, 'work-task', `deny-${name}`, `内部工具：${name} {}`);
      assert.equal(denied.tools[0]!.status, 'failed');
    }
    app.stop();
    app = await startApplication(root);
    const restored = await send(app.port, 'work-task', 'restored', script);
    assert.match(JSON.stringify(restored.reply), /任务属性已保存/);
    const current = (await latest()).body.task;
    assert.equal(current.revision, task.revision + 1);
    assert.equal((await httpJson(app.port, `/api/tasks/${task.taskId}/control`, 'POST', { commandId: 'cancel', revision: current.revision, action: 'cancel' })).status, 200);
    const ended = (await latest()).body.task;
    const terminal = await send(app.port, 'work-task', 'terminal', `内部工具：update_task ${JSON.stringify({ ...args, revision: ended.revision })}`);
    assert.equal(terminal.tools[0]!.status, 'failed');
    assert.equal((await latest()).body.task.title, '更新后的目标');
  } finally { app.stop(); await rm(root, { recursive: true, force: true }); }
});

test('HTTP（Fake）：工作会话通过完成工具写回状态，服务端绑定来源会话并保留人工验收', async () => {
  const root = await mkdtemp(join(tmpdir(), 'multivac-complete-tool-'));
  const app = await startApplication(root);
  try {
    await httpJson(app.port, '/api/sessions', 'POST', { sessionId: 'work-completion', title: '完成工作的会话' });
    for (const acceptance of [false, true]) {
      const task = (await httpJson(app.port, '/api/tasks', 'POST', { commandId: `create-${acceptance}`, title: '工作目标', goal: '核对结果', acceptance })).body.task;
      const args = { taskId: task.taskId, revision: task.revision, summary: '已核对全部引用，报告位于 report.md。' };
      const forged = await send(app.port, 'work-completion', `forged-${acceptance}`, `内部工具：complete_task ${JSON.stringify({ ...args, sessionId: 'other-session' })}`);
      assert.equal(forged.tools[0]!.status, 'failed');
      const result = await send(app.port, 'work-completion', `complete-${acceptance}`, `内部工具：complete_task ${JSON.stringify(args)}`);
      assert.equal(result.tools[0]!.status, 'succeeded');
      const detail = (await httpJson(app.port, `/api/tasks/${task.taskId}`)).body;
      assert.equal(detail.task.status, acceptance ? 'review' : 'done');
      assert.equal(detail.task.completionReport.sessionId, 'work-completion');
      assert.equal(detail.task.completionReport.summary, args.summary);
      assert.equal(detail.runs.length, 0);
      assert.equal(detail.requests.length, acceptance ? 1 : 0);
    }
  } finally { app.stop(); await rm(root, { recursive: true, force: true }); }
});
