import type { Task } from '@multivac/contracts';
import { test, expect } from '@playwright/test';
import { fakeApiRoot, resetE2eState, openPanel } from './test-state.js';

test('任务分组仅在详情删除，删除需确认，失败可重试，其他窗口同步移除并清除详情', async ({ page, context, request }) => {
  await resetE2eState(request);
  const create = async (title: string) => (await (await request.post(`${fakeApiRoot}/api/tasks`, { data: { commandId: crypto.randomUUID(), title, goal: title } })).json()).task;
  const first = await create('待删除任务');
  const second = await create('列表删除任务');
  await page.goto('/');
  await openPanel(page, 'management');
  await page.getByRole('complementary', { name: '管理导航' }).getByRole('button', { name: '任务', exact: true }).click();
  const other = await context.newPage();
  await other.goto('/');
  await openPanel(other, 'management');
  await other.getByRole('complementary', { name: '管理导航' }).getByRole('button', { name: '任务', exact: true }).click();
  await other.getByRole('button', { name: '查看任务：待删除任务', exact: true }).click();
  const card = page.locator('.task-list-row').filter({ hasText: '待删除任务' });
  const start = card.getByRole('button', { name: '启动任务：待删除任务', exact: true });
  await expect(start).toHaveText('启动');
  await expect(card.getByRole('button', { name: '删除任务：待删除任务', exact: true })).toHaveCount(0);
  await card.getByRole('button', { name: '查看任务：待删除任务', exact: true }).click();
  await page.getByRole('button', { name: '更多任务操作', exact: true }).click();
  await page.getByRole('complementary', { name: '任务详情' }).getByRole('button', { name: '删除任务：待删除任务', exact: true }).click();
  const confirmation = page.getByRole('dialog', { name: '删除「待删除任务」', exact: true });
  await expect(confirmation.getByRole('button', { name: '取消', exact: true })).toBeFocused();
  await confirmation.getByRole('button', { name: '取消', exact: true }).click();
  await expect(card).toBeVisible();
  expect((await request.get(`${fakeApiRoot}/api/tasks/${first.taskId}`)).ok()).toBeTruthy();
  let fail = true;
  await page.route(`**/api/tasks/${first.taskId}`, async (route) => {
    if (route.request().method() === 'DELETE' && fail) {
      fail = false;
      await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: { code: 'INTERNAL_ERROR', message: '删除失败，请重试。' } }) });
    } else await route.continue();
  });
  await expect(card.getByRole('button', { name: '删除任务：待删除任务', exact: true })).toHaveCount(0);
  await card.getByRole('button', { name: '查看任务：待删除任务', exact: true }).click();
  await page.getByRole('button', { name: '更多任务操作', exact: true }).click();
  await page.getByRole('complementary', { name: '任务详情' }).getByRole('button', { name: '删除任务：待删除任务', exact: true }).click();
  await confirmation.getByRole('button', { name: '删除任务', exact: true }).click();
  await expect(confirmation.getByRole('alert')).toContainText('删除失败');
  await expect(card).toBeVisible();
  await confirmation.getByRole('button', { name: '删除任务', exact: true }).click();
  await expect(confirmation).toHaveCount(0);
  await expect(card).toHaveCount(0);
  await expect(other.getByRole('complementary', { name: '任务详情' })).toHaveCount(0);
  await expect(other.getByRole('button', { name: '查看任务：待删除任务', exact: true })).toHaveCount(0);
  expect((await request.get(`${fakeApiRoot}/api/tasks/${first.taskId}`)).status()).toBe(404);
  const row = page.locator('.task-list-row').filter({ hasText: '列表删除任务' });
  await expect(row.getByRole('button', { name: '删除任务：列表删除任务', exact: true })).toHaveCount(0);
  await row.getByRole('button', { name: '查看任务：列表删除任务', exact: true }).click();
  await page.getByRole('button', { name: '更多任务操作', exact: true }).click();
  await page.getByRole('complementary', { name: '任务详情' }).getByRole('button', { name: '删除任务：列表删除任务', exact: true }).click();
  await page.getByRole('dialog', { name: '删除「列表删除任务」', exact: true }).getByRole('button', { name: '删除任务', exact: true }).click();
  await expect(row).toHaveCount(0);
  expect((await request.get(`${fakeApiRoot}/api/tasks/${second.taskId}`)).status()).toBe(404);
  await page.reload();
  await openPanel(page, 'management');
  await page.getByRole('complementary', { name: '管理导航' }).getByRole('button', { name: '任务', exact: true }).click();
  await expect(page.getByText('没有待开始的任务', { exact: true })).toBeVisible();
  expect((await (await request.get(`${fakeApiRoot}/api/tasks`)).json()).total).toBe(0);
});

test('强制取消需危险确认，失败可重试，成功保留停止未核实标记并开放删除', async ({ page, request }) => {
  await resetE2eState(request);
  const { task } = await (await request.post(`${fakeApiRoot}/api/tasks`, { data: { commandId: crypto.randomUUID(), title: '核对旧执行', goal: '保留现场' } })).json();
  const scope = { count: 2, digest: 'a'.repeat(64) };
  // 用受控响应模拟不会自然退出的旧运行，不在共用测试服务中遗留无法清理的租约。
  let current: Task = { ...task, status: 'recovery', currentRunId: 'old-run' };
  let commandId = '';
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/tasks?*', async route => {
    const response = await route.fetch();
    const data = await response.json();
    await route.fulfill({ response, json: { ...data, tasks: data.tasks.map((item: Task) => item.taskId === task.taskId ? current : item) } });
  });
  await page.route(`**/api/tasks/${task.taskId}`, async route => {
    const response = await route.fetch();
    const data = await response.json();
    await route.fulfill({ response, json: { ...data, task: current, ...(current.status === 'recovery' ? { forceCancelScope: scope } : {}) } });
  });
  await page.route(`**/api/tasks/${task.taskId}/force-cancel`, async route => {
    const input = route.request().postDataJSON();
    expect(input.scope).toEqual(scope);
    expect(input.revision).toBe(task.revision);
    if (!commandId) {
      commandId = input.commandId;
      await pending;
      await route.fulfill({ status: 503, json: { error: { code: 'INTERNAL_ERROR', message: '强制取消失败，请重试。' } } });
      return;
    }
    expect(input.commandId).toBe(commandId);
    current = { ...current, status: 'cancelled', revision: task.revision + 1, reason: '停止未核实，由用户强制取消。',
      forceCancellation: { runId: 'old-run', at: new Date().toISOString(), nativePendingIds: ['old-tool'], pendingToolIds: [], requiredProcessIds: [] } };
    await route.fulfill({ json: { commandId, task: current } });
  });
  await page.goto('/');
  await openPanel(page, 'management');
  await page.getByRole('complementary', { name: '管理导航' }).getByRole('button', { name: '任务', exact: true }).click();
  await page.getByRole('button', { name: '查看任务：核对旧执行' }).click();
  const menu = page.getByRole('button', { name: '更多任务操作' });
  await menu.click();
  const force = page.getByRole('button', { name: '强制取消：核对旧执行' });
  await force.click();
  const dialog = page.getByRole('dialog', { name: '强制取消「核对旧执行」' });
  await expect(dialog).toContainText('2 个未终结子任务');
  const cancel = dialog.getByRole('button', { name: '取消', exact: true });
  await expect(cancel).toBeFocused();
  await cancel.click();
  await menu.click(); await force.click();
  const confirm = dialog.getByRole('button', { name: '强制取消', exact: true });
  await confirm.click();
  await expect(confirm).toBeDisabled();
  release();
  await expect(dialog.getByRole('alert')).toContainText('强制取消失败');
  await confirm.click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole('complementary', { name: '任务详情' })).toContainText('已取消 · 停止未核实');
  await menu.click();
  await expect(force).toHaveCount(0);
  await expect(page.getByRole('button', { name: '删除任务：核对旧执行' })).toBeEnabled();
});
