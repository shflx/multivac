import { test, expect } from '@playwright/test';
import { fakeApiRoot, openPanel, resetE2eState, expandTaskDetail } from './test-state.js';

test('概览精简关系并保留排队等待，详情保留长目标与完整进展，更多操作支持 Esc 返回焦点', async ({ page, request }, testInfo) => {
  await resetE2eState(request);
  const create = async (title: string, fields = {}) => (await (await request.post(`${fakeApiRoot}/api/tasks`, { data: { commandId: crypto.randomUUID(), title, goal: title, ...fields } })).json()).task;
  const parent = await create('上线账号功能');
  const dependency = await create('准备登录接口');
  let child = await create('联调登录流程', { parentTaskId: parent.taskId, dependencyIds: [dependency.taskId], goal: '验证登录成功和失败的处理。'.repeat(35) });
  for (let i = 0; i < 6; i++) child = (await (await request.patch(`${fakeApiRoot}/api/tasks/${child.taskId}`, { data: { commandId: crypto.randomUUID(), revision: child.revision, patch: i % 2 ? { scope: `参考资料 ${i}` } : { acceptanceCriteria: `核对要点 ${i}` } } })).json()).task;
  await page.goto('/'); await openPanel(page, 'management');
  await page.getByRole('complementary', { name: '管理导航' }).getByRole('button', { name: '任务', exact: true }).click();
  const card = page.locator(`.task-board-card[data-task-id="${child.taskId}"]`);
  await expect(card).not.toContainText('准备登录接口');
  await expect(card).not.toContainText('上线账号功能');
  await page.getByRole('button', { name: '任务列表', exact: true }).click();
  await expect(page.locator('.task-tree-parent')).toHaveCount(0);
  await page.getByRole('textbox', { name: '搜索任务', exact: true }).fill(child.title);
  await expect(page.locator('.task-tree-parent')).toContainText(parent.title);
  await expect(page.locator('.task-list-row')).not.toContainText('准备登录接口');
  await page.getByRole('textbox', { name: '搜索任务', exact: true }).fill('');
  await page.getByRole('button', { name: '任务看板', exact: true }).click();
  await expect(card).not.toContainText('已取消 0');
  await card.getByRole('button', { name: `查看任务：${child.title}`, exact: true }).click();
  const inspector = page.getByRole('complementary', { name: '任务详情' });
  // 侧栏速览只看最近三条进展，长目标可在侧栏内展开。
  await expect(inspector.locator('.task-events li')).toHaveCount(3);
  await expect(inspector.getByText('暂无成果', { exact: true })).toHaveCount(0);
  await expect(inspector.getByText(child.taskId, { exact: true })).toHaveCount(0);
  const goal = inspector.locator('.task-goal-section .expandable-content');
  await expect(goal).toHaveClass(/clamped/);
  await inspector.getByRole('button', { name: '展开目标', exact: true }).click();
  await expect(goal).not.toHaveClass(/clamped/);
  await inspector.getByRole('button', { name: '收起目标', exact: true }).click();
  await expect(goal).toHaveClass(/clamped/);
  // 完整进展在完整详情中，直接展示全部已读取记录。
  await expect(inspector.getByRole('button', { name: '查看全部进展', exact: true })).toHaveCount(0);
  await inspector.getByRole('button', { name: /^展开完整详情/ }).first().click();
  await expect(inspector.getByRole('button', { name: '返回任务', exact: true })).toBeVisible();
  // 完整详情展示目标全文，不再限高。
  await expect(inspector.locator('.task-goal-section .expandable-content')).toHaveCount(0);
  await expect(inspector.locator('.task-events li')).toHaveCount(7);
  await expect(inspector.getByRole('button', { name: '查看全部进展', exact: true })).toHaveCount(0);
  await expect(inspector.getByRole('button', { name: `删除任务：${child.title}` })).toHaveCount(0);
  const more = inspector.getByRole('button', { name: '更多任务操作', exact: true });
  await more.click(); await page.keyboard.press('Escape');
  await expect(more).toBeFocused(); await expect(more).toHaveAttribute('aria-expanded', 'false');
  await expect(inspector).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('task-density-wide.png'), animations: 'disabled' });
  await page.setViewportSize({ width: 900, height: 760 });
  await expect(inspector).toBeVisible();
  expect(await inspector.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('task-density-narrow.png'), animations: 'disabled' });
  const queued = await request.post(`${fakeApiRoot}/api/tasks/${child.taskId}/control`, { data: { commandId: crypto.randomUUID(), revision: child.revision, action: 'start' } });
  expect(queued.ok()).toBeTruthy();
  // Esc 从完整详情一步关闭详情回到任务页。
  await inspector.focus(); await page.keyboard.press('Escape');
  await expect(inspector).toHaveCount(0);
  await expect(card.getByText('等待「准备登录接口」进入审核中或已完成', { exact: true })).toHaveCount(1);
  await page.getByRole('button', { name: '任务列表', exact: true }).click();
  // 父任务也在列表中时，子任务只在展开父任务后缩进出现。
  await expect(page.locator('.task-list-row').filter({ hasText: child.title })).toHaveCount(0);
  await page.getByRole('button', { name: `展开子任务：${parent.title}`, exact: true }).click();
  await expect(page.locator('.task-list-row').filter({ hasText: child.title })).toContainText('等待「准备登录接口」进入审核中或已完成');
  const current = (await (await request.get(`${fakeApiRoot}/api/tasks/${child.taskId}`)).json()).task;
  const cancelled = await request.post(`${fakeApiRoot}/api/tasks/${child.taskId}/control`, { data: { commandId: crypto.randomUUID(), revision: current.revision, action: 'cancel' } });
  expect(cancelled.ok()).toBeTruthy();
  await expect.poll(async () => (await (await request.get(`${fakeApiRoot}/api/tasks/${child.taskId}`)).json()).runs[0].stopConfirmed).toBe(true);
});

test('任务操作菜单支持鼠标取消，键盘离开和 Esc 关闭后不丢动作', async ({ page, request }, testInfo) => {
  await resetE2eState(request);
  await page.goto('/'); await openPanel(page, 'management');
  await page.getByRole('complementary', { name: '管理导航' }).getByRole('button', { name: '任务', exact: true }).click();
  await page.getByRole('button', { name: '新建任务', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '创建任务', exact: true });
  const title = '核对菜单取消操作';
  await dialog.getByLabel('任务名称', { exact: true }).fill(title);
  await dialog.getByLabel('目标说明', { exact: true }).fill('核对资料。\n内部工具：request_task_input#menu-ask {"question":"采用哪份资料？"}');
  await dialog.getByRole('button', { name: '创建任务', exact: true }).click();
  const inspector = page.getByRole('complementary', { name: '任务详情', exact: true });
  await inspector.getByRole('button', { name: `启动任务：${title}`, exact: true }).click();
  // 澄清请求在任务里只记录并引导到 Inbox。
  await expect(inspector.locator('.task-request-notice')).toContainText('需要你回应');
  const more = inspector.getByRole('button', { name: '更多任务操作', exact: true });
  const menu = inspector.getByRole('group', { name: '更多任务操作', exact: true });
  const cancel = menu.getByRole('button', { name: `取消任务：${title}`, exact: true });
  await more.press('Enter');
  await expect(menu.getByRole('button', { name: '暂停任务', exact: true })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(more).toBeFocused();
  await expect(menu).toHaveCount(0);
  await more.press('Enter');
  await page.keyboard.press('Shift+Tab');
  await expect(menu).toHaveCount(0);
  await expect(more).toHaveAttribute('aria-expanded', 'false');
  await more.click();
  await page.screenshot({ path: testInfo.outputPath('task-menu-before-cancel.png'), animations: 'disabled' });
  // Safari 需保留菜单内的焦点到 click，不能在按下鼠标时先卸载取消按钮。
  await cancel.click();
  await page.getByRole('dialog', { name: `取消「${title}」`, exact: true }).getByRole('button', { name: '取消任务', exact: true }).click();
  await expect(inspector.locator('.task-state-control .task-status')).toHaveText('已取消');
  await expect(inspector.locator('.task-request-notice')).toHaveCount(0);
  await expect(more).toBeFocused();
  await expect(menu).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath('task-menu-after-cancel.png'), animations: 'disabled' });
});

test('看板在已完成列内展开较早完成任务，吸底条提示剩余数量并加载下一页', async ({ page, request }, testInfo) => {
  await resetE2eState(request);
  const create = async (title: string, fields = {}) => (await (await request.post(`${fakeApiRoot}/api/tasks`, { data: { commandId: crypto.randomUUID(), title, goal: title, ...fields } })).json()).task;
  for (let i = 0; i < 105; i++) await create(`待办事项 ${i + 1}`);
  for (let i = 0; i < 12; i++) {
    const task = await create(`已办事项 ${i + 1}`, { humanOnly: true });
    expect((await request.post(`${fakeApiRoot}/api/tasks/${task.taskId}/confirm-completion`, { data: { commandId: crypto.randomUUID(), revision: task.revision } })).ok()).toBeTruthy();
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/'); await openPanel(page, 'management');
  await page.getByRole('complementary', { name: '管理导航' }).getByRole('button', { name: '任务', exact: true }).click();
  const done = page.getByRole('region', { name: '已完成', exact: true });
  await expect(done.locator('.task-board-card')).toHaveCount(5);
  await expect(page.getByRole('region', { name: '执行中', exact: true })).toContainText('暂无任务');
  const older = done.getByRole('button', { name: '显示更早完成的 7 个任务', exact: true });
  await expect(older).toHaveAttribute('aria-expanded', 'false');
  await older.click();
  await expect(done.locator('.task-board-card')).toHaveCount(12);
  await expect(done.getByRole('button', { name: '收起更早完成的任务', exact: true })).toHaveAttribute('aria-expanded', 'true');

  // 吸底条在长列中途保持可见，无需滚到最高一列末尾。
  const more = page.getByRole('group', { name: '更多任务', exact: true });
  await expect(more).toContainText('还有 17 个任务未加载');
  await page.locator('.task-panel-main').evaluate((element) => { element.scrollTop = 3000; });
  await expect(more).toBeInViewport();
  await page.screenshot({ path: testInfo.outputPath('task-board-load-more.png'), animations: 'disabled' });
  await more.getByRole('button', { name: '加载更多任务', exact: true }).click();
  await expect(page.getByRole('region', { name: '未开始', exact: true }).locator('.task-board-card')).toHaveCount(105);
  await expect(more).toHaveCount(0);
  await expect(page.locator('.task-panel')).toBeFocused();
  await expect(page.getByRole('region', { name: '执行中', exact: true })).toContainText('暂无任务');
});

test('列表末尾展开较早完成任务，居中加载更多并显示数量', async ({ page, request }, testInfo) => {
  await resetE2eState(request);
  const create = async (title: string, fields = {}) => (await (await request.post(`${fakeApiRoot}/api/tasks`, { data: { commandId: crypto.randomUUID(), title, goal: title, ...fields } })).json()).task;
  for (let i = 0; i < 105; i++) await create(`待办事项 ${i + 1}`);
  for (let i = 0; i < 12; i++) {
    const task = await create(`已办事项 ${i + 1}`, { humanOnly: true });
    expect((await request.post(`${fakeApiRoot}/api/tasks/${task.taskId}/confirm-completion`, { data: { commandId: crypto.randomUUID(), revision: task.revision } })).ok()).toBeTruthy();
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/'); await openPanel(page, 'management');
  await page.getByRole('complementary', { name: '管理导航' }).getByRole('button', { name: '任务', exact: true }).click();
  await page.getByRole('button', { name: '任务列表', exact: true }).click();
  const footer = page.locator('.task-list-footer');
  // 看板的吸底胶囊不在列表中出现，加载更多与数量居中放在列表末尾。
  await expect(page.locator('.task-load-more')).toHaveCount(0);
  await expect(footer.getByLabel('任务数量')).toHaveText('当前显示 93 / 117 个任务');
  await expect(footer).toContainText('还有 17 个未加载');
  const older = page.getByRole('button', { name: '显示更早完成的 7 个任务', exact: true });
  await expect(older).toHaveAttribute('aria-expanded', 'false');
  await page.locator('.task-panel-main').evaluate((element) => { element.scrollTop = element.scrollHeight; });
  await page.screenshot({ path: testInfo.outputPath('task-list-footer.png'), animations: 'disabled' });
  await older.click();
  await expect(footer.getByLabel('任务数量')).toHaveText('当前显示 100 / 117 个任务');
  await expect(page.getByRole('button', { name: '收起更早完成的任务', exact: true })).toHaveAttribute('aria-expanded', 'true');
  await footer.getByRole('button', { name: '加载更多任务', exact: true }).click();
  await expect(footer.getByLabel('任务数量')).toHaveText('当前显示 117 / 117 个任务');
  await expect(footer.getByRole('button', { name: '加载更多任务', exact: true })).toHaveCount(0);
});

test('完整详情默认展示全部进展，滚动到底自动读取更早记录', async ({ page, request }) => {
  await resetE2eState(request);
  let task = (await (await request.post(`${fakeApiRoot}/api/tasks`, { data: { commandId: crypto.randomUUID(), title: '长进展任务', goal: '产生超过一页的进展记录' } })).json()).task;
  // 交替修改不同属性，避免相邻重复记录被合并。
  for (let index = 0; index < 120; index++) task = (await (await request.patch(`${fakeApiRoot}/api/tasks/${task.taskId}`, { data: { commandId: crypto.randomUUID(), revision: task.revision, patch: index % 2 ? { scope: `范围 ${index}` } : { acceptanceCriteria: `标准 ${index}` } } })).json()).task;
  await page.goto('/'); await openPanel(page, 'management');
  await page.getByRole('complementary', { name: '管理导航' }).getByRole('button', { name: '任务', exact: true }).click();
  await page.getByRole('button', { name: `查看任务：${task.title}`, exact: true }).click();
  await expandTaskDetail(page);
  const inspector = page.getByRole('complementary', { name: '任务详情' });
  const items = inspector.locator('.task-events li:not(.task-events-more)');
  await expect(items).toHaveCount(100);
  await expect(inspector.getByRole('button', { name: /更早进展/ })).toHaveCount(0);
  await inspector.locator('.task-events').evaluate((list) => list.scrollTo(0, list.scrollHeight));
  await expect(items).toHaveCount(121);
  await expect(inspector.locator('.task-events-more')).toHaveCount(0);
});
