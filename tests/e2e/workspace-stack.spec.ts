import { expect, test, type Page } from '@playwright/test';
import { fakeApiRoot, openCreationDialog, openPanel, resetE2eState, workspaceRail, currentWorkspaceGroup, ensureWorkspaceRail, setWorkspaceMode, expectTurnSettled, workspaceLayout, selectWorkspace } from './test-state.js';
import { chooseOption } from './select-helpers.js';

const workspaceBar = (page: Page) => page.locator('.workspace-page');
const panel = (page: Page) => page.locator('.conversation-panel');

async function selectInPanel(page: Page, needle: string): Promise<void> {
  await page.evaluate((text) => {
    const hosts = [...document.querySelectorAll('.conversation-panel [data-quote-entry-id]')];
    for (const host of hosts) {
      const walker = document.createTreeWalker(host, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const index = node.textContent?.indexOf(text) ?? -1;
        if (index < 0) continue;
        (host as HTMLElement).scrollIntoView({ block: 'center' });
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

async function sendInPanel(page: Page, text: string): Promise<void> {
  await panel(page).getByLabel('Multivac 草稿').fill(text);
  await panel(page).getByLabel('发送消息').click();
  await expect(panel(page).locator('article.chat-row.user').filter({ hasText: text })).toHaveCount(1);
  await expectTurnSettled(panel(page));
}

async function drillDown(page: Page, needle: string): Promise<void> {
  await selectInPanel(page, needle);
  await page.getByRole('toolbar', { name: '选中内容操作' }).getByRole('button', { name: '深入一层' }).click();
}

test('最近中的栈式深入与返回保持真实归属和同一会话身份', async ({ page, request }) => {
  await sendInPanel(page, '从最近继续深入');
  await selectWorkspace(page, '最近');
  await workspaceRail(page).locator('[data-workspace-id="recent"]').getByRole('button', { name: '导航结构', exact: true }).click();
  await setWorkspaceMode(page, 'focus');
  await drillDown(page, 'Fake Multivac 已处理当前消息');
  await expect(panel(page).locator('h2')).toHaveText('Fake Multivac 已处理当前消息');
  const childId = await panel(page).getAttribute('data-session-id');
  const listed = await (await request.get(`${fakeApiRoot}/api/sessions?workspace=all`)).json();
  expect(listed.sessions).toHaveLength(2);
  expect(listed.sessions.every((session: { workspaceId: string }) => session.workspaceId === 'default')).toBe(true);
  await panel(page).getByRole('button', { name: '返回父会话' }).click();
  await expect(panel(page).locator('h2')).toHaveText('导航结构');
  await expect.poll(async () => {
    const all = await (await request.get(`${fakeApiRoot}/api/sessions?workspace=all&archived=include`)).json();
    return all.sessions.find((session: { sessionId: string }) => session.sessionId === childId)?.archivedAt;
  }).not.toBeNull();
});

test.beforeEach(async ({ page, request }) => {
  await resetE2eState(request);
  await page.goto('/');
  await openPanel(page, 'workspace');
  await openCreationDialog(page);
  const dialog = page.getByRole('dialog', { name: '新建会话' });
  await dialog.getByLabel('会话名称').fill('导航结构');
  await dialog.getByRole('button', { name: '创建' }).click();
  await expect(dialog).toHaveCount(0);
  await sendInPanel(page, '顶栏只保留两个入口吗？');
});

test('从选中内容深入两层：路径正确、可逐层返回，父会话内容不变，刷新后栈式关系保留', async ({ page, request }) => {
  const parentMessages = await panel(page).locator('article.chat-row').allTextContents();

  await drillDown(page, 'Fake Multivac 已处理当前消息');
  await expect(panel(page)).toHaveCount(1);
  await expect(panel(page).locator('.conversation-path')).toHaveText('栈式路径 · 导航结构 / Fake Multivac 已处理当前消息');
  await panel(page).getByRole('button', { name: '来自父会话的选中内容' }).click();
  await expect(panel(page).locator('.stack-source-popover p')).toHaveText('Fake Multivac 已处理当前消息');
  await page.keyboard.press('Escape');
  await expect(panel(page).locator('.stack-source-popover')).toHaveCount(0);
  await expect(workspaceLayout(page).getByRole('button', { name: '聚焦当前会话' })).toHaveAttribute('aria-pressed', 'true');
  await sendInPanel(page, '展开讲讲子话题');

  // 再深入一层到孙会话。
  await drillDown(page, '已处理');
  await expect(panel(page).locator('.conversation-path')).toContainText('导航结构 / Fake Multivac 已处理当前消息 / 已处理');

  // 子会话出现在列表中并标明层级。
  await ensureWorkspaceRail(page);
  const menu = currentWorkspaceGroup(page);
  await expect(menu.locator('.rail-item')).toHaveCount(3);
  await expect(panel(page).locator('.conversation-path')).toContainText('导航结构 / Fake Multivac 已处理当前消息 / 已处理');
  await ensureWorkspaceRail(page);

  await page.reload();
  await openPanel(page, 'workspace');
  await expect(panel(page).locator('.conversation-path')).toContainText('导航结构 / Fake Multivac 已处理当前消息 / 已处理');

  // 逐层返回，父会话内容不变。
  await panel(page).getByRole('button', { name: '返回父会话' }).click();
  await expect(panel(page).locator('h2')).toHaveText('Fake Multivac 已处理当前消息');
  await expect(panel(page).locator('article.chat-row.user').filter({ hasText: '展开讲讲子话题' })).toHaveCount(1);
  await panel(page).getByRole('button', { name: '返回父会话' }).click();
  await expect(panel(page).locator('h2')).toHaveText('导航结构');
  await expect(panel(page).getByRole('button', { name: '返回父会话' })).toHaveCount(0);
  await expect(panel(page).locator('article.chat-row')).toHaveText(parentMessages);

  // 逐层返回时各层子会话随之归档，列表中只剩父会话；子会话的结论不会写回父会话。
  await ensureWorkspaceRail(page);
  await expect(currentWorkspaceGroup(page).locator('.rail-session-open .nav-label')).toHaveText(['导航结构']);
  await ensureWorkspaceRail(page);
  const sessions = await (await request.get(`${fakeApiRoot}/api/sessions?archived=include`)).json() as {
    sessions: Array<{
      sessionId: string; parentSessionId: string | null; archivedAt: string | null;
      workingDirectory: { kind: string; path: string };
    }>;
  };
  const children = sessions.sessions.filter((session) => session.parentSessionId !== null);
  expect(children).toHaveLength(2);
  expect(children.every((session) => session.archivedAt !== null)).toBe(true);
  // 父会话与各层子会话各有自己的临时工作目录。
  const directories = sessions.sessions.map((session) => session.workingDirectory);
  expect(directories.every((directory) => directory.kind === 'session-temp')).toBe(true);
  expect(new Set(directories.map((directory) => directory.path)).size).toBe(directories.length);
});

test('并排时深入与返回都留在原来那一栏：视图、其他栏与列宽不变，刷新后保持', async ({ page }) => {
  // beforeEach 已有“导航结构”；再建一个会话并切到并排：新会话在第 1 栏，“导航结构”在第 2 栏。
  await openCreationDialog(page);
  const dialog = page.getByRole('dialog', { name: '新建会话' });
  await dialog.getByLabel('会话名称').fill('接口约定');
  await dialog.getByRole('button', { name: '创建' }).click();
  await expect(dialog).toHaveCount(0);
  await setWorkspaceMode(page, 'parallel');
  await expect(panel(page).locator('h2')).toHaveText(['接口约定', '导航结构']);
  const separator = page.getByRole('separator');
  await separator.focus();
  await page.keyboard.press('Shift+ArrowLeft');
  const split = await separator.getAttribute('aria-valuenow');
  expect(Number(split)).toBeLessThan(50);

  await drillDown(page, 'Fake Multivac 已处理当前消息');
  await expect(workspaceLayout(page).getByRole('radio', { name: '并排 2 栏' })).toHaveAttribute('aria-checked', 'true');
  await expect(panel(page).locator('h2')).toHaveText(['接口约定', 'Fake Multivac 已处理当前消息']);
  await expect(panel(page).nth(1)).toHaveClass(/active/);
  await expect(panel(page).nth(1).locator('.slot-tag')).toHaveAttribute('aria-label', '第 2 栏');
  await expect(page.getByRole('separator')).toHaveAttribute('aria-valuenow', split!);

  await page.reload();
  await openPanel(page, 'workspace');
  await expect(panel(page).locator('h2')).toHaveText(['接口约定', 'Fake Multivac 已处理当前消息']);

  await panel(page).nth(1).getByRole('button', { name: '返回父会话' }).click();
  await expect(workspaceLayout(page).getByRole('radio', { name: '并排 2 栏' })).toHaveAttribute('aria-checked', 'true');
  await expect(panel(page).locator('h2')).toHaveText(['接口约定', '导航结构']);
  await expect(panel(page).nth(1)).toHaveClass(/active/);
  await expect(page.getByRole('separator')).toHaveAttribute('aria-valuenow', split!);
});

test('深入后选中内容作为来自父会话的引用出现在子会话输入区，发送时带上，刷新后未发送的引用仍在', async ({ page }) => {
  await drillDown(page, 'Fake Multivac 已处理当前消息');
  const child = panel(page);
  await expect(child.locator('h2')).toHaveText('Fake Multivac 已处理当前消息');
  const quote = child.locator('.composer-quote');
  await expect(quote.locator('.quote-source')).toHaveText('来自「导航结构」');
  await expect(quote.locator('p')).toHaveText('Fake Multivac 已处理当前消息');
  await expect(child.getByLabel('Multivac 草稿')).toBeFocused();
  // 子会话标题栏保留来源内容入口，点击可查看完整选中原文。
  await child.getByRole('button', { name: '来自父会话的选中内容' }).click();
  await expect(child.locator('.stack-source-popover p')).toHaveText('Fake Multivac 已处理当前消息');
  await page.keyboard.press('Escape');
  await expect(child.locator('.stack-source-popover')).toHaveCount(0);

  await page.reload();
  await openPanel(page, 'workspace');
  await expect(panel(page).locator('.composer-quote p')).toHaveText('Fake Multivac 已处理当前消息');

  await sendInPanel(page, '这段具体指什么？');
  const sent = panel(page).locator('article.chat-row.user').filter({ hasText: '这段具体指什么？' });
  await expect(sent.locator('.message-quote')).toContainText('Fake Multivac 已处理当前消息');
  await expect(panel(page).locator('.composer-quote')).toHaveCount(0);
});

test('深入后移除引用再发送，与普通发送一致', async ({ page }) => {
  await drillDown(page, 'Fake Multivac 已处理当前消息');
  await panel(page).locator('.composer-quote').getByRole('button', { name: '移除引用' }).click();
  await expect(panel(page).locator('.composer-quote')).toHaveCount(0);
  await sendInPanel(page, '不带引用的追问');
  await expect(panel(page).locator('article.chat-row.user').filter({ hasText: '不带引用的追问' }).locator('.message-quote'))
    .toHaveCount(0);
});

test('子会话仍在运行时返回父会话：停在父会话并提示未能归档，子会话仍在列表中', async ({ page, request }) => {
  await drillDown(page, 'Fake Multivac 已处理当前消息');
  const childTitle = 'Fake Multivac 已处理当前消息';
  await expect(panel(page).locator('h2')).toHaveText(childTitle);

  // 保持子会话运行到归档被拒绝，避免回复在点击返回前已经完成。
  const completion = `${fakeApiRoot}/api/__e2e/assistant/prompt-completion`;
  expect((await request.post(`${completion}/arm`)).ok()).toBe(true);
  try {
    await panel(page).getByLabel('Multivac 草稿').fill('子会话里的一轮');
    await panel(page).getByLabel('发送消息').click();
    await expect(panel(page).locator('article.chat-row.user').filter({ hasText: '子会话里的一轮' })).toHaveCount(1);
    expect((await request.get(`${completion}/entered`)).ok()).toBe(true);
    await panel(page).getByRole('button', { name: '返回父会话' }).click();

    await expect(panel(page).locator('h2')).toHaveText('导航结构');
    await expect(page.locator('.workspace-error')).toContainText(`已返回父会话，但「${childTitle}」未能归档`);
  } finally {
    expect((await request.post(`${completion}/release`)).ok()).toBe(true);
  }
  const sessions = await (await request.get(`${fakeApiRoot}/api/sessions`)).json() as {
    sessions: Array<{ title: string; parentSessionId: string | null }>;
  };
  expect(sessions.sessions.filter((session) => session.parentSessionId !== null).map((session) => session.title))
    .toEqual([childTitle]);
});

test('深入创建的子会话显示父模型及等级，父后续切换与刷新不覆盖继承选择', async ({ page, request }) => {
  const parentId = await panel(page).getAttribute('data-session-id');
  const trigger = panel(page).getByRole('button', { name: '当前会话模型与上下文', exact: true });
  await trigger.click();
  const popup = page.getByLabel('会话模型选择');
  await popup.getByRole('button', { name: /Claude Fixture/ }).click();
  await chooseOption(popup, '推理等级', '高');
  await expect(trigger).toContainText('Claude Fixture');
  await expect(trigger).toContainText('高');
  await page.keyboard.press('Escape');

  await drillDown(page, 'Fake Multivac 已处理当前消息');
  await expect(panel(page)).not.toHaveAttribute('data-session-id', parentId!);
  const childId = await panel(page).getAttribute('data-session-id');
  await expect(trigger).toContainText('Claude Fixture');
  await expect(trigger).toContainText('高');
  const childRoot = `${fakeApiRoot}/api/sessions/${childId}/model-selection`;
  const child = (await (await request.get(childRoot)).json()).selection;
  expect(child.profileId).toBe('fixture-anthropic');
  expect(child.thinkingLevel).toBe('high');
  expect(child.availability.available).toBe(true);

  // 父会话主动切回另一个模型，子会话的显示与持久化选择仍独立。
  const parentRoot = `${fakeApiRoot}/api/sessions/${parentId}/model-selection`;
  const parent = (await (await request.get(parentRoot)).json()).selection;
  const changed = await request.post(`${parentRoot}/model`, { data: {
    commandId: `parent-switch:${parentId}`, sessionId: parentId, revision: parent.revision, profileId: 'fixture-openai',
  } });
  expect(changed.ok()).toBe(true);
  expect((await changed.json()).status).toBe('succeeded');
  expect((await (await request.get(childRoot)).json()).selection).toMatchObject({ profileId: 'fixture-anthropic', thinkingLevel: 'high' });
  await page.reload();
  await openPanel(page, 'workspace');
  await expect(panel(page)).toHaveAttribute('data-session-id', childId!);
  await expect(trigger).toContainText('Claude Fixture');
  await expect(trigger).toContainText('高');
  await sendInPanel(page, '使用继承的模型继续深入');
});

test('放大会话后深入：创建回执晚于并排现场时仍在原聚焦位进入子会话', async ({ page, request }) => {
  await openCreationDialog(page);
  const dialog = page.getByRole('dialog', { name: '新建会话' });
  await dialog.getByLabel('会话名称').fill('旁边的会话');
  await dialog.getByRole('button', { name: '创建' }).click();
  await expect(dialog).toHaveCount(0);
  await setWorkspaceMode(page, 'parallel');
  await expect(panel(page).locator('h2')).toHaveText(['旁边的会话', '导航结构']);
  await panel(page).getByRole('heading', { name: '导航结构', exact: true }).dblclick();
  await expect(panel(page).locator('h2')).toHaveText('导航结构');
  const parentId = await panel(page).getAttribute('data-session-id');
  const sceneRoot = `${fakeApiRoot}/api/workspaces/default/scene`;
  await expect.poll(async () => {
    const saved = (await (await request.get(sceneRoot)).json()).scene;
    return [saved.viewMode, saved.focusedSessionId, saved.slots.length];
  }).toEqual(['focus', parentId, 2]);

  // 模型初始化与 HTTP 回执可能较慢；另一个窗口的现场可在创建完成前到达。
  let release!: () => void;
  let entered!: () => void;
  const released = new Promise<void>(resolve => { release = resolve; });
  const entering = new Promise<void>(resolve => { entered = resolve; });
  await page.route('**/api/sessions', async route => {
    if (route.request().method() !== 'POST' || !route.request().postDataJSON().parent) return route.continue();
    const response = await route.fetch();
    entered();
    await released;
    await route.fulfill({ response });
  });
  try {
    await drillDown(page, 'Fake Multivac 已处理当前消息');
    await entering;
    const previous = await (await request.get(sceneRoot)).json();
    const remote = await request.put(sceneRoot, { data: { ...previous.scene, viewMode: 'parallel' } });
    expect(remote.ok()).toBe(true);
    await expect(panel(page).locator('h2')).toHaveText(['旁边的会话', '导航结构']);
    release();
    await expect(panel(page)).toHaveCount(1);
    await expect(panel(page).locator('h2')).toHaveText('Fake Multivac 已处理当前消息');
    const childId = await panel(page).getAttribute('data-session-id');
    await expect(panel(page).locator('.conversation-path')).toContainText('导航结构 / Fake Multivac 已处理当前消息');
    await expect.poll(async () => {
      const saved = await (await request.get(sceneRoot)).json();
      return [saved.scene.viewMode, saved.scene.slots, saved.scene.focusedSessionId];
    }).toEqual(['focus', [previous.scene.slots[0], childId], childId]);
    await page.reload();
    await openPanel(page, 'workspace');
    await expect(panel(page)).toHaveCount(1);
    await expect(panel(page)).toHaveAttribute('data-session-id', childId!);
    await panel(page).getByRole('button', { name: '返回父会话' }).click();
    await expect(panel(page)).toHaveCount(1);
    await expect(panel(page)).toHaveAttribute('data-session-id', parentId!);
  } finally { release(); }
});
