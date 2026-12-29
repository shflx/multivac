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
  await page.getByRole('button', { name: `展开子任务：${parent.title}` }).click();
  const card = page.locator(`.task-list-row[data-task-id="${child.taskId}"]`);
  await expect(card).not.toContainText('准备登录接口');
  await expect(card).not.toContainText('上线账号功能');
  await expect(page.locator('.task-tree-parent')).toHaveCount(0);
  await page.getByRole('textbox', { name: '搜索任务', exact: true }).fill(child.title);
  await expect(page.locator('.task-tree-parent')).toContainText(parent.title);
  await expect(page.locator('.task-list-row')).not.toContainText('准备登录接口');
  await page.getByRole('textbox', { name: '搜索任务', exact: true }).fill('');
  await expect(card).not.toContainText('已取消 0');
  await card.getByRole('button', { name: `查看任务：${child.title}`, exact: true }).click();
  const inspector = page.getByRole('complementary', { name: '任务详情' });
  // 侧栏详情直接展示最近进展（最多十条），长目标可在侧栏内展开。
  await expect(inspector.locator('.task-events li')).toHaveCount(7);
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
  // Esc 从完整详情先退回侧栏详情，再关闭详情回到总览。
  await inspector.focus(); await page.keyboard.press('Escape');
  await expect(inspector.getByRole('button', { name: '返回任务', exact: true })).toHaveCount(0);
  await expect(inspector).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(inspector).toHaveCount(0);
  await expect(card.getByText('等待「准备登录接口」进入审核中或已完成', { exact: true })).toHaveCount(1);
  await page.getByRole('button', { name: `收起子任务：${parent.title}` }).click();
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
  await page.locator('.task-panel-toolbar').getByRole('button', { name: '新建任务', exact: true }).click();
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

test('未完成超过百项时在已完成分组前加载更多并独立显示数量', async ({ page, request }, testInfo) => {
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
  const upcoming = page.getByRole('region', { name: '待开始', exact: true });
  const more = page.getByRole('button', { name: '加载更多任务', exact: true });
  await expect(done.locator('.task-group-count')).toHaveText('12');
  await expect(done.locator('.task-list-row')).toHaveCount(0);
  await expect(upcoming.locator('.task-group-count')).toHaveText('100+');
  await expect(page.getByLabel('任务数量')).toHaveText('当前显示 112 / 117 个任务');
  await expect(page.getByText('还有 5 个未加载')).toHaveCount(1);
  await expect(page.getByRole('region', { name: '执行中', exact: true })).toHaveCount(0);
  await expect(page.locator('.task-group.upcoming + .task-list-footer + .task-group.done')).toHaveCount(1);
  await more.scrollIntoViewIfNeeded();
  await expect(more).toBeInViewport();
  await page.screenshot({ path: testInfo.outputPath('task-list-footer.png'), animations: 'disabled' });
  await more.click();
  await expect(upcoming.locator('.task-list-row')).toHaveCount(105);
  await expect(page.locator('.task-panel')).toBeFocused();
  await expect(page.getByLabel('任务数量')).toHaveText('当前显示 117 / 117 个任务');
  await expect(more).toHaveCount(0);
  await done.getByRole('button', { name: /^已完成/ }).click();
  await expect(done.locator('.task-list-row')).toHaveCount(12);
  await page.getByRole('button', { name: '任务处理方式：全部任务' }).click();
  await page.getByRole('option', { name: '我来处理' }).click();
  await expect(page.getByLabel('任务数量')).toHaveText('当前显示 12 / 12 个任务');
  await expect(upcoming).toHaveCount(0);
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

test('仅有已完成任务时折叠隐藏分页，展开后失败可重试且保留已读页', async ({ page, request }, testInfo) => {
  await resetE2eState(request);
  for (let i = 1; i <= 102; i++) {
    const title = `已办 ${i}`;
    const { task } = await (await request.post(`${fakeApiRoot}/api/tasks`, { data: { commandId: crypto.randomUUID(), title, goal: title, humanOnly: true } })).json();
    expect((await request.post(`${fakeApiRoot}/api/tasks/${task.taskId}/confirm-completion`, { data: { commandId: crypto.randomUUID(), revision: task.revision } })).ok()).toBeTruthy();
  }
  await page.goto('/'); await openPanel(page, 'management');
  await page.getByRole('complementary', { name: '管理导航' }).getByRole('button', { name: '任务', exact: true }).click();
  const done = page.getByRole('region', { name: '已完成', exact: true });
  const toggle = done.getByRole('button', { name: /^已完成/ });
  const more = page.getByRole('button', { name: '加载更多任务' });
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await page.screenshot({ path: testInfo.outputPath('collapsed.png') });
  await expect(more).toHaveCount(0);
  await toggle.click();
  await expect(done.locator('.task-list-row')).toHaveCount(100);
  await expect(done.locator('.task-group-count')).toHaveText('100+');
  await expect(done.getByRole('button', { name: '加载更多任务' })).toBeVisible();
  await page.route(url => url.pathname === '/api/tasks' && url.searchParams.get('offset') === '100', route => route.fulfill({ status: 503, json: { error: { code: 'INTERNAL_ERROR', message: '分页暂不可用' } } }), { times: 1 });
  await more.click();
  await expect(page.getByText('分页暂不可用')).toBeVisible();
  await expect(done.locator('.task-list-row')).toHaveCount(100);
  await toggle.click();
  await expect(more).toHaveCount(0);
  await toggle.click();
  await more.click();
  await expect(done.locator('.task-list-row')).toHaveCount(102);
  await expect(page.locator('.task-panel')).toBeFocused();
  await expect(more).toHaveCount(0);
  await toggle.click(); await toggle.click();
  await expect(done.locator('.task-group-count')).toHaveText('102');
  await done.getByRole('button', { name: '查看任务：已办 1', exact: true }).click();
  await expect(page.getByRole('complementary', { name: '任务详情' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('complementary', { name: '任务详情' })).toHaveCount(0);
  await page.getByRole('textbox', { name: '搜索任务' }).fill('不存在的任务');
  await expect(page.getByText('没有符合筛选条件的任务')).toBeVisible();
  await expect(done).toHaveCount(0);
});

test('已结束范围首次读取失败后重试恢复两个范围', async ({ page, request }) => {
  await resetE2eState(request);
  for (const title of ['待办', '取消']) {
    const { task } = await (await request.post(`${fakeApiRoot}/api/tasks`, { data: { commandId: crypto.randomUUID(), title, goal: title } })).json();
    if (title === '取消') expect((await request.post(`${fakeApiRoot}/api/tasks/${task.taskId}/control`, { data: { commandId: crypto.randomUUID(), revision: task.revision, action: 'cancel' } })).ok()).toBeTruthy();
  }
  const finished = (url: URL) => url.pathname === '/api/tasks' && url.searchParams.get('statuses') === 'done,cancelled';
  await page.route(finished, route => route.fulfill({ status: 503, json: { error: { code: 'INTERNAL_ERROR', message: '已结束列表暂不可用' } } }));
  await page.goto('/'); await openPanel(page, 'management');
  await page.getByRole('complementary', { name: '管理导航' }).getByRole('button', { name: '任务', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('已结束列表暂不可用');
  await page.unroute(finished);
  await page.getByRole('button', { name: '重试读取任务' }).click();
  await expect(page.getByLabel('任务数量')).toHaveText('当前显示 2 / 2 个任务');
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect(page.getByRole('region', { name: '待开始' })).toContainText('待办');
  await expect(page.getByRole('region', { name: '已完成' }).locator('.task-group-count')).toHaveText('1');
});

test('唯一已取消任务仍有活跃运行时只显示执行中，不显示空的已完成分组', async ({ page, request }) => {
  await resetE2eState(request);
  const { task } = await (await request.post(`${fakeApiRoot}/api/tasks`, { data: { commandId: crypto.randomUUID(), title: '核查运行', goal: '核查运行' } })).json();
  const url = `${fakeApiRoot}/api/tasks/${task.taskId}`;
  const detail = async () => (await request.get(url)).json();
  const control = (action: string, revision: number) => request.post(`${url}/control`, { data: { commandId: crypto.randomUUID(), action, revision } });
  const gate = `${fakeApiRoot}/api/__e2e/assistant/prompt-completion`;
  let cancel: ReturnType<typeof control>;
  await request.post(`${gate}/arm`);
  try {
    await control('start', task.revision);
    await expect.poll(async () => (await detail()).task.status).toBe('running');
    const snapshot = await (await request.get(`${fakeApiRoot}/api/runs?activeOnly=true&offset=0&limit=100`)).json();
    await page.route(url => url.pathname === '/api/runs', route => route.fulfill({ json: snapshot }));
    cancel = control('cancel', (await detail()).task.revision);
    await expect.poll(async () => (await detail()).runs[0].stopIntent).toBe('cancel');
  } finally {
    await request.post(`${gate}/release`);
  }
  expect((await cancel).ok()).toBeTruthy();
  await expect.poll(async () => (await detail()).task.status).toBe('cancelled');
  await page.goto('/'); await openPanel(page, 'management');
  await page.getByRole('complementary', { name: '管理导航' }).getByRole('button', { name: '任务', exact: true }).click();
  await expect(page.getByRole('region', { name: '执行中', exact: true })).toContainText(task.title);
  await expect(page.getByLabel('任务数量')).toContainText('1 / 1');
  await expect(page.getByRole('region', { name: '已完成', exact: true })).toHaveCount(0);
});
