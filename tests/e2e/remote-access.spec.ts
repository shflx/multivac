import { expect, test, type Page } from '@playwright/test';
import type { AssistantSessionPageResponse } from '@multivac/contracts';
import { fakeApiRoot, resetE2eState } from './test-state.js';

// 此组隔离验证精简React树，身份/登录响应由浏览器路由替身提供；
// 鉴权、真实cookie及服务端过滤另由remote-access-http.test.ts验证，不能混为真实远程网络验收。
async function remoteIdentity(page: Page) {
  let authenticated = false;
  await page.route('**/api/access', route => route.fulfill({ json: { kind: 'remote', authenticated, loginEnabled: true } }));
  await page.route('**/api/access/login', route => {
    if (route.request().postDataJSON()?.token !== 'browser-fixture-token') return route.fulfill({ status: 401, json: { error: { code: 'LOGIN_FAILED', message: '错误token' } } });
    authenticated = true; return route.fulfill({ json: { ok: true } });
  });
  await page.route('**/api/access/logout', route => { authenticated = false; return route.fulfill({ json: { ok: true } }); });
  return { expire: () => { authenticated = false; } };
}
async function login(page: Page) {
  await page.getByLabel('访问 token').fill('browser-fixture-token');
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await expect(page.getByLabel('Multivac 草稿')).toBeEditable();
}
function allowedClientPath(path: string): boolean {
  return path === '/api/speech/status' || path === '/api/access' || path.startsWith('/api/access/') || path === '/api/events' || path === '/api/inbox' || path.startsWith('/api/inbox/') || path.startsWith('/api/assistant/') || path.startsWith('/api/sessions/global-coordinator/images');
}

test.beforeEach(async ({ request }) => {
  await resetE2eState(request);
  const state = await (await request.get(`${fakeApiRoot}/api/assistant/page-state`)).json() as { revision: number };
  await request.put(`${fakeApiRoot}/api/assistant/page-state`, { data: { draft: '', anchorEntryId: null, anchorOffsetPx: 0, quote: null, revision: state.revision } });
});

test('390px手机精简入口：错误token、历史、发送流式、停止、退出，无范围外初始化', async ({ page, request }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const paths: string[] = []; const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', req => { const path = new URL(req.url()).pathname; if (path.startsWith('/api/')) paths.push(path); });
  // 同时模拟LAN HTTP没有randomUUID，getRandomValues仍由真实浏览器实现。
  await page.addInitScript(() => Object.defineProperty(crypto, 'randomUUID', { configurable: true, value: undefined }));
  await remoteIdentity(page); await page.goto('/');
  await expect(page.getByRole('heading', { name: '连接 Multivac' })).toBeVisible();
  expect(paths.every(path => path === '/api/access')).toBe(true);
  await page.getByLabel('访问 token').fill('wrong'); await page.getByRole('button', { name: '登录', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('访问 token 不正确'); await expect(page.getByLabel('访问 token')).toHaveValue('');
  await login(page); await expect(page.locator('article.chat-row').first()).toBeVisible();
  // 已登录的远程入口不挂工作台，也不初始化本机 Skill 目录或拦截普通斜杠输入。
  await expect(page.getByRole('button', { name: '选择 Skill', exact: true })).toHaveCount(0);
  await page.getByLabel('Multivac 草稿').fill('/');
  await expect(page.getByLabel('Multivac 草稿')).toHaveValue('/');
  await expect(page.locator('.skill-picker-menu')).toHaveCount(0);
  await page.reload();
  await expect(page.getByLabel('Multivac 草稿')).toBeEditable();
  await expect(page.getByRole('button', { name: '选择 Skill', exact: true })).toHaveCount(0);
  await expect(page.getByRole('complementary', { name: '管理导航' })).toHaveCount(0);
  await expect(page.locator('.workspace-page')).toHaveCount(0);
  const mobileNav = page.getByRole('navigation', { name: '手机导航' });
  await expect(mobileNav.getByRole('button')).toHaveCount(3);
  await expect(mobileNav.getByRole('button', { name: '日常', exact: true })).toHaveCount(0);
  await expect(mobileNav.getByRole('button', { name: /^Inbox/ })).toBeVisible();
  await expect(page.locator('.remote-header')).toHaveCount(0);
  expect((await request.post(`${fakeApiRoot}/api/__e2e/assistant/prompt-completion/arm-streaming`, { data: { terminalHistory: 'persist' } })).ok()).toBe(true);
  try {
    await page.getByLabel('Multivac 草稿').fill('手机远程流式停止'); await page.getByLabel('发送消息').click();
    expect((await request.get(`${fakeApiRoot}/api/__e2e/assistant/prompt-completion/entered`)).ok()).toBe(true);
    const snapshot = await (await request.get(`${fakeApiRoot}/api/assistant/session`)).json() as AssistantSessionPageResponse;
    const stream = snapshot.streamingMessages![0]!;
    await expect(page.locator('article.chat-row.assistant').filter({ hasText: stream.text })).toBeVisible();
    await page.getByRole('button', { name: '取消当前处理' }).click();
    await request.post(`${fakeApiRoot}/api/__e2e/assistant/prompt-completion/release`);
    await expect(page.getByRole('button', { name: '取消当前处理' })).toHaveCount(0);
    await mobileNav.getByRole('button', { name: '设置', exact: true }).click();
    await page.getByRole('button', { name: '退出登录' }).click(); await expect(page.getByLabel('访问 token')).toBeVisible();
    expect(paths.filter(path => !allowedClientPath(path))).toEqual([]); expect(errors).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  } finally { await request.post(`${fakeApiRoot}/api/__e2e/assistant/prompt-completion/release`); }
});

test.describe('手机设置页退出远程访问', () => {
  test.use({ hasTouch: true });

  for (const width of [320, 390]) {
    test(`${width}px下触控退出并重登，保留未发送草稿`, async ({ page }) => {
      await page.setViewportSize({ width, height: 844 });
      await remoteIdentity(page); await page.goto('/'); await login(page);
      await expect(page.locator('.remote-header')).toHaveCount(0);
      await page.getByLabel('Multivac 草稿').fill('退出后保留的草稿');
      await expect.poll(() => page.evaluate(() => sessionStorage.getItem('multivac.remote.unsent-draft'))).toBe('退出后保留的草稿');
      await page.getByRole('navigation', { name: '手机导航' }).getByRole('button', { name: '设置', exact: true }).tap();
      const logout = page.getByRole('button', { name: '退出登录', exact: true });
      await expect(logout).toHaveAttribute('title', '退出登录');
      const buttonBox = await logout.boundingBox();
      expect(buttonBox).not.toBeNull();
      expect(buttonBox!.height).toBeGreaterThanOrEqual(44);
      expect(buttonBox!.x + buttonBox!.width).toBeLessThanOrEqual(width - 12);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      const response = page.waitForResponse(res => res.url().endsWith('/api/access/logout') && res.request().method() === 'POST');
      await logout.tap(); expect((await response).ok()).toBe(true);
      await expect(page.getByRole('heading', { name: '连接 Multivac' })).toBeVisible();
      await expect(logout).toHaveCount(0);
      await expect(page.getByLabel('Multivac 草稿')).toHaveCount(0);
      await login(page);
      await expect(page.getByLabel('Multivac 草稿')).toHaveValue('退出后保留的草稿');
      await page.getByRole('navigation', { name: '手机导航' }).getByRole('button', { name: '设置', exact: true }).tap();
      await expect(logout).toBeEnabled();
    });
  }
});

test('退出按钮支持键盘操作，等待时禁用，失败后可重试', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await remoteIdentity(page); await page.goto('/'); await login(page);
  await page.getByRole('navigation', { name: '手机导航' }).getByRole('button', { name: '设置', exact: true }).click();
  let releaseLogout!: () => void;
  const pending = new Promise<void>(resolve => { releaseLogout = resolve; });
  await page.route('**/api/access/logout', async route => {
    await pending;
    await route.fulfill({ status: 503, json: { error: { message: '暂时不可用' } } });
  }, { times: 1 });
  const logout = page.getByRole('button', { name: '退出登录', exact: true });
  try {
    await logout.focus(); await expect(logout).toBeFocused(); await logout.press('Enter');
    await expect(logout).toBeDisabled();
  } finally { releaseLogout(); }
  await expect(page.getByRole('alert')).toContainText('退出结果尚未确认，请重试');
  await expect(logout).toBeEnabled();
  await logout.click();
  await expect(page.getByLabel('访问 token')).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);
});

test('登录失效返回登录页，重登保留未发送草稿，未自动发送', async ({ page }) => {
  const identity = await remoteIdentity(page); const sends: string[] = [];
  page.on('request', req => { if (req.method() === 'POST' && new URL(req.url()).pathname === '/api/assistant/turns') sends.push(req.postData() ?? ''); });
  await page.goto('/'); await login(page);
  await page.getByLabel('Multivac 草稿').fill('失效时尚未发出的草稿');
  await expect.poll(() => page.evaluate(() => sessionStorage.getItem('multivac.remote.unsent-draft'))).toBe('失效时尚未发出的草稿');
  identity.expire(); await page.evaluate(() => window.dispatchEvent(new Event('multivac.access-check')));
  await expect(page.getByLabel('访问 token')).toBeVisible(); await login(page);
  await expect(page.getByLabel('Multivac 草稿')).toHaveValue('失效时尚未发出的草稿'); expect(sends).toEqual([]);
});

test('精简Provider树中目录授权可拒绝，卡片不初始化工作区且保留远程 Inbox', async ({ page }) => {
  const paths: string[] = []; const errors: string[] = [];
  page.on('request', req => { const path = new URL(req.url()).pathname; if (path.startsWith('/api/')) paths.push(path); });
  page.on('pageerror', error => errors.push(error.message));
  await remoteIdentity(page); await page.goto('/'); await login(page);
  await page.getByLabel('Multivac 草稿').fill('越界读取场景'); await page.getByLabel('发送消息').click();
  const card = page.locator('.authorization-card.pending').last(); await expect(card).toBeVisible();
  await expect(card.getByRole('button', { name: '仅这一次' })).toBeEnabled();
  await expect(card.getByText('在 Inbox 中查看原请求')).toHaveCount(0);
  await card.getByRole('button', { name: '拒绝', exact: true }).click();
  await expect(page.locator('.authorization-card').last()).toContainText('拒绝');
  expect(paths.filter(path => !allowedClientPath(path))).toEqual([]); expect(errors).toEqual([]);
});

test('360px 任务提示语仅填草稿，创建确认留在对话，任务引用是状态文字', async ({ page, request }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  await remoteIdentity(page);
  await page.goto('/');
  await login(page);
  const draft = page.getByLabel('Multivac 草稿');
  const send = page.getByRole('button', { name: '发送消息', exact: true });
  const prompts = page.getByRole('group', { name: '任务提示语' });
  const pending = page.getByRole('navigation', { name: '手机导航' }).getByRole('button', { name: 'Inbox', exact: true });
  let sends = 0;
  page.on('request', r => { if (new URL(r.url()).pathname === '/api/assistant/turns' && r.method() === 'POST') sends++; });
  await prompts.getByRole('button', { name: '新建任务', exact: true }).click();
  await expect(draft).toHaveValue(/创建任务确认卡/);
  expect(sends).toBe(0);
  const title = '移动端整理任务', goal = '整理选定摘要';
  await draft.fill(`内部工具：propose_create_task ${JSON.stringify({ title, goal })}`);
  await send.click();
  const card = page.locator('.proposal-card.pending').filter({ hasText: title });
  await expect(card).toContainText(goal);
  await expect(pending).toBeVisible();
  await card.getByRole('button', { name: '创建任务', exact: true }).click();
  await expect(card).toHaveCount(0);
  const { tasks: [task] } = await (await request.get(`${fakeApiRoot}/api/tasks?query=${encodeURIComponent(title)}`)).json();
  expect(task.status).toBe('idle');
  await prompts.getByRole('button', { name: '启动任务', exact: true }).click();
  await expect(draft).toHaveValue(/启动这项任务/);
  expect(sends).toBe(1);
  await draft.fill(`内部工具：get_task ${JSON.stringify({ taskId: task.taskId })}\n内部工具：control_task ${JSON.stringify({ taskId: task.taskId, revision: task.revision, action: 'start' })}`);
  await send.click();
  await expect(page.locator('.markdown-body .object-link').filter({ hasText: title }).last()).toHaveText(/移动端整理任务（.+）/);
  await expect(page.getByRole('button', { name: /移动端整理任务（.+）/ })).toHaveCount(0);
  await expect.poll(async () => (await (await request.get(`${fakeApiRoot}/api/tasks/${task.taskId}`)).json()).runs?.length).toBe(1);
});

test('360px 模拟键盘缩小可视视口，回到前台续流并重读 Inbox', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  await remoteIdentity(page);
  const initialStream = page.waitForRequest(r => new URL(r.url()).pathname === '/api/events');
  await page.goto('/');
  await login(page);
  await initialStream;
  const draft = page.getByLabel('Multivac 草稿');
  const navigation = page.getByRole('navigation', { name: '手机导航' });
  const composer = page.locator('.assistant-composer');
  await draft.focus();
  // 浏览器夹具模拟键盘改变 visualViewport，布局视口仍为 800px。
  await page.evaluate(() => {
    const viewport = window.visualViewport!;
    Object.defineProperty(viewport, 'height', { configurable: true, value: 490 });
    viewport.dispatchEvent(new Event('resize'));
  });
  await expect(navigation).toBeHidden();
  await expect.poll(async () => {
    const bounds = await composer.boundingBox();
    return bounds ? bounds.y + bounds.height : Infinity;
  }).toBeLessThanOrEqual(490);
  await page.evaluate(() => {
    Reflect.deleteProperty(window.visualViewport!, 'height');
    window.visualViewport!.dispatchEvent(new Event('resize'));
  });
  await expect(navigation).toBeVisible();
  const continued = page.waitForRequest(r => new URL(r.url()).pathname === '/api/events');
  const inbox = page.waitForResponse(r => new URL(r.url()).pathname === '/api/inbox' && r.ok());
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  expect(new URL((await continued).url()).searchParams.get('after')).toMatch(/^\d+$/u);
  await inbox;
});
