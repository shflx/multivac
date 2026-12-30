import { randomUUID } from 'node:crypto';
import { expect, type APIRequestContext, type Page } from '@playwright/test';
import type { MobileEvent } from '@multivac/contracts';
import sharp from 'sharp';
import { test } from '../../apps/web/tests/device-browser.js';
import { openEventStream } from '../../apps/server/tests/fixtures/sse-client.js';

// 不记录带票据的网络跟踪。截图只取设备业务界面，不保存配对码。
test.use({ trace: 'off' });
test.describe.configure({ timeout: 90_000 });
const nav = (page: Page) => page.getByRole('navigation', { name: '主导航' });
const button = (page: Page, name: string | RegExp) => page.getByRole('button', { name, exact: typeof name === 'string' });
const back = (page: Page) => button(page, '返回').click();
const shot = async (page: Page, state: string) => {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: `.local/reports/mobile-app-redesign/${state}-${page.viewportSize()!.width}.png`, animations: 'disabled' });
};
function desktop(request: APIRequestContext, local: string) {
  return async (path: string, data?: unknown, method = data === undefined ? 'GET' : 'POST') => {
    const response = await request.fetch(`${local}/api/${path}`, { method, data, headers: { origin: local } });
    expect(response.ok(), `${method} ${path}: ${response.status()}`).toBe(true);
    return response.json();
  };
}
function watch(page: Page) {
  const errors: string[] = [], writes: string[] = [];
  page.on('response', res => { if (res.status() === 403) errors.push(new URL(res.url()).pathname); });
  page.on('request', req => { if (req.method() !== 'GET') writes.push(new URL(req.url()).pathname); });
  return { errors, writes };
}
async function tabs(page: Page, enabled: boolean) {
  await button(page, '设置').click();
  for (const name of ['会话', '任务']) {
    const toggle = page.getByRole('switch', { name: `${name}放到底栏` });
    await expect(toggle).toHaveAttribute('aria-checked', String(!enabled));
    await toggle.click();
  }
  await back(page);
  await expect(nav(page).getByRole('button')).toHaveText(enabled ? ['Multivac', '会话', '任务', '日常', 'Inbox'] : ['Multivac', '日常', 'Inbox']);
}
async function native(page: Page, event: MobileEvent) {
  await page.evaluate(detail => { window.dispatchEvent(new CustomEvent('native-event', { detail })); }, event);
}

for (const width of [360, 390]) {
  test(`${width} 工作会话隔离、排队停止、授权竞争与只读执行过程`, async ({ instance, request, page }) => {
    const api = desktop(request, instance.local), observed = watch(page);
    const a = randomUUID(), b = randomUUID();
    await api('sessions', { sessionId: a, title: '工作甲' });
    await api('sessions', { sessionId: b, title: '工作乙' });
    const { task } = await api('tasks', { commandId: randomUUID(), title: '过程核对', goal: '只读查看运行过程' });
    const archived = randomUUID(), sentinel = `归档私有-${randomUUID()}`;
    await api('sessions', { sessionId: archived, title: '不可见的归档会话' });
    await api(`sessions/${archived}/turns`, { assistantSessionId: archived, commandId: randomUUID(), text: sentinel, contextRefs: [] });
    expect(JSON.stringify(await api(`sessions/${archived}/session`))).toContain(sentinel);
    await api(`sessions/${archived}/archive`, {});
    await instance.connect(page, width);
    await expect(nav(page).getByRole('button')).toHaveCount(3);
    await tabs(page, true); await shot(page, 'nav');
    const model = button(page, /^当前模型：/);
    const before = await model.getAttribute('aria-label');
    await model.click();
    const choice = page.getByRole('dialog').locator('button[aria-pressed=false]:enabled').first();
    await expect(choice).toBeVisible(); await shot(page, 'model');
    const applied = page.waitForResponse(r => r.url().endsWith('/api/assistant/model-selection/model'));
    await choice.click(); expect((await applied).ok()).toBe(true);
    await expect(model).not.toHaveAttribute('aria-label', before!);
    await button(page, '会话').click(); await button(page, /工作乙/).click();
    const draft = page.getByRole('textbox');
    await draft.fill('只留在乙的草稿'); await back(page); await button(page, /工作甲/).click();
    await expect(draft).toHaveValue(''); await expect(model).toHaveCount(0);
    await draft.fill('甲：越界读取场景'); await button(page, '发送').click();
    const once = button(page, '仅允许这一次');
    await expect(once).toBeEnabled({ timeout: 10000 });
    await draft.fill('排队但不自动重发'); await button(page, '排队发送').click();
    await expect(page.locator('.device-chat-queue').filter({ hasText: '排队但不自动重发' })).toBeVisible();
    await draft.fill('一\n二\n三\n四\n五');
    await page.evaluate(() => {
      Object.defineProperty(window.visualViewport!, 'height', { configurable: true, value: 490 });
      window.visualViewport!.dispatchEvent(new Event('resize'));
    });
    await expect(nav(page)).toBeHidden();
    await shot(page, 'in-run');
    const body = await page.locator('.device-page:visible .device-chat-body').boundingBox();
    expect(body!.height, `${width}px 下正文高度`).toBeGreaterThanOrEqual(130);
    await page.evaluate(() => {
      Reflect.deleteProperty(window.visualViewport!, 'height');
      window.visualViewport!.dispatchEvent(new Event('resize'));
    });
    await expect(page.locator('.device-shell')).not.toHaveAttribute('data-mobile-keyboard');
    await draft.fill(''); await button(page, '停止运行').click();
    await expect(button(page, /停止运行|正在停止/)).toHaveCount(0);
    await expect(page.locator('.device-chat-queue').filter({ hasText: '排队但不自动重发' })).toBeVisible();
    await back(page); await button(page, /工作乙/).click();
    await expect(draft).toHaveValue('只留在乙的草稿');
    await draft.fill('乙：越界读取场景'); await button(page, '发送').click();
    await expect(once).toBeEnabled({ timeout: 10000 }); await shot(page, 's-auth');
    const item = (await api('inbox')).items.find((i: { sessionId: string; status: string }) => i.sessionId === b && i.status === 'pending');
    expect(item).toBeTruthy();
    const decision = `/api/inbox/${encodeURIComponent(item.id)}/decision`;
    // APIRequestContext 不使用 Chromium 的解析规则；仅将 TCP 发往回环，保留真实票与同源头。
    const device = request, headers = { origin: instance.remote, host: new URL(instance.remote).host,
      cookie: (await page.context().cookies(instance.remote)).map(c => `${c.name}=${c.value}`).join('; ') };
    // 用已归档的真实正文作哨兵；必须先等到可见会话的正例，避免空回放误通过。
    const until = (await api(`sessions/${a}/session`)).eventCursor;
    const gap = await device.get(`${instance.local}/api/sessions/${a}/events?after=0&until=${until}`, { headers });
    expect(gap.ok()).toBe(true);
    const events = (await gap.json()).events;
    expect(events.length).toBeGreaterThan(0); expect(JSON.stringify(events)).not.toContain(sentinel);
    for (let connection = 0; connection < 2; connection++) {
      const stream = openEventStream(Number(new URL(instance.remote).port), '/api/events?after=0', headers);
      try {
        expect((await stream.response).status).toBe(200);
        await stream.waitFor(messages => messages.some(frame => frame.data.assistantSessionId === b));
        expect(JSON.stringify(stream.messages)).not.toContain(sentinel);
        expect(stream.messages.some(frame => frame.data.assistantSessionId === archived)).toBe(false);
      } finally { stream.close(); }
    }
    // 独立请求客户端共用真实设备 Cookie，拒绝探测不混入页面的 403 统计。
    for (const scope of ['session', 'project']) {
      expect((await device.post(instance.local + decision, { headers, data: { commandId: randomUUID(), revision: item.revision, decision: scope } })).status()).toBe(403);
    }
    for (const patch of [{ answer: 'session' }, { effects: ['read'] }, { options: { remember: true } }]) {
      const response = await device.post(instance.local + decision, { headers, data: { commandId: randomUUID(), revision: item.revision, decision: 'once', ...patch } });
      expect(response.status()).toBe('options' in patch ? 400 : 403);
    }
    const resolved = page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith('/decision'));
    const [mobile, computer] = await Promise.all([resolved,
      request.post(instance.local + decision, { headers: { origin: instance.local }, data: { commandId: randomUUID(), revision: item.revision, decision: 'deny' } }), once.click()]);
    expect([mobile.status(), computer.status()].sort()).toEqual([200, 409]);
    const terminal = (await api(`inbox/${encodeURIComponent(item.id)}`)).item;
    expect(terminal.status).toBe('answered');
    expect(terminal.authorization.status).toBe(mobile.ok() ? 'approved' : 'denied');
    expect((await api('authorization-grants')).grants).toEqual([]);
    expect(observed.writes.filter(p => p === `/api/sessions/${a}/turns`)).toHaveLength(1);
    await back(page); await button(page, '任务').click(); await button(page, /过程核对/).click();
    await button(page, '启动任务').click(); await button(page, /查看执行过程/).click({ timeout: 15000 });
    const run = page.getByRole('region', { name: '任务过程', exact: true });
    await expect(run).toBeVisible(); await expect(run.getByRole('textbox')).toHaveCount(0);
    await expect(run.getByRole('button', { name: /发送|停止|模型/ })).toHaveCount(0);
    const runId = (await api(`tasks/${task.taskId}`)).runs[0].sessionId;
    expect(observed.writes.some(p => p.startsWith(`/api/sessions/${runId}/`))).toBe(false);
    for (const path of ['terminals', 'assistant/proposals', `sessions/${a}/files`, `sessions/${a}/git`, `sessions/${runId}/page-state`]) {
      expect((await device.get(`${instance.local}/api/${path}`, { headers })).status(), path).toBe(403);
    }
    for (const [path, data] of [[`sessions/${a}/turns`, { assistantSessionId: b, commandId: randomUUID(), text: '串会话', contextRefs: [] }],
      [`tasks/${task.taskId}/control`, { action: 'cancel', revision: task.revision, commandId: randomUUID() }]] as const) {
      expect((await device.post(`${instance.local}/api/${path}`, { headers, data })).status()).toBe(403);
    }
    expect(observed.errors).toEqual([]);
  });

  test(`${width} 日常图片和说明转换，丢包后仍只有一个任务，核对进展与验收`, async ({ page, request, instance }) => {
    const api = desktop(request, instance.local), observed = watch(page);
    const title = '核对照片来源';
    const image = await sharp({ create: { width: 24, height: 16, channels: 3, background: '#51ae82' } }).png().toBuffer();
    const uploaded = await api('daily/images', { name: '来源.png', data: image.toString('base64') });
    const date = await page.evaluate(() => new Date().toLocaleDateString('sv-SE'));
    const { items } = await api('daily', { kind: 'create', commandId: randomUUID(), items: [{ title, projectId: null, date, time: null, deadline: null,
      important: true, source: { label: '原话', quote: '保留来源日期' }, images: [uploaded] }] });
    await instance.connect(page, width); await tabs(page, true); await tabs(page, false);
    await button(page, '日常').click(); await page.locator('.dt-daily-open').filter({ hasText: title }).click(); await button(page, /转为任务/).click();
    await page.getByLabel('说明（可选）').fill('补充照片拍摄地点');
    const cdp = await page.context().newCDPSession(page);
    // 360 截断真实创建回包，390 在真实开始请求离开浏览器前断开。均不构造业务响应。
    const lostCreate = width === 360;
    await cdp.send('Fetch.enable', { patterns: [lostCreate ? { urlPattern: '*/api/daily/convert', requestStage: 'Response' }
      : { urlPattern: '*/api/tasks/*/control', requestStage: 'Request' }] });
    let dropped = 0;
    cdp.on('Fetch.requestPaused', event => {
      if (!lostCreate || event.responseStatusCode === 200) dropped++;
      void cdp.send('Fetch.failRequest', { requestId: event.requestId, errorReason: 'ConnectionReset' });
    });
    await button(page, '创建并启动').click();
    await expect(page.getByText('任务已创建，启动结果未确认')).toBeVisible(); await shot(page, 'convert-fail');
    await cdp.detach(); expect(dropped).toBe(1);
    const tasks = async () => (await api('tasks')).tasks;
    const created = await tasks(); expect(created).toHaveLength(1);
    let [task] = created; expect(task.status).toBe('idle'); expect(task.goal).toContain('补充照片拍摄地点');
    const path = `tasks/${task.taskId}`;
    expect((await api(`${path}/attachments`)).attachments).toHaveLength(1);
    await button(page, '查看任务').click(); await expect(page.getByRole('heading', { name: title })).toBeVisible();
    await button(page, /来自日常/).click(); await expect(button(page, /转为任务/)).toHaveCount(0);
    for (let i = 0; i < 105; i++) {
      const patch = i % 2 ? { scope: `范围 ${i}` } : { acceptanceCriteria: `标准 ${i}` };
      task = (await api(path, { commandId: randomUUID(), revision: task.revision, patch: { ...patch, acceptance: true } }, 'PATCH')).task;
    }
    await button(page, /查看任务/).click();
    const earlier = button(page, '更早的进展'); await expect(earlier).toBeVisible();
    const count = await page.getByRole('listitem').count(); await earlier.click();
    await expect.poll(() => page.getByRole('listitem').count()).toBeGreaterThan(count);
    const controlTask = async (name: string, action: 'start' | 'pause' | 'resume') => {
      // 等详情显示执行中的新版本，不以排队时的旧版本暂停。
      if (action === 'pause') await expect(page.locator('.dt-meta .dt-tag:visible')).toHaveText('执行中', { timeout: 15000 });
      const submit = async () => {
        const control = page.waitForResponse(r => r.url().endsWith(`/api/${path}/control`) && r.request().method() === 'POST');
        await button(page, name).click({ timeout: 15000 }); return control;
      };
      let reply = await submit();
      if (action === 'pause' && reply.status() === 409) {
        // 运行初始化更新版本后，确认界面已重读，再由用户明确点击一次。
        const stale = reply.request().postDataJSON();
        expect(stale.action).toBe(action);
        await expect(page.getByText('任务状态已变化，请核对后再操作。')).toBeVisible();
        await expect.poll(async () => (await api(path)).task.revision).toBeGreaterThan(stale.revision);
        reply = await submit();
        expect(reply.request().postDataJSON().revision).toBeGreaterThan(stale.revision);
      }
      expect(reply.ok(), `${action}: ${reply.status()}`).toBe(true); expect(reply.request().postDataJSON()).toMatchObject({ action, revision: expect.any(Number) });
    };
    // 暂停回执要等模型停止。先等暂停意图落库，再放行模拟模型，避免依赖手机端刷新速度。
    const completion = '__e2e/assistant/prompt-completion';
    await api(`${completion}/arm`, {});
    try {
      await controlTask('启动任务', 'start');
      await api(`${completion}/entered`);
      await Promise.all([
        controlTask('暂停', 'pause'),
        expect.poll(async () => (await api(path)).runs[0]?.stopIntent, { timeout: 20000 }).toBe('pause')
          .then(() => api(`${completion}/release`, {})),
      ]);
    } catch (error) {
      await api(`${completion}/release`, {});
      throw error;
    }
    await expect.poll(async () => (await api(path)).task.status).toBe('paused');
    await controlTask('继续', 'resume');
    await expect.poll(async () => (await api(path)).runs[0]?.status, { timeout: 20000 }).toBe('settled');
    const settled = (await api(path)).task;
    await api(`${path}/artifacts`, { revision: settled.revision, commandId: randomUUID(), runId: settled.currentRunId, title: '来源报告', text: '固定成果正文 7391' });
    await button(page, /来源报告/).click({ timeout: 15000 }); await expect(page.getByText(/固定成果正文 7391/).first()).toBeVisible();
    await back(page); await expect(button(page, '接受成果')).toHaveCount(0); await shot(page, 't-review');
    await button(page, '去验收').click(); await expect(button(page, '接受成果')).toBeEnabled();
    await button(page, /^任务.*核对照片来源/).click();
    await expect(page.getByRole('heading', { name: title })).toBeVisible();
    await expect(nav(page)).toBeHidden();
    await button(page, '去验收').click(); await expect(button(page, '接受成果')).toBeEnabled();
    const item = (await api('inbox')).items.find((i: { taskId: string }) => i.taskId === task.taskId);
    await api(`inbox/${encodeURIComponent(item.id)}/decision`, { commandId: randomUUID(), revision: item.revision, decision: 'accept' });
    await expect(button(page, '接受成果')).toHaveCount(0, { timeout: 15000 });
    expect((await api(path)).task.status).toBe('done'); expect(await tasks()).toHaveLength(1);
    expect(observed.writes.filter(p => p.endsWith('/convert'))).toHaveLength(1);
    expect(observed.writes.filter(p => p.endsWith('/decision'))).toHaveLength(0);
    expect((await api(`daily/task-links?ids=${items[0].id}`)).links).toEqual([{ itemId: items[0].id, taskId: task.taskId }]);
    expect(observed.errors).toEqual([]);
  });

  test(`${width} 断网草稿、重签断流、通知去重和重启轮换`, async ({ instance, page, context, request }) => {
    const api = desktop(request, instance.local), observed = watch(page);
    await instance.connect(page, width);
    const draft = page.getByLabel('发送消息给 Multivac');
    await draft.fill('这条只发送一次'); await button(page, '发送').click();
    await expect(button(page, '停止运行')).toBeVisible(); await expect(button(page, '停止运行')).toHaveCount(0);
    await context.setOffline(true);
    await expect(page.getByText('未连接，正在自动重试')).toBeVisible();
    const checkpoint = observed.writes.length;
    await draft.fill('断网保留草稿'); await expect(button(page, '发送')).toBeDisabled();
    await expect(page.getByText('这条只发送一次', { exact: true }).first()).toBeVisible();
    await shot(page, 'offline'); expect(observed.writes.slice(checkpoint)).toEqual([]);
    const { host, port } = new URL(instance.remote);
    const cookie = (await context.cookies(instance.remote)).map(c => `${c.name}=${c.value}`).join('; ');
    const old = openEventStream(Number(port), '/api/events?after=0', { host, origin: instance.remote, cookie });
    try {
      expect((await old.response).status).toBe(200); await instance.ticket(page); await old.waitForEnd();
    } finally { old.close(); }
    const read = page.waitForResponse(r => r.url().includes('/api/inbox') && r.ok());
    await context.setOffline(false); await native(page, { kind: 'connected' }); await read;
    await expect(button(page, '发送')).toBeEnabled({ timeout: 15000 }); await expect(draft).toHaveValue('断网保留草稿');
    expect(observed.writes.filter(p => p.endsWith('/turns'))).toHaveLength(1);
    const calls: string[] = [];
    await page.exposeFunction('recordNative', (value: string) => calls.push(value));
    await page.evaluate(() => window.addEventListener('native-call', event => {
      const { name, eventId } = (event as CustomEvent).detail;
      void Reflect.get(window, 'recordNative')(eventId ?? name);
    }));
    const jump = { eventId: randomUUID(), target: { kind: 'reminder' as const, notificationId: randomUUID() } };
    await native(page, { kind: 'open', jump }); await native(page, { kind: 'open', jump });
    await expect(page.getByText('这项请求已不存在')).toBeVisible(); await native(page, { kind: 'back' });
    await expect(page.getByText('全部处理完毕')).toBeVisible();
    await native(page, { kind: 'back' }); await expect(draft).toBeVisible();
    const count = randomUUID(); await native(page, { kind: 'open', jump: { eventId: count, target: { kind: 'inbox' } } });
    await expect(page.getByText('全部处理完毕')).toBeVisible(); await native(page, { kind: 'back' });
    await expect(draft).toBeVisible(); await native(page, { kind: 'back' });
    await expect.poll(() => calls).toEqual([jump.eventId, count, 'background']);
    expect((await api('access')).kind).toBe('local'); expect(observed.errors).toEqual([]);
    await page.goto('about:blank');
    instance.remoteEnabled(false); await expect(instance.ticket(page)).rejects.toThrow(/challenge: 403/);
    instance.remoteEnabled(true); await instance.ticket(page);
    await instance.restart(false); await instance.ticket(page);
    await instance.restart(true); await expect(instance.ticket(page)).rejects.toThrow(/challenge: 401/);
  });
}
