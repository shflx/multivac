import { expect, test, type Page } from '@playwright/test';
import { fakeApiRoot, openPanel, resetE2eState } from './test-state.js';

async function openWhiteboard(page: Page) {
  await page.goto('/');
  await expect(page.getByLabel('Multivac 草稿')).toBeEditable();
  await openPanel(page, 'management');
  await page.getByRole('complementary', { name: '管理导航' }).getByRole('button', { name: '白板' }).click();
  await page.getByRole('button', { name: '我知道了' }).click();
  await expect(page.locator('.wb-page canvas.interactive')).toBeVisible();
}

function canvasColor(page: Page) {
  return page.locator('.wb-page canvas.static').evaluate((el: HTMLCanvasElement) =>
    Array.from(el.getContext('2d')!.getImageData(5, 5, 1, 1).data));
}

test('系统深色模式下白板与工作台保持浅色，默认画布为白色并铺满页面', async ({ page, request }) => {
  await resetE2eState(request);
  await page.emulateMedia({ colorScheme: 'dark' });
  await openWhiteboard(page);
  const board = page.locator('.management-page[data-page="whiteboard"]');
  await expect(board.locator('.wb-page .excalidraw').first()).not.toHaveClass(/theme--dark/u);
  await expect(board).toHaveCSS('scrollbar-gutter', 'auto');
  await expect.poll(() => canvasColor(page)).toEqual([255, 255, 255, 255]);
});

test('切换系统外观保留已保存的白板背景色和内容版本', async ({ page, request }) => {
  await resetE2eState(request);
  const url = `${fakeApiRoot}/api/whiteboard`;
  const initial = await (await request.get(url)).json();
  const saved = await request.post(url + '/commands', { data: {
    kind: 'save', commandId: 'test-custom-background', scope: initial.scope,
    expectedRevision: initial.revision, scene: { ...initial.scene, background: '#ffec99' },
  } });
  expect(saved.ok()).toBe(true);
  const { revision } = await saved.json();
  await openWhiteboard(page);
  for (const colorScheme of ['dark', 'light'] as const) {
    await page.emulateMedia({ colorScheme });
    await expect.poll(() => canvasColor(page)).toEqual([255, 236, 153, 255]);
    await expect(page.locator('.wb-page .excalidraw').first()).not.toHaveClass(/theme--dark/u);
  }
  expect(await (await request.get(url)).json()).toMatchObject({ revision, scene: { background: '#ffec99' } });
});

test('白板画布、选区与文字编辑中优先响应外壳跳转，白板对话框除外', async ({ page, request }) => {
  await resetE2eState(request);
  await openWhiteboard(page);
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
