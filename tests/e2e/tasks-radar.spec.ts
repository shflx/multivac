import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { HOST_CAPABILITIES } from '@multivac/contracts';
import { fakeApiRoot, openPanel, resetE2eState } from './test-state.js';

async function openTasks(page: Page) {
  await page.goto('/');
  await openPanel(page, 'management');
  await page.getByRole('complementary', { name: '管理导航' }).getByRole('button', { name: '任务', exact: true }).click();
}

async function create(request: APIRequestContext, title: string, fields = {}) {
  const response = await request.post(`${fakeApiRoot}/api/tasks`, { data: { title, goal: title, commandId: crypto.randomUUID(), ...fields } });
  expect(response.ok()).toBeTruthy();
  return (await response.json()).task;
}

test.beforeEach(async ({ request }) => resetE2eState(request));

test('待处理、执行中、待开始和已完成同时存在时按行动顺序排列', async ({ page, request }) => {
  await create(request, '待开始的任务');
  const done = await create(request, '已完成的任务', { humanOnly: true });
  expect((await request.post(`${fakeApiRoot}/api/tasks/${done.taskId}/confirm-completion`, { data: { commandId: crypto.randomUUID(), revision: done.revision } })).ok()).toBeTruthy();
  const waiting = await create(request, '等待确认');
  expect((await request.post(`${fakeApiRoot}/api/tasks/${waiting.taskId}/requests`, { data: { commandId: crypto.randomUUID(), question: '采用哪份资料？' } })).ok()).toBeTruthy();
  const running = await create(request, '正在核对');
  await request.post(`${fakeApiRoot}/api/__e2e/assistant/prompt-completion/arm`);
  try {
    expect((await request.post(`${fakeApiRoot}/api/tasks/${running.taskId}/control`, { data: { commandId: crypto.randomUUID(), revision: running.revision, action: 'start' } })).ok()).toBeTruthy();
    await openTasks(page);
    await expect(page.locator('.task-group-heading')).toContainText(['需要你处理', '执行中', '待开始', '已完成']);
  } finally {
    await request.post(`${fakeApiRoot}/api/__e2e/assistant/prompt-completion/release`);
  }
});

test('只列有任务的分组，完成组默认收起，筛选项目并展开子任务，关闭详情还焦点', async ({ page, request }) => {
  // 项目不随任务测试数据重置，名称保持唯一，避免重复运行时重名。
  const projectName = `雷达项目-${crypto.randomUUID()}`;
  const { workspace } = await (await request.post(`${fakeApiRoot}/api/projects`, { data: { name: projectName } })).json();
  const projectId = workspace.project.projectId;
  const parent = await create(request, '父事项', { projectId });
  await create(request, '子事项', { projectId, parentTaskId: parent.taskId });
  const done = await create(request, '已核对', { humanOnly: true });
  expect((await request.post(`${fakeApiRoot}/api/tasks/${done.taskId}/confirm-completion`, { data: { commandId: crypto.randomUUID(), revision: done.revision } })).ok()).toBeTruthy();
  await openTasks(page);
  await expect(page.getByRole('complementary', { name: '管理导航' }).getByRole('button', { name: /^(运行|定时安排)$/ })).toHaveCount(0);
  await expect(page.locator('.task-group-heading')).toContainText(['待开始', '已完成']);
  const toggle = page.getByRole('button', { name: /^已完成/ });
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  const completed = page.getByRole('button', { name: '查看任务：已核对' });
  await expect(completed).toHaveCount(0);
  await toggle.click(); await expect(completed).toBeVisible();
  await page.getByRole('button', { name: '任务项目筛选：全部项目' }).click();
  await page.getByRole('option', { name: projectName }).click();
  await expect(completed).toHaveCount(0);
  const child = page.getByRole('button', { name: '查看任务：子事项' });
  await expect(child).toHaveCount(0);
  await page.getByRole('button', { name: '展开子任务：父事项' }).click();
  const rail = page.getByRole('region', { name: '运行与定时' });
  for (const escape of [false, true]) {
    await child.click();
    await expect(rail.getByRole('complementary', { name: '任务详情' })).toBeVisible();
    if (escape) await page.keyboard.press('Escape');
    else await rail.getByRole('button', { name: /^返回进程与定时：/ }).click();
    await expect(rail.getByRole('region', { name: '安排列表' })).toBeVisible();
    await expect(child).toBeFocused();
  }
});

test('查看全部进入执行中，可进入现场并暂停真实运行', async ({ page, request }) => {
  await request.post(`${fakeApiRoot}/api/__e2e/assistant/prompt-completion/arm`);
  const task = await create(request, '运行现场');
  const url = `${fakeApiRoot}/api/tasks/${task.taskId}`;
  try {
    expect((await request.post(`${url}/control`, { data: { commandId: crypto.randomUUID(), revision: task.revision, action: 'start' } })).ok()).toBeTruthy();
    await page.goto('/');
    await page.getByRole('button', { name: /^运行中：/ }).click();
    await page.getByRole('dialog', { name: '运行状态' }).getByRole('button', { name: '查看全部' }).click();
    const running = page.getByRole('region', { name: '执行中', exact: true });
    await expect(running.getByRole('button', { name: '进入现场：运行现场' })).toHaveCount(0);
    await running.getByRole('button', { name: '查看任务：运行现场' }).click();
    await page.getByRole('complementary', { name: '任务详情' }).getByRole('button', { name: '进入现场：运行现场' }).click();
    await expect(page.getByRole('region', { name: '任务会话视图' }).getByRole('heading', { name: '运行现场' })).toBeVisible();
    await openPanel(page, 'management');
    await running.getByRole('button', { name: '暂停：运行现场' }).click();
    await expect.poll(async () => (await (await request.get(url)).json()).runs[0].stopIntent).toBe('pause');
  } finally {
    await request.post(`${fakeApiRoot}/api/__e2e/assistant/prompt-completion/release`);
  }
  await expect.poll(async () => (await (await request.get(url)).json()).task.status).toBe('paused');
});

test('独立服务显示端口，日志返回触发按钮，停止后只留空态', async ({ page, request }) => {
  const sessionId = 'radar-service';
  await request.post(`${fakeApiRoot}/api/sessions`, { data: { sessionId, title: '雷达服务' } });
  const command = `node -e 'console.log("radar-ready");require("node:http").createServer().listen(0,"127.0.0.1")'`;
  const text = `bash执行：${JSON.stringify({ command, mode: 'background', name: '雷达预览' })}`;
  await request.post(`${fakeApiRoot}/api/sessions/${sessionId}/turns`, { data: { commandId: crypto.randomUUID(), assistantSessionId: sessionId, text, contextRefs: [] } });
  const service = async () => (await (await request.get(`${fakeApiRoot}/api/processes`)).json()).processes[0];
  await expect.poll(async () => (await service())?.port).toBeTruthy();
  await openTasks(page);
  await expect(page.locator('.process-rail-port')).toHaveText(`:${(await service()).port}`);
  const log = page.getByRole('button', { name: '查看「雷达预览」日志' });
  await log.click();
  await expect(page.locator('.task-rail pre')).toContainText('radar-ready');
  await page.keyboard.press('Escape'); await expect(log).toBeFocused();
  await page.getByRole('button', { name: '停止「雷达预览」' }).click();
  await expect.poll(async () => (await service()).state).toBe('exited');
  await expect(page.locator('.process-rail')).toContainText('暂无');
});

test('任务依赖的进程须确认影响后停止', async ({ page, request }) => {
  await request.post(`${fakeApiRoot}/api/__e2e/assistant/prompt-completion/arm`);
  try {
    const task = await create(request, '使用预览服务');
    const url = `${fakeApiRoot}/api/tasks/${task.taskId}`;
    await request.post(`${url}/control`, { data: { commandId: crypto.randomUUID(), revision: task.revision, action: 'start' } });
    await expect.poll(async () => (await (await request.get(url)).json()).task.status).toBe('running');
    expect((await request.post(`${fakeApiRoot}/api/__e2e/managed-process`, { data: { taskId: task.taskId } })).ok()).toBeTruthy();
    await openTasks(page);
    const row = page.locator('.process-rail-row');
    await row.getByRole('button', { name: /^停止「/ }).click();
    const confirm = page.getByRole('alert', { name: /^停止「/ });
    await expect(confirm).toContainText('使用预览服务');
    // Esc 只收起确认，不停止进程，也不离开任务页。
    await page.keyboard.press('Escape');
    await expect(confirm).toHaveCount(0);
    await expect(row.getByRole('button', { name: /^停止「/ })).toBeFocused();
    await row.getByRole('button', { name: /^停止「/ }).click();
    await confirm.getByRole('button', { name: '仍然停止' }).click();
    await expect(row).toHaveCount(0);
  } finally {
    await request.post(`${fakeApiRoot}/api/__e2e/assistant/prompt-completion/release`);
  }
});

test('新建定时后开关读回启停，详情原地关闭还焦点', async ({ page }) => {
  // 定时安排不随任务测试数据重置，名称保持唯一，避免重复运行时重名。
  const suffix = crypto.randomUUID();
  const early = `早提醒-${suffix}`;
  await openTasks(page);
  for (const [name, time] of [[`晚提醒-${suffix}`, '20:00'], [early, '08:00']] as const) {
    await page.getByRole('button', { name: '新建定时安排', exact: true }).click();
    const form = page.getByRole('dialog', { name: '新建安排' });
    await form.getByLabel('名称', { exact: true }).fill(name);
    await form.getByLabel('提醒内容').fill(name);
    await form.getByLabel('时间', { exact: true }).fill(time);
    await form.getByRole('button', { name: '保存并启用' }).click();
    await expect(page.getByRole('heading', { name, exact: true })).toBeVisible();
    await page.getByRole('button', { name: /^返回进程与定时：/ }).click();
  }
  const rail = page.getByRole('region', { name: '运行与定时' });
  await expect(rail.locator('.schedule-row').filter({ hasText: suffix }).locator('time')).toHaveCount(2);
  const times = await rail.locator('.schedule-row time').evaluateAll(nodes => nodes.map(node => Date.parse(node.getAttribute('datetime') ?? '')));
  expect(times.every(Number.isFinite)).toBe(true);
  expect(times).toEqual([...times].sort((a, b) => a - b));
  const toggle = rail.getByRole('switch', { name: `${early} 启用` });
  await toggle.click(); await expect(toggle).not.toBeChecked();
  await toggle.click(); await expect(toggle).toBeChecked();
  const trigger = rail.getByRole('button', { name: `查看安排：${early}` });
  for (const escape of [true, false]) {
    await trigger.click();
    await expect(rail.getByRole('region', { name: '安排详情' })).toHaveAttribute('data-schedule-state', 'active');
    if (escape) await page.keyboard.press('Escape');
    else await rail.getByRole('button', { name: /^返回进程与定时：/ }).click();
    await expect(trigger).toBeFocused();
  }
});

test('列表失败独立重试，空进程仅一行，按内容宽切换两栏与单栏', async ({ page }) => {
  const blocked = (url: URL) => ['/api/tasks', '/api/schedules'].includes(url.pathname);
  await page.route(blocked, route => route.abort());
  await openTasks(page);
  const retry = page.getByRole('button', { name: '重试读取任务' });
  await expect(retry).toBeVisible();
  await expect(page.locator('.schedule-rail').getByRole('alert')).toBeVisible();
  await page.unroute(blocked);
  // 定时安排不随任务测试数据重置，独立模拟空列表。
  await page.route('**/api/schedules?**', route => route.fulfill({ json: { items: [], total: 0, nextOffset: null } }));
  await retry.click(); await page.getByRole('button', { name: '刷新安排' }).click();
  await expect(page.getByText('还没有定时安排')).toBeVisible();
  await expect(page.getByText('还没有任务', { exact: true })).toBeVisible();
  await expect(page.locator('.task-group')).toHaveCount(0);
  const processes = page.locator('.process-rail');
  await expect(processes).toContainText('暂无');
  expect(await processes.evaluate(node => node.clientHeight)).toBeLessThan(75);
  const host = processes.locator('summary').filter({ hasText: '本机运行环境' });
  await host.click();
  await expect(processes.locator('.host-check li')).toHaveCount(HOST_CAPABILITIES.length);
  await expect(processes.getByRole('button', { name: '重新检测' })).toBeEnabled();
  await host.click();
  await expect(processes.locator('.host-check')).toBeHidden();
  expect(await processes.evaluate(node => node.clientHeight)).toBeLessThan(75);
  for (const width of [1280, 1120, 900]) {
    await page.setViewportSize({ width, height: 800 });
    const layout = await page.locator('.task-panel-layout').boundingBox();
    const main = await page.locator('.task-panel-main').boundingBox();
    const rail = await page.locator('.task-rail').boundingBox();
    if (layout!.width >= 720) {
      expect(rail!.width).toBe(400);
      expect(rail!.x).toBeGreaterThanOrEqual(main!.x + main!.width - 1);
    } else expect(rail!.y).toBeGreaterThanOrEqual(main!.y + main!.height - 1);
    expect(rail!.x + rail!.width).toBeLessThanOrEqual(width);
    expect(await page.locator('.task-rail').evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
  }
});

test('1280 宽点击任务即可见详情，Esc 逐层返回并把焦点还给触发入口', async ({ page, request }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const linked = await create(request, '逐层前置任务');
  const source = await create(request, '逐层来源任务', { dependencyIds: [linked.taskId] });
  await openTasks(page);

  const row = page.locator('.task-panel-list').getByRole('button', { name: `查看任务：${source.title}`, exact: true });
  await row.click();
  const rail = page.getByRole('region', { name: '运行与定时' });
  const inspector = page.getByRole('complementary', { name: '任务详情' });
  await expect(inspector.getByRole('heading', { name: source.title, exact: true })).toBeInViewport();
  await expect(inspector.getByRole('button', { name: `启动任务：${source.title}` })).toBeInViewport();
  expect((await rail.boundingBox())!.width).toBe(400);

  // 详情内打开的任务叠加在上一层之上，可以返回来源任务。
  await inspector.locator(`[data-opens="task:${linked.taskId}"]`).click();
  await expect(inspector.getByRole('heading', { name: linked.title, exact: true })).toBeVisible();
  await expect(rail.getByRole('button', { name: `返回「${source.title}」` })).toBeVisible();

  // 菜单、完整详情、侧栏详情、上一层、总览依次退出。
  await inspector.getByRole('button', { name: '展开完整详情' }).first().click();
  const back = inspector.getByRole('button', { name: '返回任务', exact: true });
  await expect(back).toBeVisible();
  await expect(page.getByRole('textbox', { name: '搜索任务' })).toBeHidden();
  const more = inspector.getByRole('button', { name: '更多任务操作', exact: true });
  await more.click();
  await page.keyboard.press('Escape');
  await expect(more).toBeFocused();
  await expect(back).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(back).toHaveCount(0);
  await expect(inspector.getByRole('heading', { name: linked.title, exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(inspector.getByRole('heading', { name: source.title, exact: true })).toBeVisible();
  await expect(inspector.locator(`[data-opens="task:${linked.taskId}"]`)).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(inspector).toHaveCount(0);
  await expect(row).toBeFocused();
  await expect(page.getByRole('heading', { name: '任务', exact: true })).toBeVisible();

  // 摘要行跳过中间层直接回到总览；从列表打开则替换，不产生上一层。
  await row.click();
  await inspector.locator(`[data-opens="task:${linked.taskId}"]`).click();
  await rail.getByRole('button', { name: /^返回进程与定时：/ }).click();
  await expect(inspector).toHaveCount(0);
  await expect(rail.getByRole('region', { name: '安排列表' })).toBeVisible();
});

for (const width of [1280, 1440]) {
  test(`${width} 宽在完整详情的关系任务间返回，焦点还给任务行与展开入口`, async ({ page, request }) => {
    await page.setViewportSize({ width, height: 900 });
    const gates = [await create(request, '返回前置甲'), await create(request, '返回前置乙')];
    const parent = await create(request, '返回父任务', { dependencyIds: gates.map((gate) => gate.taskId) });
    const child = await create(request, '返回子任务', { parentTaskId: parent.taskId });
    // 放慢子任务列表，覆盖返回时入口尚未渲染的情况。
    await page.route((url) => url.searchParams.get('parentTaskId') === parent.taskId, async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 400));
      await route.continue();
    });
    await openTasks(page);
    await page.locator('.task-panel-list').getByRole('button', { name: `查看任务：${parent.title}`, exact: true }).click();
    const inspector = page.getByRole('complementary', { name: '任务详情' });
    const heading = (title: string) => inspector.getByRole('heading', { name: title, exact: true });
    const named = inspector.getByRole('button', { name: `返回「${parent.title}」` });
    const collapse = inspector.getByRole('button', { name: '返回任务', exact: true });

    for (const target of [child, gates[1]!]) {
      const entry = inspector.getByRole('button', { name: /^子任务 1 项/ });
      const link = inspector.locator(`.task-relation-row[data-opens="task:${target.taskId}"]`);
      await entry.click();
      await link.click();
      await expect(heading(target.title)).toBeVisible();
      await named.click();
      await expect(heading(parent.title)).toBeVisible();
      await expect(link).toBeFocused();

      // 先退回关系任务的侧栏，再退回父任务的侧栏。
      await link.press('Enter');
      await expect(heading(target.title)).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(collapse).toHaveCount(0);
      await expect(inspector.getByRole('button', { name: '展开完整详情' })).toBeFocused();
      await page.keyboard.press('Escape');
      await expect(heading(parent.title)).toBeVisible();
      await expect(entry).toBeFocused();
    }

    // 入口加载期间用户已把焦点移到别处，加载完成后不抢回。
    await inspector.getByRole('button', { name: /^子任务 1 项/ }).click();
    const link = inspector.locator(`.task-relation-row[data-opens="task:${child.taskId}"]`);
    await link.click();
    await named.click();
    await expect(heading(parent.title)).toBeVisible();
    await expect(link).toHaveCount(0);
    await collapse.focus();
    await expect(link).toBeVisible();
    await expect(collapse).toBeFocused();
  });

  test(`${width} 宽关联任务按打开时的层级返回，焦点不落到指向同一任务的其他入口`, async ({ page, request }) => {
    await page.setViewportSize({ width, height: 900 });
    const gate = await create(request, '层级前置任务');
    const parent = await create(request, '层级父任务');
    const source = await create(request, '层级来源任务', { parentTaskId: parent.taskId, dependencyIds: [gate.taskId] });
    await openTasks(page);
    await page.getByRole('button', { name: `展开子任务：${parent.title}` }).click();
    await page.locator('.task-panel-list').getByRole('button', { name: `查看任务：${source.title}`, exact: true }).click();
    const inspector = page.getByRole('complementary', { name: '任务详情' });
    const heading = (title: string) => inspector.getByRole('heading', { name: title, exact: true });
    const expand = inspector.getByRole('button', { name: '展开完整详情' });
    const collapse = inspector.getByRole('button', { name: '返回任务', exact: true });
    const named = inspector.getByRole('button', { name: `返回「${source.title}」` });

    for (const target of [gate, parent]) {
      const overview = inspector.locator(`.task-overview-row[data-opens="task:${target.taskId}"]`);
      const relation = inspector.locator(`.task-relations .task-relation-link[data-opens="task:${target.taskId}"]`);

      // 侧栏直接打开：具名返回与 Esc 都还给侧栏入口。
      for (const back of [() => named.click(), () => page.keyboard.press('Escape')]) {
        await overview.click();
        await expect(heading(target.title)).toBeVisible();
        await back();
        await expect(heading(source.title)).toBeVisible();
        await expect(overview).toBeFocused();
      }

      // 完整详情打开、退回完整详情：还给关系行。
      await expand.click();
      await relation.click();
      await expect(heading(target.title)).toBeVisible();
      await named.click();
      await expect(collapse).toBeVisible();
      await expect(relation).toBeFocused();

      // 完整详情打开、退回侧栏：Esc 与具名返回都还给展开入口。
      for (const back of [() => page.keyboard.press('Escape'), () => named.click()]) {
        if (await expand.isVisible()) await expand.click();
        await relation.click();
        await expect(heading(target.title)).toBeVisible();
        await page.keyboard.press('Escape');
        await expect(collapse).toHaveCount(0);
        await expect(expand).toBeFocused();
        await back();
        await expect(heading(source.title)).toBeVisible();
        await expect(expand).toBeFocused();
      }
    }

    // 完整详情标题栏的父任务链接与关系行指向同一任务，仍还给标题栏链接。
    await expand.click();
    const crumb = inspector.locator('.task-page-parent');
    await crumb.click();
    await expect(heading(parent.title)).toBeVisible();
    await named.click();
    await expect(crumb).toBeFocused();
  });

  test(`${width} 宽摘要区分读取中、读取失败与真实数量，刷新失败保留旧数量`, async ({ page, request }) => {
    await page.setViewportSize({ width, height: 900 });
    const task = await create(request, '核对摘要');
    let mode: 'pending' | 'failed' | 'ready' = 'pending';
    let release = () => {};
    const pending = new Promise<void>((resolve) => { release = resolve; });
    await page.route((url) => ['/api/schedules', '/api/processes'].includes(url.pathname), async (route) => {
      if (route.request().method() !== 'GET') return route.continue();
      if (mode === 'pending') await pending;
      if (mode === 'failed') return route.abort();
      const url = new URL(route.request().url());
      if (url.pathname === '/api/processes') return route.continue();
      return route.fulfill({ json: { items: [], total: url.searchParams.get('state') === 'active' ? 2 : 0, nextOffset: null } });
    });
    await openTasks(page);
    const row = page.getByRole('button', { name: `查看任务：${task.title}`, exact: true });
    const rail = page.getByRole('region', { name: '运行与定时' });
    const summary = rail.getByRole('button', { name: /^返回进程与定时：/ });
    await row.click();
    await expect(summary).toHaveAccessibleName('返回进程与定时：进程 读取中，定时 读取中');

    mode = 'failed'; release();
    await expect(summary).toHaveAccessibleName('返回进程与定时：进程 读取失败，定时 读取失败');
    await expect(summary).not.toContainText('0');
    expect(await summary.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
    await summary.click();
    await expect(rail.getByRole('region', { name: '安排列表' })).toBeVisible();

    mode = 'ready';
    await rail.getByRole('button', { name: '刷新安排' }).click();
    // 进程会定时自动补读，重试按钮可能已随恢复消失。
    await expect(rail.locator('.process-rail')).toContainText('暂无', { timeout: 15_000 });
    await expect(rail.locator('.schedule-rail .task-rail-count')).toHaveText('2');
    await row.click();
    await expect(summary).toHaveAccessibleName('返回进程与定时：进程 0，定时 2');

    // 已有数量时刷新失败，摘要与总览一样保留旧数量。
    await summary.click();
    mode = 'failed';
    await rail.getByRole('button', { name: '刷新安排' }).click();
    await expect(rail.locator('.schedule-rail').getByRole('alert')).toBeVisible();
    await expect(rail.locator('.process-rail').getByRole('alert')).toBeVisible({ timeout: 15_000 });
    await row.click();
    await expect(summary).toHaveAccessibleName('返回进程与定时：进程 0，定时 2');
  });
}

test('单栏时摘要行写明返回任务列表，返回后焦点还给触发入口', async ({ page, request }) => {
  await page.setViewportSize({ width: 900, height: 800 });
  const task = await create(request, '单栏返回任务');
  const name = `单栏提醒-${crypto.randomUUID()}`;
  expect((await request.post(`${fakeApiRoot}/api/schedules`, { data: {
    commandId: crypto.randomUUID(), name, rule: { kind: 'daily', time: '23:59' }, timeZone: 'UTC', missedPolicy: 'skip', action: { kind: 'reminder', text: '核对资料' },
  } })).ok()).toBeTruthy();
  await openTasks(page);
  const rail = page.getByRole('region', { name: '运行与定时' });
  const back = rail.getByRole('button', { name: /^返回任务列表：进程 \d+，定时 \d+$/ });

  for (const trigger of [page.getByRole('button', { name: `查看任务：${task.title}`, exact: true }), rail.getByRole('button', { name: `查看安排：${name}`, exact: true })]) {
    await trigger.click();
    await expect(back.getByText('返回任务列表', { exact: true })).toBeInViewport();
    await back.hover();
    await expect(page.getByRole('tooltip').getByText('返回任务列表', { exact: true })).toBeVisible();
    await expect(page.getByRole('tooltip').getByText('返回进程与定时', { exact: true })).toBeHidden();
    await back.click();
    await expect(page.locator('.task-panel-main')).toBeVisible();
    await expect(trigger).toBeFocused();
  }

  // 加宽到两栏后，同一入口恢复为返回右栏总览。
  await page.getByRole('button', { name: `查看任务：${task.title}`, exact: true }).click();
  await expect(back).toBeVisible();
  await page.setViewportSize({ width: 1280, height: 800 });
  await expect(rail.getByRole('button', { name: /^返回进程与定时：进程 \d+，定时 \d+$/ })).toBeVisible();
  await expect(rail.getByText('返回任务列表', { exact: true })).toBeHidden();
});

test('搜索只作用于任务，无结果时可清除，不影响定时', async ({ page, request }) => {
  await create(request, '可搜索的任务');
  const name = `固定提醒-${crypto.randomUUID()}`;
  expect((await request.post(`${fakeApiRoot}/api/schedules`, { data: {
    commandId: crypto.randomUUID(), name, rule: { kind: 'daily', time: '23:59' }, timeZone: 'UTC', missedPolicy: 'skip', action: { kind: 'reminder', text: '核对资料' },
  } })).ok()).toBeTruthy();
  await openTasks(page);
  const schedule = page.locator('.schedule-row').filter({ hasText: name });
  await expect(schedule).toBeVisible();

  const search = page.getByRole('textbox', { name: '搜索任务', exact: true });
  await expect(search).toHaveAttribute('placeholder', '搜索任务');
  await search.fill('没有任何匹配');
  await expect(page.getByText(/^没有符合筛选条件的任务/)).toBeVisible();
  await expect(schedule).toBeVisible();
  await page.getByRole('button', { name: '清除搜索与筛选' }).click();
  await expect(search).toHaveValue('');
  await expect(page.getByRole('button', { name: '查看任务：可搜索的任务' })).toBeVisible();
});

test('进入现场按会话与处理方式给出可用、等待说明或不显示', async ({ page, request }) => {
  const idle = await create(request, '尚未启动');
  const human = await create(request, '由我处理', { humanOnly: true });
  const reported = await create(request, '会话已提交说明', { humanOnly: true });
  // 完成说明来自工作会话时，任务自身没有执行会话，进入现场应打开提交说明的会话。
  await request.post(`${fakeApiRoot}/api/sessions`, { data: { sessionId: 'report-session', title: '提交说明的会话' } });
  await page.route('**/api/tasks**', async route => {
    if (route.request().method() !== 'GET') return route.continue();
    const response = await route.fetch();
    const body = await response.json();
    const patch = (task?: { taskId: string }) => {
      if (task && task.taskId === reported.taskId) Object.assign(task, { completionReport: { reportId: 'report', sessionId: 'report-session', summary: '资料已核对', createdAt: new Date().toISOString() } });
    };
    patch(body.task); body.tasks?.forEach(patch);
    await route.fulfill({ response, json: body });
  });
  await openTasks(page);
  const inspector = page.getByRole('complementary', { name: '任务详情' });
  const scene = inspector.getByRole('button', { name: /^进入现场：/ });

  await page.getByRole('button', { name: `查看任务：${idle.title}`, exact: true }).click();
  await expect(scene).toHaveAttribute('aria-disabled', 'true');
  await inspector.getByRole('button', { name: `启动任务：${idle.title}` }).focus();
  await page.keyboard.press('Tab');
  await expect(scene).toBeFocused();
  await expect(page.getByRole('tooltip')).toHaveText('任务还没启动，启动后可以进入现场');
  await scene.press('Enter');
  await expect(inspector).toBeVisible();

  await page.getByRole('button', { name: `查看任务：${human.title}`, exact: true }).click();
  await expect(inspector.getByRole('heading', { name: human.title, exact: true })).toBeVisible();
  await expect(scene).toHaveCount(0);

  await page.getByRole('button', { name: `查看任务：${reported.title}`, exact: true }).click();
  await expect(scene).not.toHaveAttribute('aria-disabled', 'true');
  await scene.click();
  await expect(page.getByRole('heading', { name: '提交说明的会话' }).first()).toBeVisible();
});

test('首次排队被阻塞时不能进入现场，开始执行后父子任务进入同一会话，重新排队仍可进入', async ({ page, request }) => {
  const read = async (id: string) => (await (await request.get(`${fakeApiRoot}/api/tasks/${id}`)).json()).task;
  const control = async (id: string, action: string) => {
    const response = await request.post(`${fakeApiRoot}/api/tasks/${id}/control`, { data: { commandId: crypto.randomUUID(), revision: (await read(id)).revision, action } });
    expect(response.ok()).toBeTruthy();
  };
  const gate = await create(request, '前置事项', { humanOnly: true });
  const task = await create(request, '等待前置的任务', { dependencyIds: [gate.taskId] });
  const child = await create(request, '随父执行的子任务', { parentTaskId: task.taskId });
  let pausing: Promise<void> | undefined;
  await request.post(`${fakeApiRoot}/api/__e2e/assistant/prompt-completion/arm`);
  try {
    await control(task.taskId, 'start');
    // 排队时已分配会话标识，但会话尚未创建。
    await expect.poll(async () => (await read(task.taskId)).reason).toContain('等待前置任务');
    expect((await read(task.taskId)).sessionId).not.toBeNull();

    await openTasks(page);
    await page.getByRole('button', { name: `查看任务：${task.title}`, exact: true }).click();
    const inspector = page.getByRole('complementary', { name: '任务详情' });
    const scene = inspector.getByRole('button', { name: /^进入现场：/ });
    await expect(scene).toHaveAttribute('aria-disabled', 'true');
    await inspector.getByRole('button', { name: `暂停任务：${task.title}` }).focus();
    await page.keyboard.press('Tab');
    await expect(scene).toBeFocused();
    await expect(page.getByRole('tooltip')).toHaveText('任务还在等待，开始执行后可以进入现场');
    await scene.press('Enter');
    await expect(inspector).toBeVisible();
    await expect(page.getByText('执行会话不存在或已归档')).toHaveCount(0);

    // 前置满足后开始执行，会话创建即可进入，无需刷新。
    expect((await request.post(`${fakeApiRoot}/api/tasks/${gate.taskId}/confirm-completion`, { data: { commandId: crypto.randomUUID(), revision: gate.revision } })).ok()).toBeTruthy();
    await expect(scene).not.toHaveAttribute('aria-disabled', 'true');
    await page.getByRole('button', { name: `查看任务：${child.title}`, exact: true }).click();
    // “查看父任务执行”与关系汇总指向同一任务，返回时还给实际点击的按钮。
    const execution = inspector.getByRole('button', { name: `查看父任务执行：${child.title}` });
    await execution.click();
    await expect(inspector.getByRole('heading', { name: task.title, exact: true })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(execution).toBeFocused();
    await inspector.getByRole('button', { name: `进入现场：${child.title}` }).click();
    await expect(page.getByRole('region', { name: '任务会话视图' }).getByRole('heading', { name: task.title })).toBeVisible();

    // 暂停请求等本轮停止后才返回，先确认停止意图再放行模型。
    pausing = control(task.taskId, 'pause');
    await expect.poll(async () => (await (await request.get(`${fakeApiRoot}/api/tasks/${task.taskId}`)).json()).runs[0].stopIntent).toBe('pause');
  } finally {
    await request.post(`${fakeApiRoot}/api/__e2e/assistant/prompt-completion/release`);
  }
  await pausing;
  await expect.poll(async () => (await read(task.taskId)).status).toBe('paused');

  // 执行过的任务加上未满足的前置后重新排队，仍进入原会话。
  const later = await create(request, '后加的前置', { humanOnly: true });
  const paused = await read(task.taskId);
  expect((await request.patch(`${fakeApiRoot}/api/tasks/${task.taskId}`, { data: { commandId: crypto.randomUUID(), revision: paused.revision, patch: { dependencyIds: [later.taskId] } } })).ok()).toBeTruthy();
  await control(task.taskId, 'resume');
  await expect.poll(async () => (await read(task.taskId)).reason).toContain('等待前置任务');
  await openTasks(page);
  await page.getByRole('button', { name: `查看任务：${task.title}`, exact: true }).click();
  await page.getByRole('complementary', { name: '任务详情' }).getByRole('button', { name: `进入现场：${task.title}` }).click();
  await expect(page.getByRole('region', { name: '任务会话视图' }).getByRole('heading', { name: task.title })).toBeVisible();
  // 取消父任务会同时更新随它执行的子任务，与测试数据重置的批量取消冲突；结束前先取消父任务。
  await control(task.taskId, 'cancel');
  await expect.poll(async () => (await read(task.taskId)).status).toBe('cancelled');
});
