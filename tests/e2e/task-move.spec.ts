import { test, expect } from '@playwright/test';
import { fakeApiRoot, resetE2eState, openPanel } from './test-state.js';
test('键盘操作不能绕过任务完成核对，确认取消后保留任务优先级', async ({ page, request }) => {
  await resetE2eState(request);
  const title = `键盘任务 ${Date.now()}`;
  const created = await (await request.post(`${fakeApiRoot}/api/tasks`, { data: { commandId: `move-${Date.now()}`, title, goal: '验证键盘动作', priority: 'high' } })).json();
  await page.goto('/'); await openPanel(page, 'management');
  await page.getByRole('complementary', { name: '管理导航' }).getByRole('button', { name: '任务', exact: true }).click();
  const card = page.getByRole('button', { name: `查看任务：${title}`, exact: true });
  await card.press('Enter');
  const inspector = page.getByRole('complementary', { name: '任务详情' });
  await expect(inspector).toBeVisible();
  await expect(inspector.getByRole('button', { name: /确认完成/ })).toHaveCount(0);
  // 自动执行的任务不能套用个人任务的手动完成入口。
  const url = `${fakeApiRoot}/api/tasks/${created.task.taskId}`;
  const invalid = await request.post(`${url}/confirm-completion`, { data: { commandId: crypto.randomUUID(), revision: created.task.revision } });
  expect(invalid.status()).toBe(400);
  expect((await invalid.json()).error.message).toContain('我来处理');
  expect((await (await request.get(url)).json()).task.status).toBe('idle');
  const cancel = inspector.getByRole('button', { name: `取消任务：${title}`, exact: true });
  const confirm = async () => {
    if (!await cancel.isVisible()) await page.getByRole('button', { name: '更多任务操作', exact: true }).press('Space');
    await cancel.press('Enter');
  };
  const confirmation = page.getByRole('dialog', { name: `取消「${title}」`, exact: true });
  await confirm();
  await confirmation.getByRole('button', { name: '保留任务', exact: true }).press('Enter');
  await expect(confirmation).toHaveCount(0);
  expect((await (await request.get(url)).json()).task.status).toBe('idle');
  await confirm();
  await confirmation.getByRole('button', { name: '取消任务', exact: true }).press('Enter');
  await expect(inspector).toContainText('已取消');
  const current = (await (await request.get(`${fakeApiRoot}/api/tasks/${created.task.taskId}`)).json()).task;
  expect(current.status).toBe('cancelled'); expect(current.priority).toBe('high');
});
