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

test('四组按行动排序，完成组默认收起，筛选项目并展开子任务，关闭详情还焦点', async ({ page, request }) => {
  const { workspace } = await (await request.post(`${fakeApiRoot}/api/projects`, { data: { name: '雷达项目' } })).json();
  const projectId = workspace.project.projectId;
  const parent = await create(request, '父事项', { projectId });
  await create(request, '子事项', { projectId, parentTaskId: parent.taskId });
  const done = await create(request, '已核对', { humanOnly: true });
  expect((await request.post(`${fakeApiRoot}/api/tasks/${done.taskId}/confirm-completion`, { data: { commandId: crypto.randomUUID(), revision: done.revision } })).ok()).toBeTruthy();
  // 空分组不占位置。分别创建需确认的请求和正在执行的任务，验证四组同时出现时的顺序。
  const waiting = await create(request, '等待确认');
  expect((await request.post(`${fakeApiRoot}/api/tasks/${waiting.taskId}/requests`, { data: { commandId: crypto.randomUUID(), question: '采用哪份资料？' } })).ok()).toBeTruthy();
  const running = await create(request, '正在核对');
  await request.post(`${fakeApiRoot}/api/__e2e/assistant/prompt-completion/arm`);
  try {
    expect((await request.post(`${fakeApiRoot}/api/tasks/${running.taskId}/control`, { data: { commandId: crypto.randomUUID(), revision: running.revision, action: 'start' } })).ok()).toBeTruthy();
    await openTasks(page);
    await expect(page.getByRole('complementary', { name: '管理导航' }).getByRole('button', { name: /^(运行|定时安排)$/ })).toHaveCount(0);
    await expect(page.locator('.task-group-heading')).toContainText(['需要你处理', '执行中', '待开始', '已完成']);
  } finally {
    await request.post(`${fakeApiRoot}/api/__e2e/assistant/prompt-completion/release`);
  }
  const toggle = page.getByRole('button', { name: /^已完成/ });
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  const completed = page.getByRole('button', { name: '查看任务：已核对' });
  await expect(completed).toHaveCount(0);
  await toggle.click(); await expect(completed).toBeVisible();
  await page.getByRole('button', { name: '任务项目筛选：全部项目' }).click();
  await page.getByRole('option', { name: '雷达项目' }).click();
  await expect(completed).toHaveCount(0);
  const child = page.getByRole('button', { name: '查看任务：子事项' });
  await expect(child).toHaveCount(0);
  await page.getByRole('button', { name: '展开子任务：父事项' }).click();
  const rail = page.getByRole('region', { name: '运行与定时' });
  for (const escape of [false, true]) {
    await child.click();
    await expect(rail.getByRole('complementary', { name: '任务详情' })).toBeVisible();
    if (escape) await page.keyboard.press('Escape');
    else await rail.getByRole('button', { name: '关闭任务详情' }).click();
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
    await expect(running.getByText('已用时')).toBeVisible();
    await running.getByRole('button', { name: '进入现场：运行现场' }).click();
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
    await confirm.getByRole('button', { name: '仍然停止' }).click();
    await expect(row).toHaveCount(0);
  } finally {
    await request.post(`${fakeApiRoot}/api/__e2e/assistant/prompt-completion/release`);
  }
});

test('新建定时后按下次时间排序，开关读回启停，详情原地关闭还焦点', async ({ page }) => {
  await openTasks(page);
  for (const [name, time] of [['晚提醒', '20:00'], ['早提醒', '08:00']] as const) {
    await page.getByRole('button', { name: '新建定时安排', exact: true }).click();
    const form = page.getByRole('dialog', { name: '新建安排' });
    await form.getByLabel('名称', { exact: true }).fill(name);
    await form.getByLabel('提醒内容').fill(name);
    await form.getByLabel('时间', { exact: true }).fill(time);
    await form.getByRole('button', { name: '保存并启用' }).click();
    await expect(page.getByRole('heading', { name, exact: true })).toBeVisible();
    await page.getByRole('button', { name: '关闭安排详情' }).click();
  }
  const rail = page.getByRole('region', { name: '运行与定时' });
  await expect(rail.locator('.schedule-row').filter({ hasText: /早提醒|晚提醒/ }).locator('time')).toHaveCount(2);
  const times = await rail.locator('.schedule-row time').evaluateAll(nodes => nodes.map(node => Date.parse(node.getAttribute('datetime') ?? '')));
  expect(times.every(Number.isFinite)).toBe(true);
  expect(times).toEqual([...times].sort((a, b) => a - b));
  const toggle = rail.getByRole('switch', { name: '早提醒 启用' });
  await toggle.click(); await expect(toggle).not.toBeChecked();
  await toggle.click(); await expect(toggle).toBeChecked();
  const trigger = rail.getByRole('button', { name: '查看安排：早提醒' });
  for (const escape of [true, false]) {
    await trigger.click();
    await expect(rail.getByRole('region', { name: '安排详情' })).toHaveAttribute('data-schedule-state', 'active');
    if (escape) await page.keyboard.press('Escape');
    else await rail.getByRole('button', { name: '关闭安排详情' }).click();
    await expect(trigger).toBeFocused();
  }
});

test('列表失败独立重试，空进程仅一行，窄屏堆叠不溢出', async ({ page }) => {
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
  await expect(page.locator('.task-group-heading')).toHaveCount(0);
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
  for (const width of [1120, 900]) {
    await page.setViewportSize({ width, height: 800 });
    const main = await page.locator('.task-panel-main').boundingBox();
    const rail = await page.locator('.task-rail').boundingBox();
    expect(rail!.y).toBeGreaterThanOrEqual(main!.y + main!.height - 1);
    expect(rail!.x + rail!.width).toBeLessThanOrEqual(width);
    expect(await page.locator('.task-rail').evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
  }
});
