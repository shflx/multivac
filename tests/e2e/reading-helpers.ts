import { expect, type Page } from '@playwright/test';
import { openPanel } from './test-state.js';

/** 窄屏底栏没有读书入口。由管理导航打开后恢复原窗口，验证读书页在窄屏下的行为。 */
export async function enterReader(page: Page) {
  const viewport = page.viewportSize();
  const compact = viewport && viewport.width <= 760;
  if (compact) await page.setViewportSize({ width: 1280, height: 800 });
  await expect(page.locator('.shell-header')).toBeVisible();
  await openPanel(page, 'management');
  await page.getByRole('complementary', { name: '管理导航' }).getByRole('button', { name: '读书', exact: true }).click();
  await expect(page.locator('.reading-app')).toBeVisible();
  if (compact) await page.setViewportSize(viewport);
}

export async function openReadingTab(page: Page, name: '书架' | '目录' | '书签') {
  const tabs = page.getByRole('tablist', { name: '导航视图' });
  await expect(page.locator('.reading-toolbar')).toBeVisible();
  if (!await tabs.isVisible()) await page.getByRole('button', { name: '阅读导航', exact: true }).click();
  const tab = tabs.getByRole('tab', { name, exact: true });
  await tab.click();
  await expect(tab).toHaveAttribute('aria-selected', 'true');
}

/** 输入后按钮短暂可用，草稿自动保存时会再次禁用。等该次草稿确认后再提交正式笔记。 */
export async function saveReadingNote(page: Page, body: string) {
  const editor = page.getByLabel('笔记内容');
  await editor.fill(body);
  await expect(page.getByText('草稿已保留', { exact: true })).toBeVisible();
  await expect(editor).toHaveValue(body);
  const save = page.getByRole('button', { name: '保存笔记', exact: true });
  await expect(save).toBeEnabled();
  await save.click();
  await expect(editor).toHaveCount(0);
}
