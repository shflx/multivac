import { expect, test } from '@playwright/test';
import { openPanel, resetE2eState } from './test-state.js';

test('白板画布、选区与文字编辑中优先响应外壳跳转，白板对话框除外', async ({ page, request }) => {
  await resetE2eState(request);
  await page.goto('/');
  await expect(page.getByLabel('Multivac 草稿')).toBeEditable();
  await openPanel(page, 'management');
  await page.getByRole('complementary', { name: '管理导航' }).getByRole('button', { name: '白板' }).click();
  await page.getByRole('button', { name: '我知道了' }).click();

  const canvas = page.locator('.wb-page canvas.interactive');
  const text = page.locator('.wb-page textarea');
  const group = page.getByRole('button', { name: '编组', exact: true });
  const shortcuts = [['k', '快速跳转'], ['g', '面板跳转']] as const;
  async function jump([key, name]: typeof shortcuts[number]) {
    await page.keyboard.press(`ControlOrMeta+${key}`);
    const dialog = page.getByRole('dialog', { name });
    await expect(dialog).toBeVisible();
    await expect(page.locator('.excalidraw-hyperlinkContainer-input')).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
  }

  for (const shortcut of shortcuts) {
    await canvas.click();
    await jump(shortcut);
  }
  for (const shortcut of shortcuts) {
    const [key] = shortcut;
    await canvas.dblclick({ position: { x: key === 'k' ? 420 : 650, y: 340 } });
    await expect(text).toBeFocused();
    await text.dispatchEvent('keydown', { key, metaKey: true, isComposing: true });
    await expect(text).toBeFocused();
    await page.keyboard.type('gk');
    await expect(text).toHaveValue('gk');
    await jump(shortcut);
  }

  await canvas.click({ position: { x: 425, y: 345 } });
  await expect(page.getByRole('group', { name: '字体', exact: true })).toBeVisible();
  await jump(shortcuts[0]);

  await canvas.click({ position: { x: 500, y: 550 } });
  await page.keyboard.press('ControlOrMeta+a');
  await expect(group).toBeVisible();
  await jump(shortcuts[1]);
  await expect(group).toBeVisible();
  await group.click();
  await expect(page.getByRole('button', { name: '解除编组' })).toBeVisible();
  await canvas.click({ position: { x: 500, y: 550 } });
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.press('ControlOrMeta+Shift+G');
  await expect(group).toBeVisible();
  await canvas.click({ position: { x: 500, y: 550 } });
  for (const key of ['p', '/']) {
    await page.keyboard.press(`ControlOrMeta+${key}`);
    await expect(page.getByRole('dialog')).toHaveCount(0);
  }
  await Promise.all([page.waitForEvent('filechooser'), page.keyboard.press('ControlOrMeta+o')]);
  for (const [key, name] of [['ControlOrMeta+s', '保存到…'], ['ControlOrMeta+e', '导出图片…'], ['?', '白板快捷键']] as const) {
    await canvas.click();
    await page.keyboard.press(key);
    const dialog = page.getByRole('dialog', { name });
    await expect(dialog).toBeVisible();
    for (const [jump, title] of shortcuts) {
      await page.keyboard.press(`ControlOrMeta+${jump}`);
      await expect(page.getByRole('dialog', { name: title })).toHaveCount(0);
      await expect(dialog).toBeVisible();
    }
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
  }
});
