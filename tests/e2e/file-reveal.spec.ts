import { mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { fakeApiRoot, openPanel, resetE2eState } from './test-state.js';

test('系统定位只从真实菜单点击发出，固定目标且保留阅读及草稿', async ({ page, request }) => {
  await resetE2eState(request);
  const sessionId = crypto.randomUUID();
  const created = await request.post(`${fakeApiRoot}/api/sessions`, { data: { sessionId, title: '系统定位验收' } });
  const root = (await created.json()).workingDirectory.path as string;
  writeFileSync(join(root, 'notes.txt'), '保留阅读位置\n'.repeat(200));
  const calls: Array<{ url: string; method: string }> = [];
  // 浏览器回归不启动真实 Finder；桌面效果由本机人工验收单独核对。
  await page.route('**/files/reveal?*', async route => {
    calls.push({ url: route.request().url(), method: route.request().method() });
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ message: 'Finder 定位命令已退出；请在本机查看显示结果。' }) });
  });
  await page.goto('/'); await openPanel(page, 'workspace');
  const panel = page.locator(`.conversation-panel[data-session-id="${sessionId}"]`);
  await panel.getByLabel('Multivac 草稿').fill('保留正文');
  await panel.getByRole('button', { name: '查看文件', exact: true }).click();
  const browser = panel.getByRole('region', { name: '工作目录文件浏览' });
  await browser.getByRole('button', { name: 'notes.txt', exact: true }).click();
  const article = browser.getByRole('article');
  await expect(article).toContainText('保留阅读位置');
  await article.evaluate(element => { element.scrollTop = 500; });
  const scroll = await article.evaluate(element => element.scrollTop);
  const trigger = browser.locator('.browser-toolbar').getByRole('button', { name: '「notes.txt」的文件操作', exact: true });
  await trigger.click();
  const action = page.getByRole('menuitem', { name: '在文件管理器中显示', exact: true });
  await action.evaluate(element => (element as HTMLButtonElement).click());
  expect(calls).toHaveLength(0);
  await expect(browser.getByRole('alert')).toContainText('请在本机点击');
  await action.click();
  await expect.poll(() => calls.length).toBe(1);
  const url = new URL(calls[0]!.url);
  expect(calls[0]!.method).toBe('POST'); expect(url.searchParams.get('path')).toBe('notes.txt'); expect(url.searchParams.get('root')).toBe(root);
  await expect(browser.getByRole('status')).toContainText('命令已退出');
  expect(await article.evaluate(element => element.scrollTop)).toBe(scroll);
  await expect(panel.getByLabel('Multivac 草稿')).toHaveValue('保留正文');
});

test('超限或二进制文件从文件名菜单定位和打开，文件失效时不引导其他打开方式', async ({ page, request }, testInfo) => {
  await resetE2eState(request);
  const sessionId = crypto.randomUUID();
  const created = await request.post(`${fakeApiRoot}/api/sessions`, { data: { sessionId, title: '大文件定位' } });
  const root = (await created.json()).workingDirectory.path as string;
  mkdirSync(join(root, 'logs'));
  const path = 'logs/large.txt';
  writeFileSync(join(root, path), Buffer.alloc(512 * 1024 + 1, 'x'));
  writeFileSync(join(root, 'binary.txt'), Buffer.alloc(1));
  writeFileSync(join(root, 'gone.txt'), '即将删除');
  writeFileSync(join(root, 'small.txt'), '正常预览');
  const calls: Array<{ endpoint: string; params: Record<string, string> }> = [];
  await page.route(/\/files\/(reveal|open)\?/, async route => {
    const url = new URL(route.request().url());
    calls.push({ endpoint: `${route.request().method()} ${url.pathname}`, params: Object.fromEntries(url.searchParams) });
    if (url.pathname.endsWith('/open')) {
      await route.fulfill({ status: 400, json: { error: { code: 'INVALID_REQUEST', message: '当前平台不支持。' } } });
    } else await route.fulfill({ json: { message: '定位命令已退出。' } });
  });
  await page.goto('/'); await openPanel(page, 'workspace');
  await page.getByRole('button', { name: '查看文件', exact: true }).click();
  const browser = page.getByRole('region', { name: '工作目录文件浏览' });
  const reader = browser.locator('.file-reader');
  const click = (name: string) => browser.getByRole('button', { name, exact: true }).click();
  const caret = browser.locator('.browser-toolbar .file-action-caret');
  const choose = async (path: string, action: string) => {
    await browser.locator('.browser-toolbar').getByRole('button', { name: `「${path}」的文件操作`, exact: true }).click();
    await page.getByRole('menuitem', { name: action, exact: true }).click();
  };
  await click('small.txt');
  await expect(browser.getByRole('article')).toContainText('正常预览');
  await page.mouse.move(0, 0);
  await expect(caret).toHaveCSS('opacity', '0');
  await click('logs'); await click('large.txt');
  await expect(reader.getByRole('alert')).toContainText('无法预览此文件');
  await expect(reader.getByRole('alert')).toContainText('512 KiB');
  await expect(reader.getByRole('alert')).toContainText('点击上方文件名');
  await expect(reader.getByRole('button')).toHaveCount(0);
  await expect(caret).toHaveCSS('opacity', '1');
  await page.screenshot({ path: testInfo.outputPath('large-file.png') });
  await choose(path, '在文件管理器中显示');
  await expect(browser.getByRole('status')).toContainText('定位命令已退出');
  await choose(path, '打开所在文件夹');
  await expect.poll(() => calls.length).toBe(2);
  await choose(path, '用默认程序打开');
  await expect(browser.locator('.browser-toast')).toContainText('当前平台不支持');
  await click('关闭提示');
  await click('binary.txt');
  await expect(reader.getByRole('alert')).toContainText('二进制');
  await choose('binary.txt', '打开所在文件夹');
  await expect(browser.getByRole('status')).toContainText('定位命令已退出');
  const base = `POST /api/sessions/${sessionId}/files`;
  expect(calls).toEqual([
    { endpoint: `${base}/reveal`, params: { path, root, kind: 'file' } },
    { endpoint: `${base}/reveal`, params: { path: 'logs', root, kind: 'directory' } },
    { endpoint: `${base}/open`, params: { path, root } },
    { endpoint: `${base}/reveal`, params: { path: '', root, kind: 'directory' } },
  ]);
  unlinkSync(join(root, 'gone.txt'));
  await click('gone.txt');
  await expect(reader.getByRole('alert')).toContainText('无法读取文件');
  await expect(reader.getByRole('alert')).toContainText('不存在');
  await expect(reader.getByRole('alert')).not.toContainText('点击上方文件名');
  await expect(reader.getByRole('button')).toHaveCount(0);
});
