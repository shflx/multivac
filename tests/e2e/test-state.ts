import { expect, type APIRequestContext, type Locator, type Page } from '@playwright/test';

// 禁用的按钮由外层接收悬停事件，提示通过顶层浮窗呈现。
export async function expectTooltip(button: Locator, expected: string | RegExp): Promise<void> {
  const trigger = await button.isDisabled() ? button.locator('..') : button;
  await trigger.hover();
  const tooltip = button.page().getByRole('tooltip');
  await expect(tooltip).toBeVisible();
  await expect(tooltip).toHaveText(expected);
  await button.page().keyboard.press('Escape');
  await expect(tooltip).toBeHidden();
}

export const nativeDesktop = process.platform === 'darwin' ? process.arch === 'arm64'
  : (process.platform === 'linux' || process.platform === 'win32') && process.arch === 'x64';

export const fakeApiRoot = `http://127.0.0.1:${process.env.MULTIVAC_E2E_API_PORT ?? '4317'}`;

// 202 返回时旧服务仍可能接收请求。只认新实例，不依赖断连窗口的长短。
export async function restartE2eServer(request: APIRequestContext): Promise<void> {
  const accepted = await request.post(`${fakeApiRoot}/api/__e2e/restart`);
  expect(accepted.status()).toBe(202);
  const previous = (await accepted.json()).generation;
  expect(previous).toEqual(expect.any(String));
  await expect.poll(async () => {
    const response = await request.get(`${fakeApiRoot}/api/__e2e/instance`, { timeout: 1_000 }).catch(() => null);
    if (!response?.ok()) return false;
    const { generation } = await response.json();
    return typeof generation === 'string' && generation !== previous;
  }, { timeout: 45_000, intervals: [100, 250, 500, 1_000] }).toBe(true);
  expect((await request.get(`${fakeApiRoot}/api/assistant/page-state`)).status()).toBe(200);
}

export async function resetE2eState(request: APIRequestContext): Promise<void> {
  const response = await request.post(`${fakeApiRoot}/api/__e2e/reset`);
  if (!response.ok()) {
    throw new Error(`E2E 状态重置失败：${response.status()}`);
  }
}

/** 专注循环默认开启，新事项等待拉取；先等服务端出现指定数量的待处理事项，再像用户手动拉取一样纳入。 */
export async function pullInbox(request: APIRequestContext, pending = 1): Promise<void> {
  await expect.poll(async () => (await (await request.get(`${fakeApiRoot}/api/inbox`)).json()).pendingCount).toBe(pending);
  const { cycle } = await (await request.get(`${fakeApiRoot}/api/focus-cycle`)).json();
  expect((await request.post(`${fakeApiRoot}/api/inbox/pull`, { data: { revision: cycle.revision } })).ok()).toBeTruthy();
}

/** 面板跳转中的三个面板，按顺序对应数字键 1–3。 */
const PANEL_KEYS = { home: '1', workspace: '2', management: '3' } as const;

/**
 * 经 ⌘G / Ctrl+G 面板跳转切到指定面板（数字键直接跳），与用户的真实操作一致。
 * 从管理跳走等同离开管理：模型页有未保存的更改时会先出现离开确认卡，由调用方处理。
 */
export async function requestPanel(page: Page, panel: keyof typeof PANEL_KEYS): Promise<void> {
  // 页面 load 可能早于应用外壳挂载，等外壳出现后再发送一次跳转快捷键。
  await expect(page.locator('.app-shell')).toBeVisible();
  await expect(page.locator('.confirm-scrim')).toHaveCount(0);
  const switcher = page.getByRole('dialog', { name: '面板跳转' });
  await page.keyboard.press('ControlOrMeta+G');
  await expect(switcher).toBeVisible();
  await page.keyboard.press(PANEL_KEYS[panel]);
  await expect(switcher).toHaveCount(0);
}

/** 常规操作等待目标工作区可见；要在预读中插入新导航时使用 requestPanel。 */
export async function openPanel(page: Page, panel: keyof typeof PANEL_KEYS): Promise<void> {
  await requestPanel(page, panel);
  // 面板跳转先关闭浮层，再异步切换工作区。后续快捷键必须由目标面板接收。
  if (panel === 'workspace' && !await page.locator('.confirm-scrim').count()) {
    await expect(page.locator('.workspace-page')).toBeVisible();
  }
}

/**
 * 在管理中按 Esc 回到进入前的面板。输入框里的 Esc 只作用于输入框，所以先点一下页面标题，
 * 让焦点回到管理页本身（侧栏开着时第一下 Esc 只收起侧栏，由调用方处理）。
 */
/**
 * 等这一轮处理结束：输入区展开时例行完成不再占状态条，
 * 改看用户可见的结果——最后一条消息是助手回复，且「取消当前处理」已收起。
 */
export async function expectTurnSettled(scope: Page | Locator): Promise<void> {
  await expect(scope.locator('article.chat-row').last()).toHaveClass(/\bassistant\b/u);
  await expect(scope.getByRole('button', { name: '取消当前处理', exact: true })).toHaveCount(0);
}

/** 这一轮仍在处理：展开的输入区不再显示处理中状态条，以「取消当前处理」出现为准。 */
export async function expectTurnRunning(scope: Page | Locator): Promise<void> {
  await expect(scope.getByRole('button', { name: '取消当前处理', exact: true })).toBeVisible();
}

/** 先把焦点交给管理导航的当前页（离开输入框，页头大标题仅供无障碍读取），再按 Esc 返回。 */
export async function escapeFromManagement(page: Page): Promise<void> {
  await page.getByRole('complementary', { name: '管理导航' }).locator('[aria-current="page"]').click();
  await page.keyboard.press('Escape');
}

/** 进入管理并切到模型页：进入管理默认打开归档页（之后回到上次所在的页面）。 */
export async function openModelSettings(page: Page): Promise<void> {
  await openPanel(page, 'management');
  await page.getByRole('complementary', { name: '管理导航' }).getByRole('button', { name: '模型' }).click();
}

/** 归档统一从管理导航进入，不依赖工作区侧边栏中的入口。 */
export async function openArchivePage(page: Page): Promise<void> {
  await openPanel(page, 'management');
  await page.getByRole('complementary', { name: '管理导航' }).getByRole('button', { name: '归档', exact: true }).click();
  await expect(page.getByRole('main', { name: '归档' })).toBeVisible();
}

/** 从当前工作区分组打开新建会话；侧栏收起时先展开。 */
export async function openCreationDialog(page: Page): Promise<void> {
  const emptyCreate = page.locator('.workspace-page').getByRole('button', { name: '新会话', exact: true });
  await expect(emptyCreate.or(page.locator('.workspace-page .conversation-panel:visible').first())).toBeVisible();
  if (await emptyCreate.isVisible()) {
    await emptyCreate.click();
    return;
  }
  const rail = page.getByRole('complementary', { name: '工作区会话导航' });
  if (!await rail.isVisible()) await page.keyboard.press('ControlOrMeta+B');
  await expect(rail).toBeVisible();
  await rail.locator('.rail-folder.active').getByRole('button', { name: /新建会话/ }).click();
  // 项目工作区可同时新建终端：按钮先展开新建菜单，再选会话。
  const menu = page.getByRole('menu', { name: '新建' });
  await expect(menu.or(page.getByRole('dialog', { name: '新建会话' }))).toBeVisible();
  if (await menu.isVisible()) await menu.getByRole('menuitem', { name: /^会话/ }).click();
}

/** 在创建卡中填写名称并启动终端。 */
export async function startTerminal(page: Page, name = '终端'): Promise<void> {
  const dialog = page.getByRole('dialog', { name: '新建终端' });
  await expect(dialog.getByLabel('终端名称')).toBeFocused();
  await dialog.getByLabel('终端名称').fill(name);
  await dialog.getByRole('button', { name: '启动', exact: true }).click();
  await expect(dialog).toHaveCount(0);
}

export const workspaceRail = (page: Page) => page.getByRole('complementary', { name: '工作区会话导航', includeHidden: true });
export const currentWorkspaceGroup = (page: Page) => workspaceRail(page).locator('.rail-group').filter({ has: page.locator('.rail-folder.active') });
/** 应用顶栏中的工作区布局：聚焦按钮与并排栏数，侧栏隐藏时仍可用。 */
export const workspaceLayout = (page: Page) => page.getByRole('group', { name: '工作区布局' });

/** 展开侧栏；在项目视图时展开当前项目（项目默认折叠）。 */
export async function ensureWorkspaceRail(page: Page): Promise<void> {
  // 面板切换中判断可见性会误按 ⌘B 把已展开的侧栏收起：先等侧栏或左缘触发条（二者互斥）之一可见。
  await expect(workspaceRail(page).or(page.locator('.workspace-rail-edge'))).toBeVisible();
  if (!await workspaceRail(page).isVisible()) await page.keyboard.press('ControlOrMeta+B');
  await expect(workspaceRail(page)).toBeVisible();
  const active = workspaceRail(page).locator('.rail-folder.active .rail-folder-open');
  if (await active.count() && await active.getAttribute('aria-expanded') === 'false') await active.click();
}

export async function setWorkspaceMode(page: Page, mode: 'parallel' | 'focus'): Promise<void> {
  const focus = workspaceLayout(page).getByRole('button', { name: /^聚焦当前/ });
  if ((await focus.getAttribute('aria-pressed') === 'true') !== (mode === 'focus')) await focus.click();
}

export async function selectWorkspaceLayout(page: Page, count: number): Promise<void> {
  await workspaceLayout(page).getByRole('radio', { name: `并排 ${count} 栏` }).click();
}

/** 左下切换最近与项目。分组名只控制折叠，点击具体会话或终端才进入另一个项目。 */
export async function selectWorkspace(page: Page, name: string): Promise<void> {
  await ensureWorkspaceRail(page);
  const rail = workspaceRail(page);
  if (name === '最近') {
    const toRecent = rail.getByRole('button', { name: '切换到最近（跨项目）' });
    if (await toRecent.count()) await toRecent.click();
  } else {
    const back = rail.getByRole('button', { name: /^返回项目 / });
    if (await back.count()) await back.click();
    const folder = rail.getByRole('button', { name, exact: true }).and(rail.locator('.rail-folder-open'));
    await expect(folder).toBeVisible();
    if (await folder.getAttribute('aria-expanded') !== 'true') await folder.click();
    if (await folder.getAttribute('aria-current') !== 'true') {
      const group = rail.locator('.rail-group').filter({ has: page.locator('.rail-folder-open').getByText(name, { exact: true }) });
      await group.locator('.rail-session-open').first().click();
    }
  }
  await expect(rail.locator('.rail-folder.active')).toContainText(name);
  await ensureWorkspaceRail(page);
}

export async function railSessionAction(page: Page, title: string, action: '改名' | '归档' | '归入项目…' | number): Promise<void> {
  await ensureWorkspaceRail(page);
  const group = currentWorkspaceGroup(page);
  // 悬停对应会话行后，更多按钮才会接收点击。
  await group.getByRole('button', { name: title, exact: true }).hover();
  await group.getByRole('button', { name: `更多「${title}」`, exact: true }).click();
  const menu = page.getByRole('menu', { name: `会话操作：${title}` });
  await menu.getByRole('menuitem', { name: typeof action === 'number' ? `放进第 ${action} 栏` : action, exact: true }).click();
}

/** 任务详情默认是侧栏速览；关系编辑、附件管理、执行环境与完整进展需要先展开完整详情。 */
export async function expandTaskDetail(page: Page): Promise<void> {
  const inspector = page.getByRole('complementary', { name: '任务详情' });
  if (await inspector.getByRole('button', { name: '返回任务', exact: true }).count()) return;
  await inspector.getByRole('button', { name: '展开完整详情' }).first().click();
  await expect(inspector.getByRole('button', { name: '返回任务', exact: true })).toBeVisible();
}

/** 任务中的待处理请求只做记录，经引导入口在 Inbox 抽屉中处理。 */
export async function openTaskRequestInInbox(page: Page): Promise<Locator> {
  await page.getByRole('complementary', { name: '任务详情' }).locator('.task-request-notice').first().click();
  const drawer = page.getByRole('dialog', { name: 'Inbox', exact: true });
  await expect(drawer).toBeVisible();
  return drawer;
}

export async function chooseFileAction(browser: Locator, action: '返回上一处阅读' | '前进下一处阅读' | '选择工作目录文件') {
  await browser.locator('.file-reader-breadcrumb').click();
  await browser.page().getByRole('menuitem', { name: action, exact: true }).click();
}
