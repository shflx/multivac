import { expect, test } from '@playwright/test';
import { COORDINATOR_PROJECT_PATH } from '@multivac/contracts';
import { fakeApiRoot, openModelSettings, openPanel, resetE2eState } from './test-state.js';

test('输入 # 关联项目并保留正文，首页、侧栏和其他窗口同步切换及解除', async ({ page, request, context }) => {
  await resetE2eState(request);
  for (const name of ['资料甲', '资料乙']) {
    expect((await request.post(`${fakeApiRoot}/api/projects`, { data: { name } })).status()).toBe(201);
  }
  await page.goto('/');
  const draft = page.getByRole('textbox', { name: 'Multivac 草稿' });
  await draft.fill('一起处理资料');
  await draft.evaluate((element: HTMLTextAreaElement) => element.setSelectionRange(2, 2));
  await draft.press('#');
  const list = page.getByRole('listbox', { name: '项目' });
  await expect(list.getByRole('option')).toHaveCount(2);
  await page.keyboard.insertText('甲');
  await expect(list.getByRole('option', { name: '资料甲' })).toBeVisible();
  await draft.press('Enter');
  const a = page.getByRole('button', { name: '关联：资料甲' });
  await expect(a).toBeVisible();
  await expect(draft).toHaveValue('一起处理资料');
  await expect(draft).toHaveJSProperty('selectionStart', 2);

  const other = await context.newPage();
  await other.goto('/');
  await expect(other.getByRole('button', { name: '关联：资料甲' })).toBeVisible();
  await openModelSettings(page);
  await page.keyboard.press('ControlOrMeta+J');
  const sidebar = page.locator('.multivac-sidebar');
  await sidebar.getByRole('button', { name: '关联：资料甲' }).click();
  await sidebar.getByRole('textbox', { name: '搜索项目' }).fill('乙');
  await sidebar.getByRole('option', { name: '资料乙' }).click();
  await expect(other.getByRole('button', { name: '关联：资料乙' })).toBeVisible();
  await openPanel(page, 'home');
  await expect(page.getByRole('button', { name: '关联：资料乙' })).toBeVisible();
  await other.getByRole('button', { name: '解除项目关联' }).click();
  await expect(page.getByRole('button', { name: '关联项目', exact: true })).toBeVisible();
});

test('输入 # 后读取关联项目失败，可在原弹层重试并点击选项', async ({ page, request }) => {
  await resetE2eState(request);
  expect((await request.post(`${fakeApiRoot}/api/projects`, { data: { name: '重试项目' } })).status()).toBe(201);
  await page.goto('/');
  await expect(page.getByRole('button', { name: '关联项目', exact: true })).toBeVisible();

  let failRead = true;
  let retries = 0;
  await page.route(COORDINATOR_PROJECT_PATH, route => {
    if (route.request().method() === 'GET') {
      if (failRead) return route.fulfill({ status: 500, json: {} });
      retries += 1;
    }
    return route.continue();
  });
  const draft = page.getByRole('textbox', { name: 'Multivac 草稿' });
  await draft.fill('重试时保留正文');
  await draft.press('#');
  const retry = page.getByRole('alert').filter({ hasText: '无法读取关联项目' }).getByRole('button', { name: '重试' });
  await expect(retry).toBeVisible();
  failRead = false;
  await retry.click();
  await expect.poll(() => retries).toBe(1);
  await expect(retry).toHaveCount(0);
  const item = page.getByRole('listbox', { name: '项目' }).getByRole('option', { name: '重试项目' });
  await expect(item).toBeVisible();
  await expect(draft).toBeFocused();
  expect(retries).toBe(1);
  await item.click();
  await expect(page.getByRole('button', { name: '关联：重试项目' })).toBeVisible();
  await expect(draft).toHaveValue('重试时保留正文');
});
