import { expect, test, type APIRequestContext, type Locator, type Page, type Route } from '@playwright/test';
import { fakeApiRoot, openPanel, resetE2eState, workspaceLayout, workspaceRail } from './test-state.js';

const SHOTS = '.local/runs/rail-locate';
const EXPANDED_KEY = 'multivac.rail-expanded';

const scroller = (page: Page) => workspaceRail(page).locator('.rail-scroll');
const group = (page: Page, id: string) => workspaceRail(page).locator(`[data-workspace-id="${id}"]`);
const folder = (page: Page, id: string) => group(page, id).locator('.rail-folder-open');
const scrollTop = (page: Page) => scroller(page).evaluate((element) => element.scrollTop);
const storedExpanded = (page: Page) => page.evaluate((key) => JSON.parse(localStorage.getItem(key) ?? '[]') as string[], EXPANDED_KEY);

async function createProjects(request: APIRequestContext, count: number): Promise<string[]> {
  const ids: string[] = [];
  for (let n = 1; n <= count; n++) {
    const response = await request.post(`${fakeApiRoot}/api/projects`, { data: { name: `定位项目 ${n}` } });
    expect(response.status()).toBe(201);
    ids.push((await response.json() as { project: { projectId: string } }).project.projectId);
  }
  return ids;
}

async function createSessions(request: APIRequestContext, workspaceId: string, prefix: string, count: number): Promise<void> {
  for (let n = 1; n <= count; n++) {
    expect((await request.post(`${fakeApiRoot}/api/sessions`, {
      data: { sessionId: `${prefix}-${n}`, title: `${prefix} 会话 ${n}`, workspaceId },
    })).status()).toBe(201);
  }
}

/** 首次加载前写入本机记录；只写一次，刷新后保留页面自己的改动。 */
async function rememberOnce(page: Page, workspaceId: string, expanded: string[] = []): Promise<void> {
  await page.addInitScript(({ workspaceId, expanded, key }) => {
    if (sessionStorage.getItem('rail-locate-seeded')) return;
    sessionStorage.setItem('rail-locate-seeded', '1');
    localStorage.setItem('multivac.workspace.current', workspaceId);
    if (!localStorage.getItem(key)) localStorage.setItem(key, JSON.stringify(expanded));
  }, { workspaceId, expanded, key: EXPANDED_KEY });
}

/** 记住的终端选择会让页面一加载就显示工作区，此时项目与会话都还没有返回。 */
async function startInWorkspace(page: Page, workspaceId: string): Promise<void> {
  await page.addInitScript((id) => {
    sessionStorage.setItem('multivac.terminal-selections', JSON.stringify({ [id]: { terminalId: 'missing-terminal' } }));
  }, workspaceId);
}

/** 拦住匹配的请求，放行后按给定方式应答；之后的请求不再等待。 */
async function hold(page: Page, matches: (url: URL) => boolean, respond: (route: Route) => Promise<void> = (route) => route.continue()) {
  let release = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  await page.route(matches, async (route) => { await gate; await respond(route); });
  return () => release();
}

async function toggleRail(page: Page, visible: boolean): Promise<void> {
  await page.keyboard.press('ControlOrMeta+B');
  await expect(workspaceRail(page)).toBeVisible({ visible });
}

/** 元素完整处于侧栏滚动区域内；页面视口内但被侧栏裁掉的不算可见。 */
async function expectInsideRail(page: Page, target: Locator): Promise<void> {
  await expect.poll(async () => {
    const [outer, inner] = await Promise.all([scroller(page).boundingBox(), target.boundingBox()]);
    return !!outer && !!inner && inner.y >= outer.y - 1 && inner.y + inner.height <= outer.y + outer.height + 1;
  }).toBe(true);
}

/** 等两次绘制，让滚动事件与后续渲染都落定。 */
const settle = (page: Page) => page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));

test('打开侧栏时展开并露出长列表靠后的当前项目，只保存手动展开', async ({ page, request }) => {
  await resetE2eState(request);
  const ids = await createProjects(request, 36);
  const [first, second, target] = [ids[0]!, ids[1]!, ids[33]!];
  await createSessions(request, first, 'first', 2);
  await createSessions(request, target, 'target', 4);
  await rememberOnce(page, target, [first]);
  await page.goto('/');
  await openPanel(page, 'workspace');

  await expect(group(page, target).locator('.rail-item')).toHaveCount(4);
  await expectInsideRail(page, group(page, target));
  await expect(folder(page, target)).toHaveAttribute('aria-current', 'true');
  expect(await scrollTop(page)).toBeGreaterThan(0);
  await page.screenshot({ path: `${SHOTS}/long-list.png` });

  // 其他项目保持原状，自动展开不写入本机记录。
  await expect(folder(page, first)).toHaveAttribute('aria-expanded', 'true');
  await expect(folder(page, second)).toHaveAttribute('aria-expanded', 'false');
  expect(await storedExpanded(page)).toEqual([first]);

  // 重新打开时再次定位；当前会话、工作区与焦点都不变。
  const title = page.locator('.conversation-panel.active h2');
  const before = await title.textContent();
  const draft = page.locator('.conversation-panel.active').getByLabel('Multivac 草稿');
  await draft.focus();
  await toggleRail(page, false);
  await toggleRail(page, true);
  await expectInsideRail(page, group(page, target));
  await expect(title).toHaveText(before!);
  await expect(draft).toBeFocused();

  // 手动折叠立即生效并保持，下次打开再展开。
  await folder(page, target).click();
  await expect(folder(page, target)).toHaveAttribute('aria-expanded', 'false');
  await folder(page, ids[32]!).click();
  await expect(folder(page, ids[32]!)).toHaveAttribute('aria-expanded', 'true');
  await expect(folder(page, target)).toHaveAttribute('aria-expanded', 'false');
  expect(await storedExpanded(page)).toEqual([first, ids[32]]);
  await page.screenshot({ path: `${SHOTS}/manually-collapsed.png` });
  await toggleRail(page, false);
  await toggleRail(page, true);
  await expect(folder(page, target)).toHaveAttribute('aria-expanded', 'true');
  await expectInsideRail(page, group(page, target));
  await expect(folder(page, ids[32]!)).toHaveAttribute('aria-expanded', 'true');
  expect(await storedExpanded(page)).toEqual([first, ids[32]]);
});

test('浮层与从其他面板返回都会定位，取消固定和已打开时切换项目不会', async ({ page, request }) => {
  await resetE2eState(request);
  const ids = await createProjects(request, 36);
  const [near, far] = [ids[2]!, ids[34]!];
  await createSessions(request, near, 'near', 3);
  await createSessions(request, far, 'far', 3);
  await rememberOnce(page, far, [near]);
  await page.goto('/');
  await openPanel(page, 'workspace');
  await expectInsideRail(page, group(page, far));

  // 侧栏已打开时切换到另一个项目，不移动导航。
  await scroller(page).evaluate((element) => { element.scrollTop = 0; });
  await group(page, near).getByRole('button', { name: 'near 会话 1', exact: true }).click();
  await expect(folder(page, near)).toHaveAttribute('aria-current', 'true');
  await scroller(page).evaluate((element) => { element.scrollTop = element.scrollHeight; });
  await settle(page);
  const bottom = await scrollTop(page);
  expect(bottom).toBeGreaterThan(300);

  // 取消固定只是转为浮层，侧栏一直可见。
  await workspaceRail(page).getByRole('button', { name: '收起工作区侧栏' }).click();
  await expect(page.locator('.workspace-rail-wrap.overlay')).toBeVisible();
  await settle(page);
  expect(await scrollTop(page)).toBe(bottom);

  await page.keyboard.press('Escape');
  await expect(workspaceRail(page)).toBeHidden();
  await page.locator('.workspace-rail-edge').hover();
  await expect(page.locator('.workspace-rail-wrap.overlay')).toBeVisible();
  await expectInsideRail(page, group(page, near));
  await page.screenshot({ path: `${SHOTS}/overlay.png` });

  await workspaceRail(page).getByRole('button', { name: '固定工作区侧栏' }).click();
  await scroller(page).evaluate((element) => { element.scrollTop = element.scrollHeight; });
  await openPanel(page, 'home');
  await expect(workspaceRail(page)).toBeHidden();
  await openPanel(page, 'workspace');
  await expectInsideRail(page, group(page, near));
  await expect(page.locator('.conversation-panel.active h2')).toHaveText('near 会话 1');
});

test('项目、会话与终端依次晚到时持续定位，就绪后不再抢滚动', async ({ page, request }) => {
  await resetE2eState(request);
  const ids = await createProjects(request, 36);
  const [above, target] = [ids[0]!, ids[30]!];
  await createSessions(request, above, 'above', 12);
  await createSessions(request, target, 'late', 4);
  await rememberOnce(page, target, [above]);
  await startInWorkspace(page, target);
  await page.route('**/api/terminals/capabilities', (route) => route.fulfill({ json: {} }));
  const now = new Date().toISOString();
  const releaseTerminals = await hold(page, (url) => url.pathname === '/api/terminals/list', async (route) => {
    const { workspaceId } = route.request().postDataJSON() as { workspaceId: string };
    const terminals = workspaceId !== above ? [] : Array.from({ length: 10 }, (_, n) => ({
      terminalId: `late-terminal-${n}`, projectId: above, instanceId: `late-instance-${n}`, title: `晚到终端 ${n}`,
      directory: '/tmp', preset: { kind: 'blank' }, status: 'running', lastExit: null,
      createdAt: now, instanceStartedAt: now, lastActivityAt: now, closedAt: null, unread: false, notificationCount: 0,
    }));
    await route.fulfill({ json: { terminals } });
  });
  const releaseSessions = await hold(page, (url) => url.pathname === '/api/sessions');
  const releaseWorkspaces = await hold(page, (url) => url.pathname === '/api/workspaces');

  await page.goto('/');
  await expect(workspaceRail(page)).toBeVisible();
  await expect(workspaceRail(page).locator('.rail-group')).toHaveCount(0);

  releaseWorkspaces();
  await expect(folder(page, target)).toHaveAttribute('aria-expanded', 'true');
  await expectInsideRail(page, group(page, target));
  const early = await scrollTop(page);

  releaseSessions();
  await expect(group(page, above).locator('.rail-item')).toHaveCount(12);
  await expect(group(page, target).locator('.rail-item')).toHaveCount(4);
  await expectInsideRail(page, group(page, target));
  const withSessions = await scrollTop(page);
  expect(withSessions).toBeGreaterThan(early);

  releaseTerminals();
  await expect(group(page, above).locator('.rail-item')).toHaveCount(22);
  await expectInsideRail(page, group(page, target));
  const settled = await scrollTop(page);
  expect(settled).toBeGreaterThan(withSessions);
  await page.screenshot({ path: `${SHOTS}/async-loaded.png` });

  // 定位已结束：之后上方再新增会话，也不改动滚动位置。
  await createSessions(request, above, 'after', 3);
  await expect(group(page, above).locator('.rail-item')).toHaveCount(25);
  await settle(page);
  expect(await scrollTop(page)).toBe(settled);
});

for (const action of ['滚动', '点击折叠'] as const) {
  test(`等待会话期间用户${action}后，不再抢回定位`, async ({ page, request }) => {
    await resetE2eState(request);
    const ids = await createProjects(request, 36);
    const [above, target] = [ids[0]!, ids[30]!];
    await createSessions(request, above, 'above', 6);
    await createSessions(request, target, 'late', 4);
    await rememberOnce(page, target, [above]);
    await startInWorkspace(page, target);
    const releaseSessions = await hold(page, (url) => url.pathname === '/api/sessions');
    await page.goto('/');
    await expectInsideRail(page, group(page, target));

    if (action === '滚动') {
      await scroller(page).hover();
      await page.mouse.wheel(0, -5000);
      await expect.poll(() => scrollTop(page)).toBe(0);
    } else {
      await folder(page, target).click();
      await expect(folder(page, target)).toHaveAttribute('aria-expanded', 'false');
    }
    await settle(page);
    const before = await scrollTop(page);

    releaseSessions();
    await expect(group(page, above).locator('.rail-item')).toHaveCount(6);
    await settle(page);
    expect(await scrollTop(page)).toBe(before);
    if (action === '点击折叠') await expect(folder(page, target)).toHaveAttribute('aria-expanded', 'false');
  });
}

test('默认工作区与最近视图不展开也不滚动', async ({ page, request }) => {
  await resetE2eState(request);
  const ids = await createProjects(request, 36);
  await createSessions(request, 'default', 'default', 2);
  await rememberOnce(page, 'default');
  await page.goto('/');
  await openPanel(page, 'workspace');
  await expect(folder(page, 'default')).toHaveAttribute('aria-current', 'true');
  await expect(workspaceRail(page).locator('.rail-group')).toHaveCount(ids.length + 1);
  await toggleRail(page, false);
  await toggleRail(page, true);
  await settle(page);
  await expect(workspaceRail(page).locator('.rail-folder-open[aria-expanded="true"]')).toHaveCount(0);
  expect(await scrollTop(page)).toBe(0);
  await page.screenshot({ path: `${SHOTS}/default-workspace.png` });

  await workspaceRail(page).getByRole('button', { name: '切换到最近（跨项目）' }).click();
  await expect(group(page, 'recent')).toBeVisible();
  await toggleRail(page, false);
  await toggleRail(page, true);
  expect(await scrollTop(page)).toBe(0);
  expect(await storedExpanded(page)).toEqual([]);
});

test('记住的项目不存在或已从列表删除时不改用别的项目', async ({ page, request }) => {
  await resetE2eState(request);
  const ids = await createProjects(request, 36);
  const deleted = ids[30]!;
  const errors: string[] = [];
  // 读取已失效工作区的现场会得到这条既有的未捕获错误，与侧栏无关，只关注其他错误。
  page.on('pageerror', (error) => { if (error.message !== '工作区不存在。') errors.push(error.message); });
  // 服务端没有删除项目的接口，从列表响应中去掉来模拟。
  await page.route((url) => url.pathname === '/api/workspaces', async (route) => {
    const response = await route.fetch();
    const body = await response.json() as { workspaces: { workspaceId: string }[] };
    await route.fulfill({ response, json: { ...body, workspaces: body.workspaces.filter((item) => item.workspaceId !== deleted) } });
  });
  await page.goto('/');

  for (const missing of ['missing-project', deleted]) {
    await page.evaluate((id) => {
      localStorage.setItem('multivac.workspace.current', id);
      sessionStorage.setItem('multivac.terminal-selections', JSON.stringify({ [id]: { terminalId: 'missing-terminal' } }));
    }, missing);
    await page.reload();
    await expect(folder(page, 'default')).toHaveAttribute('aria-current', 'true');
    await settle(page);
    await expect(workspaceRail(page).locator('.rail-folder-open[aria-expanded="true"]')).toHaveCount(0);
    expect(await scrollTop(page)).toBe(0);
  }
  expect(errors).toEqual([]);
});

test('原本展开的长项目保留阅读位置，滚远后重新打开则标题对齐顶部', async ({ page, request }) => {
  await resetE2eState(request);
  const ids = await createProjects(request, 30);
  const target = ids[1]!;
  await createSessions(request, target, 'long', 45);
  await rememberOnce(page, target);
  await page.goto('/');
  await openPanel(page, 'workspace');
  await expect(group(page, target).locator('.rail-item')).toHaveCount(45);
  const titleOffset = async () => Math.round((await group(page, target).boundingBox())!.y - (await scroller(page).boundingBox())!.y);
  await expect.poll(titleOffset).toBe(0);

  await scroller(page).evaluate((element) => { element.scrollTop = 300; });
  await toggleRail(page, false);
  await toggleRail(page, true);
  await settle(page);
  expect(await scrollTop(page)).toBe(300);

  await scroller(page).evaluate((element) => { element.scrollTop = element.scrollHeight; });
  await toggleRail(page, false);
  await toggleRail(page, true);
  await expect.poll(titleOffset).toBe(0);
  await page.screenshot({ path: `${SHOTS}/tall-group.png` });
});

test('同一浏览器的两个页面各自定位，互不影响', async ({ page, context, request }) => {
  await resetE2eState(request);
  const ids = await createProjects(request, 36);
  const [one, two] = [ids[28]!, ids[34]!];
  await createSessions(request, one, 'one', 2);
  await createSessions(request, two, 'two', 2);
  await rememberOnce(page, one);
  await page.goto('/');
  await openPanel(page, 'workspace');
  await expectInsideRail(page, group(page, one));
  const top = await scrollTop(page);

  const other = await context.newPage();
  await rememberOnce(other, two);
  await other.goto('/');
  await openPanel(other, 'workspace');
  await expectInsideRail(other, group(other, two));
  await expect(folder(other, one)).toHaveAttribute('aria-expanded', 'false');
  await folder(other, two).click();
  await expect(folder(other, two)).toHaveAttribute('aria-expanded', 'false');

  await expect(folder(page, one)).toHaveAttribute('aria-expanded', 'true');
  await expect(folder(page, one)).toHaveAttribute('aria-current', 'true');
  await expect(folder(page, two)).toHaveAttribute('aria-expanded', 'false');
  expect(await scrollTop(page)).toBe(top);
  expect(await storedExpanded(page)).toEqual([]);
});

test('从最近视图返回项目后，再次打开侧栏仍定位到该项目', async ({ page, request }) => {
  await resetE2eState(request);
  const ids = await createProjects(request, 36);
  const target = ids[32]!;
  await createSessions(request, target, 'back', 2);
  await rememberOnce(page, target);
  await page.goto('/');
  await openPanel(page, 'workspace');
  await workspaceLayout(page).getByRole('button', { name: '聚焦当前会话' }).click();
  await workspaceRail(page).getByRole('button', { name: '切换到最近（跨项目）' }).click();
  await expect(group(page, 'recent')).toBeVisible();
  await workspaceRail(page).getByRole('button', { name: /^返回项目 / }).click();
  await expect(folder(page, target)).toHaveAttribute('aria-current', 'true');
  await scroller(page).evaluate((element) => { element.scrollTop = 0; });
  await toggleRail(page, false);
  await toggleRail(page, true);
  await expectInsideRail(page, group(page, target));
});

for (const outcome of ['不支持', '请求失败'] as const) {
  test(`终端能力${outcome}时只查询一次，会话加载后结束定位`, async ({ page, request }) => {
    await resetE2eState(request);
    const ids = await createProjects(request, 36);
    const [above, target] = [ids[0]!, ids[30]!];
    await createSessions(request, target, 'target', 3);
    await rememberOnce(page, target, [above]);
    let queries = 0;
    await page.route('**/api/terminals/capabilities', (route) => {
      queries++;
      return outcome === '不支持' ? route.fulfill({ status: 404 }) : route.abort();
    });
    await page.goto('/');
    await openPanel(page, 'workspace');
    await expect(group(page, target).locator('.rail-item')).toHaveCount(3);
    await expectInsideRail(page, group(page, target));
    const before = await scrollTop(page);
    await createSessions(request, above, 'after', 4);
    await expect(group(page, above).locator('.rail-item')).toHaveCount(4);
    await settle(page);
    expect(await scrollTop(page)).toBe(before);
    // 开发模式的 StrictMode 会重复执行挂载副作用，仅在正式构建核对请求次数。
    if (process.env.MULTIVAC_E2E_SAME_ORIGIN === '1') expect(queries).toBe(1);
  });
}

test('从任务会话返回工作区时重新展开并定位原项目', async ({ page, request }) => {
  await resetE2eState(request);
  const ids = await createProjects(request, 36);
  const target = ids[30]!;
  await createSessions(request, target, 'original', 1);
  await rememberOnce(page, target);
  const title = '侧栏定位任务';
  const created = await request.post(`${fakeApiRoot}/api/tasks`, { data: { commandId: crypto.randomUUID(), title, goal: '核对两份资料的依据' } });
  expect(created.ok()).toBeTruthy();
  const { task } = await created.json();
  const taskUrl = `${fakeApiRoot}/api/tasks/${task.taskId}`;
  const started = await request.post(`${taskUrl}/control`, { data: { commandId: crypto.randomUUID(), revision: task.revision, action: 'start' } });
  expect(started.ok()).toBeTruthy();
  await expect.poll(async () => (await (await request.get(taskUrl)).json()).task.status).toBe('waiting');

  await page.goto('/');
  await openPanel(page, 'workspace');
  await expectInsideRail(page, group(page, target));
  await folder(page, target).click();
  await expect(folder(page, target)).toHaveAttribute('aria-expanded', 'false');
  await scroller(page).evaluate((element) => { element.scrollTop = 0; });
  await page.keyboard.press('ControlOrMeta+K');
  const palette = page.getByRole('dialog', { name: '快速跳转' });
  await palette.getByRole('combobox').fill(title);
  await expect(palette.locator('.palette-title')).toHaveText(title);
  await page.keyboard.press('Enter');
  await page.getByRole('button', { name: `打开任务会话：${title}`, exact: true }).click();
  const view = page.getByRole('region', { name: '任务会话视图' });
  await expect(view).toBeVisible();
  await expect(workspaceRail(page)).toBeHidden();
  await view.getByRole('button', { name: '返回工作区', exact: true }).click();
  await expect(folder(page, target)).toHaveAttribute('aria-current', 'true');
  await expect(folder(page, target)).toHaveAttribute('aria-expanded', 'true');
  await expectInsideRail(page, group(page, target));
  await expect(page.locator('.conversation-panel.active h2')).toHaveText('original 会话 1');
});

test('等待项目和会话时关闭侧栏，数据返回后不展开也不滚动', async ({ page, request }) => {
  await resetE2eState(request);
  const ids = await createProjects(request, 36);
  const [above, target] = [ids[0]!, ids[30]!];
  await createSessions(request, above, 'above', 6);
  await rememberOnce(page, target, [above]);
  await startInWorkspace(page, target);
  const releaseSessions = await hold(page, (url) => url.pathname === '/api/sessions');
  const releaseWorkspaces = await hold(page, (url) => url.pathname === '/api/workspaces');
  await page.goto('/');
  await expect(workspaceRail(page)).toBeVisible();
  await toggleRail(page, false);
  releaseWorkspaces();
  releaseSessions();
  await expect(group(page, above).locator('.rail-item')).toHaveCount(6);
  await settle(page);
  await expect(workspaceRail(page)).toBeHidden();
  await expect(folder(page, target)).toHaveAttribute('aria-expanded', 'false');
  expect(await scrollTop(page)).toBe(0);
  await toggleRail(page, true);
  await expect(folder(page, target)).toHaveAttribute('aria-expanded', 'true');
  await expectInsideRail(page, group(page, target));
});
