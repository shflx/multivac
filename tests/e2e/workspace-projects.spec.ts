import { existsSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { nativeDesktop, fakeApiRoot, openCreationDialog, openPanel, openArchivePage, resetE2eState, workspaceRail, currentWorkspaceGroup, ensureWorkspaceRail, setWorkspaceMode, selectWorkspaceLayout, selectWorkspace, expectTurnRunning, expectTurnSettled, workspaceLayout, startTerminal } from './test-state.js';

interface CreatedProject {
  project: { projectId: string; name: string; directories: Array<{ kind: string; path: string }> };
  workspace: { workspaceId: string; name: string };
}

interface ListedSession {
  sessionId: string;
  title: string;
  workspaceId: string;
  workingDirectory: { kind: string; path: string };
  archivedAt: string | null;
}

const workspaceBar = (page: Page) => page.locator('.workspace-page');
const switcherTrigger = (page: Page) => workspaceRail(page).locator('.rail-folder.active .rail-folder-open');
const sessionMenu = (page: Page) => currentWorkspaceGroup(page);
const sidebar = (page: Page) => page.locator('.multivac-sidebar');
const sessionsPage = (page: Page) => page.getByRole('main', { name: '归档' });
const sessionList = (page: Page) => sessionsPage(page).getByRole('region', { name: '归档会话' });
const detail = (page: Page) => sessionsPage(page).locator('.archive-row[aria-current="true"]');

function panel(page: Page, title: string) {
  return page.locator('.conversation-panel').filter({ has: page.getByRole('heading', { name: title, exact: true }) });
}

function row(page: Page, title: string) {
  return sessionList(page).locator('.archive-row').filter({ has: page.getByText(title, { exact: true }) });
}

async function createProject(request: APIRequestContext, name: string, directory?: string): Promise<CreatedProject> {
  const response = await request.post(`${fakeApiRoot}/api/projects`, { data: { name, ...(directory ? { directory } : {}) } });
  expect(response.status()).toBe(201);
  return await response.json() as CreatedProject;
}

async function createSessionByApi(request: APIRequestContext, sessionId: string, title: string, workspaceId?: string) {
  const response = await request.post(`${fakeApiRoot}/api/sessions`, {
    data: { sessionId, title, ...(workspaceId ? { workspaceId } : {}) },
  });
  expect(response.status()).toBe(201);
}

async function listSessions(request: APIRequestContext): Promise<ListedSession[]> {
  const response = await request.get(`${fakeApiRoot}/api/sessions?workspace=all&archived=include`);
  expect(response.ok()).toBe(true);
  return (await response.json() as { sessions: ListedSession[] }).sessions;
}

async function createSession(page: Page, title: string, note: string | RegExp, project?: string): Promise<void> {
  if (project) {
    await ensureWorkspaceRail(page);
    await workspaceRail(page).getByRole('button', { name: `在「${project}」新建会话或终端`, exact: true }).click();
    await page.getByRole('menuitem', { name: /^会话/ }).click();
  } else await openCreationDialog(page);
  const dialog = page.getByRole('dialog', { name: '新建会话' });
  await expect(dialog).toContainText(note);
  await dialog.getByLabel('会话名称').fill(title);
  await dialog.getByRole('button', { name: '创建' }).click();
  await expect(dialog).toHaveCount(0);
}

async function sessionMenuTitles(page: Page) {
  await ensureWorkspaceRail(page);
  const titles = await sessionMenu(page).locator('.rail-item .rail-session-open .nav-label').allTextContents();
  await ensureWorkspaceRail(page);
  return titles;
}

/** 在会话面板的消息中选中一段文字。 */
async function selectInPanels(page: Page, needle: string): Promise<void> {
  await page.evaluate((text) => {
    for (const host of document.querySelectorAll('.conversation-panel [data-quote-entry-id]')) {
      const walker = document.createTreeWalker(host, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const index = node.textContent?.indexOf(text) ?? -1;
        if (index < 0) continue;
        const range = document.createRange();
        range.setStart(node, index);
        range.setEnd(node, index + text.length);
        window.getSelection()!.removeAllRanges();
        window.getSelection()!.addRange(range);
        return;
      }
    }
    throw new Error(`会话面板中未找到：${text}`);
  }, needle);
}

let mountedRoot: string;

test.beforeEach(async ({ page, request }) => {
  await resetE2eState(request);
  // 挂载目录用测试自己的临时目录，不触碰用户主目录。
  mountedRoot = mkdtempSync(join(tmpdir(), 'multivac-e2e-mounted-'));
  await page.goto('/');
});

test.afterEach(() => {
  rmSync(mountedRoot, { recursive: true, force: true });
});

test('切换工作区：菜单列出项目工作区与默认工作区及目录；各自的会话与现场原样恢复，项目中新建的会话使用项目目录', async ({ page, request }) => {
  const research = await createProject(request, '技术研究');
  const code = await createProject(request, 'Multivac 开发', mountedRoot);
  const researchDir = research.project.directories[0]!.path;
  await page.reload();
  await openPanel(page, 'workspace');
  await expect(switcherTrigger(page)).toContainText('默认工作区');

  // 默认工作区：两个会话，并排 3 栏、隐藏式布局之外的调整都属于现场。
  await createSession(page, '随手提问', '属于日常，不归入任何项目');
  await createSession(page, '临时探索', '临时目录');
  await selectWorkspaceLayout(page, 3);
  await expect(page.locator('.conversation-panel')).toHaveCount(2);

  // 左侧分组按项目、默认工作区排列；目录由真实项目与新建会话验证。
  await ensureWorkspaceRail(page);
  const options = workspaceRail(page).locator('.rail-group:not([data-workspace-id="recent"]) .rail-folder-open .nav-label');
  await expect(options).toHaveText(['技术研究', 'Multivac 开发', '默认工作区']);
  await expect(workspaceRail(page).getByRole('button', { name: '新建项目', exact: true })).toBeVisible();

  // 项目工作区：只有它自己的会话；新建的会话以项目目录为工作目录，同一项目的会话共用它。
  const emptyProject = workspaceRail(page).locator(`[data-workspace-id="${research.workspace.workspaceId}"]`);
  await emptyProject.locator('.rail-folder-open').click();
  await expect(emptyProject.locator('.rail-empty')).toHaveText('还没有会话或终端');
  await createSession(page, '资料整理', researchDir, '技术研究');
  await expect(switcherTrigger(page)).toContainText('技术研究');
  await expect(workspaceLayout(page).getByRole('radio', { name: '并排 2 栏' })).toHaveAttribute('aria-checked', 'true');
  await createSession(page, '论文精读', '属于项目「技术研究」');
  expect(await sessionMenuTitles(page)).toEqual(['论文精读', '资料整理']);
  await setWorkspaceMode(page, 'parallel');
  await expect(page.locator('.conversation-panel')).toHaveCount(2);
  await panel(page, '资料整理').getByRole('heading', { name: '资料整理' }).click();
  await expect(panel(page, '资料整理')).toHaveClass(/active/);
  const sessions = await listSessions(request);
  const inResearch = sessions.filter((session) => session.workspaceId === research.workspace.workspaceId);
  expect(inResearch.map((session) => session.workingDirectory)).toEqual([
    { kind: 'project-managed', path: researchDir },
    { kind: 'project-managed', path: researchDir },
  ]);
  expect(sessions.filter((session) => session.workspaceId === 'default').map((session) => session.workingDirectory.kind))
    .toEqual(['session-temp', 'session-temp']);

  // 侧栏的当前焦点会话跟随当前工作区。
  await page.keyboard.press('ControlOrMeta+J');
  await expect(sidebar(page).locator('.composer-context')).toHaveText('正在看「资料整理」，可以直接说“这个”');
  await sidebar(page).getByRole('button', { name: '收起 Multivac' }).click();

  // 挂载项目：新会话在挂载目录中工作。
  await createSession(page, '修复恢复', mountedRoot, 'Multivac 开发');
  await expect(switcherTrigger(page)).toContainText('Multivac 开发');
  const mounted = (await listSessions(request)).find((session) => session.title === '修复恢复');
  expect(mounted?.workspaceId).toBe(code.workspace.workspaceId);
  expect(mounted?.workingDirectory).toEqual({ kind: 'project-mounted', path: mountedRoot });

  // 切回默认工作区：它的会话与现场（并排 3 栏）原样恢复，看不到项目里的会话。
  await selectWorkspace(page, '默认工作区');
  await expect(workspaceLayout(page).getByRole('radio', { name: '并排 3 栏' })).toHaveAttribute('aria-checked', 'true');
  await expect(page.locator('.conversation-panel')).toHaveCount(2);
  expect(await sessionMenuTitles(page)).toEqual(['临时探索', '随手提问']);

  // 其它工作区的操作不改变项目保存的焦点。点击原会话后并排两栏应原样恢复。
  const researchId = research.workspace.workspaceId;
  const expectedId = inResearch.find(item => item.title === '资料整理')!.sessionId;
  await expect.poll(async () => (await (await request.get(`${fakeApiRoot}/api/workspaces/${researchId}/scene`)).json()).scene.focusedSessionId).toBe(expectedId);
  await ensureWorkspaceRail(page);
  const researchGroup = workspaceRail(page).locator(`[data-workspace-id="${researchId}"]`);
  const folder = researchGroup.locator('.rail-folder-open');
  if (await folder.getAttribute('aria-expanded') === 'false') await folder.click();
  await researchGroup.getByRole('button', { name: '资料整理', exact: true }).click();
  await expect(switcherTrigger(page)).toContainText('技术研究');
  await expect(page.locator('.conversation-panel')).toHaveCount(2);
  await expect(panel(page, '资料整理')).toHaveClass(/active/);

  // 刷新后回到上次所在的工作区，现场由服务端恢复。
  await page.reload();
  await openPanel(page, 'workspace');
  await expect(switcherTrigger(page)).toContainText('技术研究');
  await expect(page.locator('.conversation-panel')).toHaveCount(2);
  await expect(panel(page, '资料整理')).toHaveClass(/active/);
  await selectWorkspace(page, '默认工作区');
  await expect(workspaceLayout(page).getByRole('radio', { name: '并排 3 栏' })).toHaveAttribute('aria-checked', 'true');
});

test('挂载目录在归档期间被移走：工作区与会话页恢复失败时写明原因，会话保持归档；放回后恢复成功', async ({ page, request }) => {
  const code = await createProject(request, '挂载项目', mountedRoot);
  await createSessionByApi(request, 'mounted-1', '修复恢复', code.workspace.workspaceId);
  expect((await request.post(`${fakeApiRoot}/api/sessions/mounted-1/archive`)).ok()).toBe(true);
  const away = `${mountedRoot}-moved`;
  renameSync(mountedRoot, away);
  const reason = `未能恢复：工作目录不存在（可能已被移走或删除）：${mountedRoot}。会话保持归档，目录可用后可以重试。`;
  const archived = async () => (await listSessions(request)).find((session) => session.sessionId === 'mounted-1')!;
  try {
    await page.reload();
    await openPanel(page, 'workspace');
    await ensureWorkspaceRail(page);
    const archivedGroup = workspaceRail(page).locator(`[data-workspace-id="${code.workspace.workspaceId}"]`);
    await archivedGroup.locator('.rail-folder-open').click();
    await expect(archivedGroup.locator('.rail-empty')).toHaveText('还没有会话或终端');
    await openArchivePage(page);
    await row(page, '修复恢复').click();
    await detail(page).getByRole('button', { name: '恢复', exact: true }).click();
    await expect(sessionsPage(page).getByRole('alert')).toHaveText(reason);
    expect((await archived()).archivedAt).not.toBeNull();

    // 目录放回原处后重试：恢复成功，会话离开“已归档”筛选。
    renameSync(away, mountedRoot);
    await detail(page).getByRole('button', { name: '恢复', exact: true }).click();
    await expect(row(page, '修复恢复')).toHaveCount(0);
    expect((await archived()).archivedAt).toBeNull();
  } finally {
    if (existsSync(away)) renameSync(away, mountedRoot);
  }
});

/** 在会话面板中发送一条消息并等这一轮结束。 */
async function sendIn(page: Page, title: string, text: string): Promise<void> {
  const target = panel(page, title);
  await target.getByLabel('Multivac 草稿').fill(text);
  await target.getByLabel('发送消息').click();
  await expect(target.locator('article.chat-row.user').filter({ hasText: text })).toHaveCount(1);
  await expectTurnSettled(target);
}

/** 打开会话标题栏菜单中的「重置会话…」项（不点击）。 */
async function openResetItem(page: Page, title: string) {
  await panel(page, title).getByRole('button', { name: `「${title}」的更多操作` }).click();
  return page.getByRole('menu', { name: `「${title}」的更多操作` }).getByRole('menuitem', { name: /^重置会话…/u });
}

async function workspaceScene(request: APIRequestContext, workspaceId: string) {
  const response = await request.get(`${fakeApiRoot}/api/workspaces/${encodeURIComponent(workspaceId)}/scene`);
  expect(response.ok()).toBe(true);
  return (await response.json() as { scene: { slots: string[]; focusedSessionId: string | null; viewMode: string; parallelCount: number; widths: Record<string, number[]> } }).scene;
}

test('标题栏菜单重置项目会话：空白与运行中不可用；确认后原位替换，栏位、列宽与其他会话不变并聚焦新输入框，刷新后保持', async ({ page, request }) => {
  const project = await createProject(request, '重置项目');
  const workspaceId = project.workspace.workspaceId;
  for (const [id, title] of [['reset-a', '左侧会话'], ['reset-b', '待重置'], ['reset-c', '右侧会话']] as const) {
    await createSessionByApi(request, id, title, workspaceId);
  }
  await page.reload();
  await openPanel(page, 'workspace');
  await selectWorkspace(page, '重置项目');
  await selectWorkspaceLayout(page, 3);
  await expect(page.locator('.conversation-panel')).toHaveCount(3);
  const target = panel(page, '待重置');

  // 空白会话：入口置灰并写明原因，点击不打开确认卡。
  const blank = await openResetItem(page, '待重置');
  await expect(blank).toHaveAttribute('aria-disabled', 'true');
  await expect(blank).toContainText('会话还没有历史或上下文，无需重置。');
  await page.keyboard.press('Escape');

  // 运行中：提示先停止，不自动中断。
  expect((await request.post(`${fakeApiRoot}/api/__e2e/assistant/prompt-completion/arm`)).ok()).toBe(true);
  await target.getByLabel('Multivac 草稿').fill('先做一部分');
  await target.getByLabel('发送消息').click();
  await expectTurnRunning(target);
  const running = await openResetItem(page, '待重置');
  await expect(running).toContainText('会话正在运行，请先停止后再重置。');
  await running.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('dialog', { name: '重置「待重置」' })).toHaveCount(0);
  await expectTurnRunning(target);
  await page.keyboard.press('Escape');
  expect((await request.post(`${fakeApiRoot}/api/__e2e/assistant/prompt-completion/release`)).ok()).toBe(true);
  await expectTurnSettled(target);

  // 调整列宽，记下重置前的栏位与列宽。
  const separator = page.locator('[role="separator"]').first();
  const initialWidth = await separator.getAttribute('aria-valuenow');
  await separator.focus();
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowRight');
  await expect(separator).not.toHaveAttribute('aria-valuenow', initialWidth!);
  const slotsBefore = await page.locator('.conversation-panel').evaluateAll(nodes => nodes.map(node => node.getAttribute('data-session-id')));
  const widthBefore = await separator.getAttribute('aria-valuenow');
  const slotBefore = await target.locator('.slot-tag').textContent();
  await target.getByRole('heading', { name: '待重置' }).click();
  await expect(target).toHaveClass(/active/u);

  const item = await openResetItem(page, '待重置');
  await expect(item).not.toHaveAttribute('aria-disabled', 'true');
  await item.click();
  const card = page.getByRole('dialog', { name: '重置「待重置」' });
  await expect(card).toContainText('不继承对话历史');
  await expect(card).toContainText('新会话继续使用项目目录。');
  await expect(card.getByRole('button', { name: '重置', exact: true })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(card).toHaveCount(0);

  // 原位替换：同名、同栏、仍为当前会话，没有历史；其余各栏与列宽不变，焦点在新输入框。
  await expect(target.locator('article.chat-row')).toHaveCount(0);
  await expect(target).not.toHaveAttribute('data-session-id', 'reset-b');
  await expect(target.locator('.slot-tag')).toHaveText(slotBefore!);
  await expect(target).toHaveClass(/active/u);
  await expect(target.getByLabel('Multivac 草稿')).toBeFocused();
  await expect(page.locator('.conversation-panel')).toHaveCount(3);
  await expect(separator).toHaveAttribute('aria-valuenow', widthBefore!);
  await expect(switcherTrigger(page)).toContainText('重置项目');

  const sessions = await listSessions(request);
  const archived = sessions.find((session) => session.sessionId === 'reset-b')!;
  const replacement = sessions.find((session) => session.title === '待重置' && session.archivedAt === null)!;
  expect(archived.archivedAt).not.toBeNull();
  expect(replacement.workspaceId).toBe(workspaceId);
  expect(replacement.workingDirectory).toEqual(archived.workingDirectory);
  await expect.poll(async () => (await workspaceScene(request, workspaceId)).slots).toContain(replacement.sessionId);
  const scene = await workspaceScene(request, workspaceId);
  expect(scene.slots).toEqual(slotsBefore.map(id => id === 'reset-b' ? replacement.sessionId : id));
  expect(scene.focusedSessionId).toBe(replacement.sessionId);
  expect(scene.parallelCount).toBe(3);

  // 刷新后现场仍是替换后的样子，新会话可以继续发送。
  await page.reload();
  await openPanel(page, 'workspace');
  await expect(page.locator('.conversation-panel')).toHaveCount(3);
  await expect(target).toHaveAttribute('data-session-id', replacement.sessionId);
  await expect(target.locator('.slot-tag')).toHaveText(slotBefore!);
  await expect(separator).toHaveAttribute('aria-valuenow', widthBefore!);
  await sendIn(page, '待重置', '新的开始');
});

test('⌘K 重置当前会话：关键词搜索并展示名称，全局与空白会话不可用；回车确认后聚焦模式保持，焦点交给新输入框', async ({ page, request }) => {
  await createSessionByApi(request, 'k-reset', '日常整理');
  await page.reload();
  const palette = page.getByRole('dialog', { name: '快速跳转' });
  const command = palette.getByRole('option', { name: /重置当前会话/u });

  // Multivac 首页：全局 Multivac 不能重置；回车不执行，面板保持打开。
  await page.keyboard.press('ControlOrMeta+K');
  await expect(command).toHaveCount(0);
  await palette.getByRole('combobox').fill('重置');
  await expect(command).toHaveAttribute('aria-disabled', 'true');
  await expect(command).toContainText('全局 Multivac 不能重置。');
  await page.keyboard.press('Enter');
  await expect(palette).toBeVisible();
  await page.keyboard.press('Escape');

  await openPanel(page, 'workspace');
  await setWorkspaceMode(page, 'focus');
  await sendIn(page, '日常整理', '整理今天的事项');

  await page.keyboard.press('ControlOrMeta+K');
  await palette.getByRole('combobox').fill('reset');
  await expect(command).toContainText('「日常整理」');
  await expect(command).not.toHaveAttribute('aria-disabled', 'true');
  await expect(command).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('Enter');
  const card = page.getByRole('dialog', { name: '重置「日常整理」' });
  await expect(card).toContainText('新会话使用新的临时目录。');
  await page.keyboard.press('Enter');
  await expect(card).toHaveCount(0);

  const target = panel(page, '日常整理');
  await expect(page.locator('.conversation-panel')).toHaveCount(1);
  await expect(target).not.toHaveAttribute('data-session-id', 'k-reset');
  await expect(target.locator('article.chat-row')).toHaveCount(0);
  await expect(target.getByLabel('Multivac 草稿')).toBeFocused();
  await expect(workspaceLayout(page).getByRole('button', { name: '聚焦当前会话' })).toHaveAttribute('aria-pressed', 'true');

  const sessions = await listSessions(request);
  const replacement = sessions.find((session) => session.title === '日常整理' && session.archivedAt === null)!;
  expect(sessions.find((session) => session.sessionId === 'k-reset')!.archivedAt).not.toBeNull();
  expect(replacement.workspaceId).toBe('default');
  expect(replacement.workingDirectory.kind).toBe('session-temp');
  expect(replacement.workingDirectory.path).not.toBe(sessions.find((session) => session.sessionId === 'k-reset')!.workingDirectory.path);

  // 新会话是空白的：再次搜索时命令写明原因。
  await page.keyboard.press('ControlOrMeta+K');
  await palette.getByRole('combobox').fill('重置');
  await expect(command).toContainText('会话还没有历史或上下文，无需重置。');
  await page.keyboard.press('Escape');
  await expect(target.getByLabel('Multivac 草稿')).toBeFocused();
});

test('在“最近”中重置：留在最近不跳转，新会话原位接替并成为最近现场的当前会话', async ({ page, request }) => {
  const { workspace } = await createProject(request, '最近归属项目');
  await createSessionByApi(request, 'recent-reset', '最近重置', workspace.workspaceId);
  await page.reload();
  await openPanel(page, 'workspace');
  const recent = page.locator('.rail-group[data-workspace-id="recent"]');
  await selectWorkspace(page, '最近');
  await recent.getByRole('button', { name: '最近重置', exact: true }).click();
  await expect(recent.locator('.rail-folder')).toHaveClass(/active/u);
  await sendIn(page, '最近重置', '最近里的历史');

  const palette = page.getByRole('dialog', { name: '快速跳转' });
  await page.keyboard.press('ControlOrMeta+K');
  await palette.getByRole('combobox').fill('重置当前');
  await expect(palette.getByRole('option', { name: /重置当前会话/u })).toContainText('「最近重置」');
  await page.keyboard.press('Enter');
  await page.getByRole('dialog', { name: '重置「最近重置」' }).getByRole('button', { name: '重置', exact: true }).press('Enter');
  await expect(page.getByRole('dialog', { name: '重置「最近重置」' })).toHaveCount(0);

  const target = panel(page, '最近重置');
  await expect(target).not.toHaveAttribute('data-session-id', 'recent-reset');
  await expect(target.getByLabel('Multivac 草稿')).toBeFocused();
  await expect(recent.locator('.rail-folder')).toHaveClass(/active/u);
  const replacement = (await listSessions(request)).find((session) => session.title === '最近重置' && session.archivedAt === null)!;
  expect(replacement.workspaceId).toBe(workspace.workspaceId);
  await expect(target).toHaveAttribute('data-session-id', replacement.sessionId);
  await expect.poll(async () => (await workspaceScene(request, 'recent')).focusedSessionId).toBe(replacement.sessionId);
  const { slots } = await workspaceScene(request, 'recent');
  expect(slots).toContain(replacement.sessionId);
  expect(slots).not.toContain('recent-reset');
});

test('重置会话不影响另一栏终端的位置、连接和输出', async ({ page, request }) => {
  test.skip(!nativeDesktop);
  test.setTimeout(60_000);
  await createSessionByApi(request, 'reset-with-terminal', '终端旁的会话');
  await page.reload();
  await openPanel(page, 'workspace');
  await ensureWorkspaceRail(page);
  const daily = workspaceRail(page).locator('[data-workspace-id="default"]');
  await daily.getByRole('button', { name: '在「默认工作区」新建会话或终端' }).click();
  await page.getByRole('menu', { name: '新建' }).getByRole('menuitem', { name: /^空白终端/u }).click();
  await startTerminal(page);
  const terminal = page.locator('.terminal-view');
  await expect(terminal).toHaveAttribute('data-connection', 'connected');
  const terminalId = await terminal.getAttribute('data-terminal-id');
  await selectWorkspaceLayout(page, 2);
  await ensureWorkspaceRail(page);
  const row = daily.locator(`[data-terminal-id="${terminalId}"]`);
  await row.hover();
  await row.locator('.rail-more').click();
  await page.getByRole('menu', { name: '终端操作：终端' }).getByRole('menuitem', { name: '放进第 2 栏' }).click();
  await expect(terminal.locator('.slot-tag')).toHaveAttribute('aria-label', '第 2 栏');

  // 用 shell 变量区分原进程与仅回放旧输出的新进程。
  const run = async (command: string) => {
    await terminal.locator('.xterm-helper-textarea').focus();
    await page.keyboard.insertText(command);
    await page.keyboard.press('Enter');
  };
  const output = async () => (await terminal.locator('.xterm-rows > div').allTextContents()).join('\n');
  await run('marker=alive; echo before-$marker');
  await expect.poll(output).toContain('before-alive');
  await sendIn(page, '终端旁的会话', '保留另一栏终端');
  await (await openResetItem(page, '终端旁的会话')).click();
  const card = page.getByRole('dialog', { name: '重置「终端旁的会话」' });
  await card.getByRole('button', { name: '重置', exact: true }).click();
  await expect(card).toHaveCount(0);
  const target = panel(page, '终端旁的会话');
  await expect(target).not.toHaveAttribute('data-session-id', 'reset-with-terminal');
  await expect(target.getByLabel('Multivac 草稿')).toBeFocused();
  await expect(terminal).toBeVisible();
  await expect(terminal).toHaveAttribute('data-terminal-id', terminalId!);
  await expect(terminal.locator('.slot-tag')).toHaveAttribute('aria-label', '第 2 栏');
  await expect(terminal).toHaveAttribute('data-connection', 'connected');
  await expect.poll(output).toContain('before-alive');
  await run('echo after-$marker');
  await expect.poll(output).toContain('after-alive');
});
