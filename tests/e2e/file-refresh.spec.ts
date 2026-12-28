import { chmodSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { fakeApiRoot, openPanel, resetE2eState } from './test-state.js';

async function setup(page: Page, request: APIRequestContext) {
  await resetE2eState(request);
  const sessionId = crypto.randomUUID();
  const created = await request.post(`${fakeApiRoot}/api/sessions`, { data: { sessionId, title: '刷新工作文件' } });
  const root: string = (await created.json()).workingDirectory.path;
  const docs = join(root, 'docs');
  mkdirSync(docs);
  const file = join(docs, 'notes.txt');
  writeFileSync(file, '原始内容');
  await page.goto('/');
  await openPanel(page, 'workspace');
  const panel = page.locator(`.conversation-panel[data-session-id="${sessionId}"]`);
  await panel.getByRole('button', { name: '查看文件', exact: true }).click();
  const browser = panel.getByRole('region', { name: '工作目录文件浏览' });
  const button = (name: string) => browser.getByRole('button', { name, exact: true });
  const refresh = button('刷新文件');
  const article = browser.getByRole('article');
  const open = async () => {
    await button('docs').click();
    await button('notes.txt').click();
    await expect(article).toBeVisible();
    await expect(button('notes.txt')).toHaveAttribute('aria-current', 'true');
  };
  return { root, docs, file, panel, browser, button, refresh, article, open };
}

test('键盘刷新保留焦点，忙碌期间重复激活不会再次读取', async ({ page, request }) => {
  const { root, button, refresh } = await setup(page, request);
  await expect(button('docs')).toBeVisible();
  await refresh.focus();
  for (const key of ['Enter', 'Space']) {
    const gate = Promise.withResolvers<void>();
    let reads = 0;
    await page.route('**/files?*', async route => {
      reads++;
      await gate.promise;
      await route.continue();
    });
    writeFileSync(join(root, `${key}.txt`), '');
    try {
      await page.keyboard.press(key);
      await expect(refresh).toBeDisabled();
      await expect(refresh).toBeFocused();
      await page.keyboard.press(key);
    } finally { gate.resolve(); }
    await expect(button(`${key}.txt`)).toBeVisible();
    await expect(refresh).toBeEnabled();
    await expect(refresh).toBeFocused();
    expect(reads).toBe(1);
    await page.unroute('**/files?*');
  }
});

test('选择页刷新搜索结果，阅读页收起目录时刷新，删除、重命名与原路径恢复', async ({ page, request }, info) => {
  const { root, docs, file, browser, button, refresh, article, open } = await setup(page, request);
  const search = browser.getByLabel('搜索工作目录文件');
  await search.fill('notes');
  await expect(browser.getByText('docs/notes.txt')).toBeVisible();
  writeFileSync(join(root, 'notes-new.txt'), '新增');
  await refresh.click();
  await expect(search).toHaveValue('notes');
  await expect(browser.locator('.browser-tree')).toContainText('notes-new.txt');
  await search.fill('');
  await open();
  await browser.screenshot({ path: info.outputPath('refresh.png') });
  await button('切换文件目录').click();
  renameSync(file, join(docs, 'moved.txt'));
  await refresh.click();
  await expect(browser.getByRole('alert')).toContainText('不存在');
  await expect(article).toHaveCount(0);
  await expect(browser.locator('.file-reader-name')).toHaveText('notes.txt');
  await button('切换文件目录').click();
  await expect(button('moved.txt')).toBeVisible();
  await expect(button('notes.txt')).toHaveCount(0);
  writeFileSync(file, '重新建立');
  await refresh.click();
  await expect(article).toContainText('重新建立');
  await expect(button('notes.txt')).toHaveAttribute('aria-current', 'true');
  rmSync(docs, { recursive: true });
  await refresh.click();
  await expect(button('docs')).toHaveCount(0);
  await expect(browser.getByRole('alert')).toContainText('不存在');
  await expect(refresh).toBeEnabled();
});

test('展开目录和原文一起刷新，保留滚动、选中、查找匹配与草稿', async ({ page, request }) => {
  const { root, docs, file, panel, browser, button, refresh, article, open } = await setup(page, request);
  const lines = Array.from({ length: 160 }, (_, i) => `行 ${i} ${'长文本'.repeat(60)}`).join('\n');
  writeFileSync(file, lines);
  for (let i = 0; i < 80; i++) writeFileSync(join(docs, `z${i}.txt`), '');
  await open();
  await article.locator('code').first().evaluate(node => window.getSelection()!.setBaseAndExtent(node.firstChild!, 0, node.firstChild!, 3));
  const tools = page.getByRole('toolbar', { name: '原文选中内容操作' });
  await expect(tools).toBeVisible();
  await refresh.click();
  await expect(refresh).toBeEnabled();
  await expect(tools).toBeVisible();
  await tools.getByRole('button', { name: '引用', exact: true }).click();
  await panel.getByLabel('Multivac 草稿').fill('不发送的草稿');
  await button('查找原文').click();
  await browser.getByLabel('原文内查找').fill('行');
  await button('查找下一个').click();
  await expect(browser.getByText('2/160', { exact: true })).toBeVisible();
  const tree = browser.locator('.browser-directory-scroll .scroll-area-viewport');
  const text = browser.locator('.discussion-content-scroll .scroll-area-viewport');
  await tree.evaluate(node => { node.scrollTop = 310; });
  // 阅读器收到滚动事件会收起选区工具条，等本次滚动结束后再选择原文。
  await text.evaluate(node => new Promise<void>(resolve => {
    node.addEventListener('scroll', () => resolve(), { once: true });
    node.scrollTop = 540;
    node.scrollLeft = 130;
  }));
  await article.locator('code').nth(27).evaluate(node => window.getSelection()!.setBaseAndExtent(node.firstChild!, 0, node.firstChild!, 4));
  await expect(tools).toBeVisible();
  writeFileSync(join(root, 'root.txt'), '');
  writeFileSync(join(docs, 'zz.txt'), '');
  writeFileSync(file, `${lines}\n更新后的内容`);
  await refresh.click();
  await expect(article).toContainText('更新后的内容');
  await expect(tools).toHaveCount(0);
  await expect(button('root.txt')).toBeAttached();
  await expect(button('zz.txt')).toBeAttached();
  await expect(button('docs')).toHaveAttribute('aria-expanded', 'true');
  await expect(button('notes.txt')).toHaveAttribute('aria-current', 'true');
  await expect(browser.getByLabel('原文内查找')).toHaveValue('行');
  await expect(browser.getByText('2/160', { exact: true })).toBeVisible();
  await expect(panel.getByLabel('Multivac 草稿')).toHaveValue('不发送的草稿');
  await expect(panel.locator('.composer-quote p')).toHaveText('行 0');
  expect(await tree.evaluate(node => node.scrollTop)).toBe(310);
  expect(await text.evaluate(node => [node.scrollTop, node.scrollLeft])).toEqual([540, 130]);
});

test('等待最慢分支时保留旧列表并禁止重复刷新，网络和服务失败后可重试', async ({ page, request }) => {
  const { docs, file, browser, button, refresh, article, open } = await setup(page, request);
  await open();
  const gate = Promise.withResolvers<void>();
  await page.route('**/files?path=docs&*', async route => {
    await gate.promise;
    await route.fulfill({ status: 503, json: { error: { code: 'INTERNAL_ERROR', message: '暂不可用' } } });
  }, { times: 1 });
  writeFileSync(file, '独立更新');
  writeFileSync(join(docs, 'new.txt'), '');
  await refresh.click();
  await expect(article).toContainText('独立更新');
  await expect(refresh).toBeDisabled();
  await expect(refresh).toHaveAttribute('aria-busy', 'true');
  await expect(refresh.locator('svg')).toHaveClass(/spin/);
  await expect(button('notes.txt')).toBeVisible();
  gate.resolve();
  await expect(browser.getByRole('alert')).toContainText('刷新失败，显示的是上次内容');
  await expect(refresh).toBeEnabled();
  await expect(button('notes.txt')).toBeVisible();
  await button('重试目录读取').click();
  await expect(button('new.txt')).toBeVisible();
  await page.route('**/files/content?*', route => route.abort(), { times: 1 });
  await refresh.click();
  await expect(browser.getByRole('alert')).toContainText('刷新失败，显示的是上次内容');
  await expect(article).toContainText('独立更新');
  await refresh.click();
  await expect(browser.getByRole('alert')).toHaveCount(0);
});

test('权限撤回不保留原文或目录，恢复权限后可刷新', async ({ page, request }) => {
  const { docs, browser, button, refresh, article, open } = await setup(page, request);
  await open();
  chmodSync(docs, 0);
  try {
    await refresh.click();
    await expect(browser.getByRole('alert').filter({ hasText: '访问权限' })).toHaveCount(2);
    await expect(article).toHaveCount(0);
    await expect(button('notes.txt')).toHaveCount(0);
    await expect(button('复制文件内容')).toBeDisabled();
  } finally { chmodSync(docs, 0o755); }
  await refresh.click();
  await expect(article).toContainText('原始内容');
  await expect(button('notes.txt')).toHaveAttribute('aria-current', 'true');
});
