import { expect, test } from '@playwright/test';
import { fakeApiRoot, openPanel, resetE2eState, selectWorkspace, workspaceRail } from './test-state.js';

test('最近共享会话身份、独立现场、活动持久化与关闭设置同步', async ({ page, request }) => {
  await resetE2eState(request);
  expect((await request.post(`${fakeApiRoot}/api/sessions`, { data: { sessionId: 'recent-one', title: '最近的真实会话' } })).ok()).toBe(true);
  await page.goto('/');
  await openPanel(page, 'workspace');
  const recent = page.locator('.rail-group[data-workspace-id="recent"]');
  const own = page.locator('.rail-group[data-workspace-id="default"]');
  await selectWorkspace(page, '最近');
  // 最近与项目互斥：最近视图只列最近分组，并标出会话所属项目。
  await expect(own).toHaveCount(0);
  await expect(recent.locator('.rail-item')).toHaveCount(1);
  await expect(recent.locator('.rail-owner')).toHaveText('默认工作区');
  await recent.getByRole('button', { name: '最近的真实会话', exact: true }).click();
  await recent.getByRole('button', { name: '更多「最近的真实会话」' }).click();
  await page.getByRole('menuitem', { name: '改名', exact: true }).click();
  await recent.getByLabel('会话名称').fill('两处一致');
  await recent.getByRole('button', { name: '保存名称' }).click();
  await expect(recent.getByRole('button', { name: '两处一致', exact: true })).toBeVisible();
  const input = page.locator('.conversation-panel.active').getByLabel('Multivac 草稿');
  await input.fill('记录真实活动');
  await input.press('Enter');
  await expect(page.locator('.conversation-panel.active p').filter({ hasText: /^记录真实活动$/ })).toBeVisible();
  const listed = await (await request.get(`${fakeApiRoot}/api/sessions?workspace=all`)).json();
  expect(Date.parse(listed.sessions[0].lastActivityAt)).toBeGreaterThanOrEqual(Date.parse(listed.sessions[0].createdAt));
  await page.screenshot({ path: 'test-results/workspace-recent.png' });
  await expect.poll(async () => (await (await request.get(`${fakeApiRoot}/api/workspaces/recent/scene`)).json()).scene.focusedSessionId).toBe('recent-one');

  // 改名在项目视图中同样可见：两处是同一会话身份。
  await selectWorkspace(page, '默认工作区');
  await expect(own.getByRole('button', { name: '两处一致', exact: true })).toBeVisible();
  await selectWorkspace(page, '最近');
  await page.reload();
  await openPanel(page, 'workspace');
  await expect(page.locator('.rail-group[data-workspace-id="recent"] .rail-folder')).toHaveClass(/active/);

  // 关闭最近后回到上次的项目，切换按钮随之隐藏。
  expect((await request.patch(`${fakeApiRoot}/api/preferences`, { data: { recentDays: 0 } })).ok()).toBe(true);
  await expect(recent).toHaveCount(0);
  await expect(own.locator('.rail-folder')).toHaveClass(/active/);
  await expect(workspaceRail(page).getByRole('button', { name: /^切换到最近|^返回项目/ })).toHaveCount(0);
});
