import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { ensureWorkspaceRail, fakeApiRoot, openPanel, resetE2eState, expandTaskDetail } from './test-state.js';

async function jump(page: Page, title: string) {
  await page.keyboard.press('ControlOrMeta+K');
  const palette = page.getByRole('dialog', { name: '快速跳转' });
  await palette.getByRole('combobox').fill(title);
  await expect(palette.getByRole('option').first().locator('strong')).toHaveText(title);
  await page.keyboard.press('Enter');
}
/** 任务会话不在快速跳转中单独列出：跳到任务详情，再从详情打开任务会话。 */
async function openTaskSession(page: Page, title: string) {
  await page.keyboard.press('ControlOrMeta+K');
  const palette = page.getByRole('dialog', { name: '快速跳转' });
  await palette.getByRole('combobox').fill(title);
  await expect(palette.locator('.palette-title')).toHaveCount(1);
  await expect(palette.locator('.palette-context')).toHaveText('任务');
  await page.keyboard.press('Enter');
  await page.getByRole('complementary', { name: '任务详情' }).getByRole('button', { name: `打开任务会话：${title}`, exact: true }).click();
}
async function startTask(request: APIRequestContext, title: string, projectId?: string) {
  const created = await request.post(`${fakeApiRoot}/api/tasks`, { data: { commandId: crypto.randomUUID(), title, goal: '核对两份资料的依据', ...(projectId ? { projectId } : {}) } });
  expect(created.ok()).toBeTruthy();
  const { task } = await created.json();
  const started = await request.post(`${fakeApiRoot}/api/tasks/${task.taskId}/control`, { data: { commandId: crypto.randomUUID(), revision: task.revision, action: 'start' } });
  expect(started.ok()).toBeTruthy();
  await expect.poll(async () => (await (await request.get(`${fakeApiRoot}/api/tasks/${task.taskId}`)).json()).task.status).toBe('waiting');
  return (await (await request.get(`${fakeApiRoot}/api/tasks/${task.taskId}`)).json()).task;
}
async function prepareWork(request: APIRequestContext) {
  for (const [sessionId, title] of [['work-a', '并排工作甲'], ['work-b', '并排工作乙']]) {
    expect((await request.post(`${fakeApiRoot}/api/sessions`, { data: { sessionId, title } })).ok()).toBeTruthy();
  }
  const saved = await request.put(`${fakeApiRoot}/api/workspaces/default/scene`, { data: { parallelCount: 2, slots: ['work-a', 'work-b'], focusedSessionId: 'work-a', viewMode: 'parallel', widths: { 2: [0.6, 0.4] }, barVisible: true } });
  expect(saved.ok()).toBeTruthy();
  return await saved.json();
}
const workTitles = (page: Page) => page.locator('.workspace-page .conversation-panel:visible h2');
const taskView = (page: Page) => page.getByRole('region', { name: '任务会话视图' });

test.beforeEach(async ({ request }) => { await resetE2eState(request); });

test('查看和切换任务不改工作区现场，刷新后返回与快速跳转都恢复并排列宽及草稿', async ({ page, request }, testInfo) => {
  await prepareWork(request);
  await page.goto('/'); await openPanel(page, 'workspace');
  await expect(workTitles(page)).toHaveText(['并排工作甲', '并排工作乙']);
  const composer = page.locator('.workspace-page .conversation-panel[data-session-id="work-a"]').getByLabel('Multivac 草稿');
  await composer.fill('工作会话未发送的草稿');
  const split = await page.getByRole('separator').getAttribute('aria-valuenow');
  const before = await (await request.get(`${fakeApiRoot}/api/workspaces/default/scene`)).json();
  const task = await startTask(request, '独占任务甲');
  await startTask(request, '独占任务乙');
  await openPanel(page, 'management');
  await page.getByRole('complementary', { name: '管理导航' }).getByRole('button', { name: '任务', exact: true }).click();
  await page.getByRole('button', { name: '查看任务：独占任务甲', exact: true }).click();
  const inspector = page.getByRole('complementary', { name: '任务详情' });
  await expandTaskDetail(page);
  // 现行执行方式不在界面展示，由服务端运行记录核对；界面只展示执行目录。
  expect((await (await request.get(`${fakeApiRoot}/api/tasks/${task.taskId}`)).json()).runs[0].executionMode).toBe('workspace');
  await expect(inspector.locator('.task-exec-path')).toBeVisible();
  await expect(inspector).not.toContainText('旧原生隔离方式');
  await page.getByRole('button', { name: '打开任务会话：独占任务甲', exact: true }).click();
  await expect(taskView(page).getByRole('heading', { name: task.title, exact: true })).toBeVisible();
  await expect(workTitles(page)).toHaveCount(0);
  await expect(taskView(page).getByText('任务会话', { exact: true })).toBeVisible();
  await expect(taskView(page).getByRole('button', { name: '任务会话', exact: true })).toBeEnabled();
  await taskView(page).getByRole('button', { name: '查看文件', exact: true }).click();
  await expect(taskView(page).locator('.conversation-original')).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('task-view.png') });
  await expect.poll(async () => (await (await request.get(`${fakeApiRoot}/api/workspaces/default/scene`)).json())).toEqual(before);
  await openTaskSession(page, '独占任务乙');
  await expect(taskView(page).getByRole('heading', { name: '独占任务乙', exact: true })).toBeVisible();
  await page.reload();
  await expect(taskView(page).getByRole('heading', { name: '独占任务乙', exact: true })).toBeVisible();
  await taskView(page).getByRole('button', { name: '返回工作区', exact: true }).click();
  await expect(workTitles(page)).toHaveText(['并排工作甲', '并排工作乙']);
  await expect(page.getByRole('separator')).toHaveAttribute('aria-valuenow', split!);
  await expect(composer).toHaveValue('工作会话未发送的草稿');
  await ensureWorkspaceRail(page);
  const rail = page.getByRole('complementary', { name: '工作区会话导航' });
  await expect(rail.locator('.rail-group[data-workspace-id="default"]').getByRole('button', { name: '并排工作甲', exact: true })).toBeVisible();
  await expect(rail.getByRole('button', { name: /独占任务/u })).toHaveCount(0);
  await openTaskSession(page, '独占任务甲');
  await expect(taskView(page)).toBeVisible();
  await jump(page, '并排工作乙');
  await expect(workTitles(page)).toHaveText(['并排工作甲', '并排工作乙']);
  await expect(page.locator('.workspace-page .conversation-panel.active h2')).toHaveText('并排工作乙');
  await expect(page.getByRole('separator')).toHaveAttribute('aria-valuenow', split!);
  await page.screenshot({ path: testInfo.outputPath('returned-parallel.png') });
});

test('只有任务会话时侧栏与主区域都显示没有会话，快速跳转只列任务', async ({ page, request }) => {
  await startTask(request, '仅有任务会话');
  await page.goto('/'); await openPanel(page, 'workspace');
  await ensureWorkspaceRail(page);
  const group = page.getByRole('complementary', { name: '工作区会话导航' }).locator('.rail-group[data-workspace-id="default"]');
  await expect(group.locator('.rail-empty')).toHaveText('还没有会话或终端');
  await expect(group.locator('.rail-item')).toHaveCount(0);
  await expect(page.locator('.workspace-empty h2')).toHaveText(/还没有会话$/u);
  await openTaskSession(page, '仅有任务会话');
  await expect(taskView(page).getByRole('heading', { name: '仅有任务会话', exact: true })).toBeVisible();
});

test('跨项目查看任务不切换原工作区，侧栏上下文反映任务，另一个窗口保持并排', async ({ page, request, context }) => {
  await prepareWork(request);
  const project = await (await request.post(`${fakeApiRoot}/api/projects`, { data: { name: '任务项目' } })).json();
  const task = await startTask(request, '跨项目任务', project.project.projectId);
  const before = await (await request.get(`${fakeApiRoot}/api/workspaces/default/scene`)).json();
  await page.goto('/'); await openPanel(page, 'workspace');
  const other = await context.newPage(); await other.goto('/'); await openPanel(other, 'workspace');
  await openTaskSession(page, task.title);
  await expect(taskView(page)).toBeVisible();
  await openTaskSession(page, task.title);
  await expect(workTitles(other)).toHaveText(['并排工作甲', '并排工作乙']);
  await page.keyboard.press('ControlOrMeta+J');
  const sidebar = page.locator('.multivac-sidebar');
  const sent = page.waitForRequest(item => item.method() === 'POST' && new URL(item.url()).pathname === '/api/assistant/turns');
  await sidebar.getByLabel('Multivac 草稿').fill('内部工具：get_current_view#task-view {}'); await sidebar.getByLabel('发送消息').click();
  const payload = (await sent).postDataJSON();
  expect(payload.view.workspace.workspaceId).toBe(project.workspace.workspaceId);
  expect(payload.view.workspace.scene.focusedSessionId).toBe(task.sessionId);
  expect(payload.view.workspace.taskSession).toEqual({ sessionId: task.sessionId, taskId: task.taskId });
  expect(payload.contextRefs).toEqual([{ kind: 'workspace-session', sessionId: task.sessionId }]);
  const reply = sidebar.locator('article.chat-row.assistant').last();
  await expect(reply).toContainText('当前视图：独立查看任务会话');
  await expect(reply.getByRole('button', { name: '跨项目任务', exact: true }).first()).toBeVisible();
  await page.keyboard.press('ControlOrMeta+J');
  await taskView(page).getByRole('button', { name: '返回工作区', exact: true }).click();
  await expect(workTitles(page)).toHaveText(['并排工作甲', '并排工作乙']);
  expect(await page.evaluate(() => localStorage.getItem('multivac.workspace.current'))).not.toBe(project.workspace.workspaceId);
  expect(await (await request.get(`${fakeApiRoot}/api/workspaces/default/scene`)).json()).toEqual(before);
  await other.close();
});

test('离开模型页确认期间任务会话被归档，留在来源页且仍可后退', async ({ page, request }) => {
  const task = await startTask(request, '跨窗口归档');
  const { sessions } = await (await request.get(`${fakeApiRoot}/api/sessions?workspace=all`)).json();
  const session = sessions.find((item: { sessionId: string }) => item.sessionId === task.sessionId);
  const event = {
    type: 'session.changed', change: 'archived', seq: 1, origin: { windowId: 'other', commandId: null },
    session: { ...session, archivedAt: new Date().toISOString() },
  };
  const archive = Promise.withResolvers<void>();
  await page.route('**/api/events?*', async route => {
    await archive.promise;
    await route.fulfill({ contentType: 'text/event-stream', body: `event: workbench-event\ndata: ${JSON.stringify(event)}\n\n` });
  });
  await page.goto('/');
  await expect(page.locator('.work-surface').first().getByLabel('Multivac 草稿')).toBeEditable();
  await openTaskSession(page, task.title);
  await expect(taskView(page)).toBeVisible();
  await openPanel(page, 'management');
  await page.getByRole('complementary', { name: '管理导航' }).getByRole('button', { name: '模型', exact: true }).click();
  await page.getByRole('button', { name: '编辑', exact: true }).click();
  await page.getByLabel('显示名称').fill('触发离开确认');
  await openPanel(page, 'workspace');
  const discard = page.getByRole('button', { name: '放弃并离开' });
  await expect(discard).toBeVisible();
  archive.resolve();
  await expect(page.locator('.task-session-view')).toContainText('任务会话不存在或已归档');
  await discard.click();
  await expect(page.locator('.shell-navigation-error')).toContainText('已归档');
  await expect(page.getByRole('complementary', { name: '管理导航' }).locator('[aria-current="page"]')).toContainText('模型');
  await page.locator('.shell-header').dispatchEvent('mousedown', { button: 3 });
  await expect(page.getByRole('main', { name: '任务', exact: true })).toBeVisible();
});
