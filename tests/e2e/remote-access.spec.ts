import { expect, type Page } from '@playwright/test';
import type { AssistantSessionPageResponse } from '@multivac/contracts';
import { test } from '../../apps/web/tests/device-browser.js';

test.use({ trace: 'off' });
const navigation = (page: Page) => page.getByRole('navigation', { name: '主导航' });
const draft = (page: Page) => page.getByLabel('发送消息给 Multivac');

function observe(page: Page) {
  const paths: string[] = [], errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (path.startsWith('/api/')) paths.push(path);
  });
  page.on('response', response => {
    if (response.status() === 403) errors.push(`403 ${new URL(response.url()).pathname}`);
  });
  return { paths, errors, check() {
    expect(paths.filter(path => !/^\/api\/(?:access$|events$|speech\/status$|assistant\/(?!proposals)|sessions(?:$|\/global-coordinator\/)|tasks$|inbox(?:$|\/)|daily(?:$|\/))/.test(path))).toEqual([]);
    expect(errors).toEqual([]);
  } };
}

test('普通远程浏览器无登录表单，即使带有效设备 Cookie 也不挂业务界面', async ({ page, instance }) => {
  const observed = observe(page);
  for (const kind of ['remote', 'device']) {
    if (kind === 'device') await instance.ticket(page);
    const identity = page.waitForResponse(r => new URL(r.url()).pathname === '/api/access');
    await page.goto(instance.remote);
    expect(await (await identity).json()).toEqual(kind === 'remote'
      ? { kind, authenticated: false, remoteEnabled: true } : { kind, authenticated: true });
    await expect(page.getByText(/已配对的安卓\s*APP/i)).toBeVisible();
    await expect(page.locator('input[type=password]')).toHaveCount(0);
    await expect(page.getByRole('button', { name: '登录', exact: true })).toHaveCount(0);
    await expect(draft(page)).toHaveCount(0);
    await expect(navigation(page)).toHaveCount(0);
    expect(observed.paths.every(path => path === '/api/access')).toBe(true);
  }
  observed.check();
});

test('390px 设备入口：历史、普通斜杠、流式发送与停止，不初始化管理功能', async ({ page, request, instance }) => {
  const observed = observe(page);
  await page.addInitScript(() => Object.defineProperty(crypto, 'randomUUID', { configurable: true, value: undefined }));
  await instance.connect(page);
  await expect(page.getByRole('button', { name: '选择 Skill', exact: true })).toHaveCount(0);
  await draft(page).fill('/'); await expect(draft(page)).toHaveValue('/');
  await expect(page.locator('.skill-picker-menu')).toHaveCount(0);
  await page.reload(); await expect(draft(page)).toBeEditable();
  await expect(page.getByRole('complementary', { name: '管理导航' })).toHaveCount(0);
  await expect(page.locator('.workspace-page')).toHaveCount(0);
  await expect(navigation(page).getByRole('button')).toHaveCount(3);
  for (const name of ['Multivac', '日常', 'Inbox']) await expect(navigation(page).getByRole('button', { name, exact: true })).toBeVisible();
  const control = `${instance.local}/api/__e2e/assistant/prompt-completion`;
  expect((await request.post(`${control}/arm-streaming`, { data: { terminalHistory: 'persist' } })).ok()).toBe(true);
  try {
    await draft(page).fill('手机远程流式停止'); await page.getByRole('button', { name: '发送', exact: true }).click();
    expect((await request.get(`${control}/entered`)).ok()).toBe(true);
    const snapshot = await (await request.get(`${instance.local}/api/assistant/session`)).json() as AssistantSessionPageResponse;
    const stream = snapshot.streamingMessages![0]!;
    await expect(page.locator('article.chat-row.assistant').filter({ hasText: stream.text })).toBeVisible();
    await page.getByRole('button', { name: '停止运行' }).click();
    await request.post(`${control}/release`);
    await expect(page.getByRole('button', { name: /停止运行|正在停止/ })).toHaveCount(0);
    await page.reload();
    await expect(page.locator('article.chat-row').filter({ hasText: '手机远程流式停止' }).first()).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    observed.check();
  } finally { await request.post(`${control}/release`); }
});

test.describe('设备设置与草稿', () => {
  test.use({ hasTouch: true });
  for (const width of [320, 390]) test(`${width}px 触控打开设置，重签后恢复未发送草稿`, async ({ page, instance }) => {
    const sends: string[] = [];
    page.on('request', r => { if (r.method() === 'POST' && new URL(r.url()).pathname === '/api/assistant/turns') sends.push(r.method()); });
    await instance.connect(page, width);
    await draft(page).fill('失效时尚未发出的草稿');
    await page.getByRole('button', { name: /设置/ }).first().tap();
    const unpair = page.getByRole('button', { name: /清除本机登录和草稿/ });
    // 唯一确认框由原生插件展示；桥接返回前入口保持禁用。
    await expect(unpair).toBeVisible();
    const box = await unpair.boundingBox();
    expect(box!.height).toBeGreaterThanOrEqual(44);
    expect(box!.x + box!.width).toBeLessThanOrEqual(width);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await unpair.focus(); await expect(unpair).toBeFocused();
    await unpair.press('Enter');
    await expect(unpair).toBeDisabled();
    await page.evaluate(() => window.dispatchEvent(new CustomEvent('native-unpair-result', { detail: 'OFFLINE' })));
    await expect(unpair).toBeEnabled();
    await expect(page.getByText(/未解除配对|解除配对失败/)).toBeVisible();
    await unpair.tap(); await expect(unpair).toBeDisabled();
    await page.evaluate(() => window.dispatchEvent(new CustomEvent('native-unpair-result', { detail: 'INTERRUPTED' })));
    await expect(unpair).toBeEnabled();
    const status = await page.evaluate(async () => (await fetch('/api/access/logout', { method: 'POST' })).status);
    expect(status).toBe(200);
    await page.evaluate(() => window.dispatchEvent(new Event('multivac.access-check')));
    await expect.poll(() => page.evaluate(async () => (await (await fetch('/api/access')).json()).kind), { timeout: 12000 }).toBe('device');
    await page.reload();
    await expect(draft(page)).toHaveValue('失效时尚未发出的草稿');
    expect(sends).toEqual([]);
  });
});

test('设备目录授权可拒绝，不能记住许可或初始化工作区', async ({ page, instance }) => {
  const observed = observe(page);
  await instance.connect(page);
  await draft(page).fill('越界读取场景'); await page.getByRole('button', { name: '发送', exact: true }).click();
  const card = page.locator('.authorization-card.pending').last(); await expect(card).toBeVisible();
  await expect(card.getByRole('button', { name: '仅允许这一次' })).toBeEnabled();
  await expect(card.getByRole('button', { name: /当前项目|当前会话|始终允许/ })).toHaveCount(0);
  await card.getByRole('button', { name: '拒绝', exact: true }).click();
  await expect(page.locator('.authorization-card').last()).toContainText('拒绝');
  observed.check();
});

test('360px 任务指令填入草稿不自动发送，设备不能确认权限提议', async ({ page, request, instance }) => {
  await instance.connect(page, 360);
  let sends = 0;
  page.on('request', r => { if (new URL(r.url()).pathname === '/api/assistant/turns' && r.method() === 'POST') sends++; });
  const title = '移动端整理任务', goal = '整理选定摘要';
  await draft(page).fill(`内部工具：create_task ${JSON.stringify({ title, goal })}`);
  await expect(draft(page)).toHaveValue(/create_task/); expect(sends).toBe(0);
  await page.getByRole('button', { name: '发送', exact: true }).click();
  const tasks = async () => (await (await request.get(`${instance.local}/api/tasks?query=${encodeURIComponent(title)}`)).json()).tasks;
  await expect.poll(async () => (await tasks()).length).toBe(1);
  const [task] = await tasks(); expect(task.status).toBe('idle');
  await expect(page.locator('.proposal-card.pending')).toHaveCount(0);
  await draft(page).fill(`内部工具：get_task ${JSON.stringify({ taskId: task.taskId })}\n内部工具：control_task ${JSON.stringify({ taskId: task.taskId, revision: task.revision, action: 'start' })}`);
  expect(sends).toBe(1);
  await expect(page.getByRole('button', { name: '停止运行' })).toHaveCount(0);
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect.poll(async () => (await (await request.get(`${instance.local}/api/tasks/${task.taskId}`)).json()).runs?.length).toBe(1);
  await expect(page.locator('.markdown-body').filter({ hasText: title }).last()).toBeVisible();
});

test('360px 模拟键盘缩小可视视口，回到前台续流并重读 Inbox', async ({ page, instance }) => {
  const initialStream = page.waitForRequest(r => new URL(r.url()).pathname === '/api/events');
  await instance.connect(page, 360); await initialStream;
  await page.setViewportSize({ width: 360, height: 800 });
  const composer = draft(page);
  await draft(page).focus();
  // Android 原生 Insets 直接缩小 WebView；此时布局与可视视口同时变矮。
  await page.setViewportSize({ width: 360, height: 490 });
  await expect(navigation(page)).toBeHidden();
  await expect(composer).toBeInViewport();
  await page.setViewportSize({ width: 360, height: 800 });
  await expect(navigation(page)).toBeVisible();
  await page.evaluate(() => {
    const viewport = window.visualViewport!;
    Object.defineProperty(viewport, 'height', { configurable: true, value: 490 });
    viewport.dispatchEvent(new Event('resize'));
  });
  await expect(navigation(page)).toBeHidden();
  await expect.poll(async () => {
    const bounds = await composer.boundingBox();
    return bounds ? bounds.y + bounds.height : Infinity;
  }).toBeLessThanOrEqual(490);
  await page.evaluate(() => {
    Reflect.deleteProperty(window.visualViewport!, 'height');
    window.visualViewport!.dispatchEvent(new Event('resize'));
  });
  await expect(navigation(page)).toBeVisible();
  const continued = page.waitForRequest(r => new URL(r.url()).pathname === '/api/events');
  const inbox = page.waitForResponse(r => new URL(r.url()).pathname === '/api/inbox' && r.ok());
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  expect(new URL((await continued).url()).searchParams.get('after')).toMatch(/^\d+$/u);
  await inbox;
});
