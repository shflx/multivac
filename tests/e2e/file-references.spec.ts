import { mkdirSync, writeFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type Page, type APIRequestContext } from '@playwright/test';
import { expectTurnSettled, fakeApiRoot, openPanel, resetE2eState, selectWorkspaceLayout, setWorkspaceMode } from './test-state.js';

test('真实历史文件链接刷新后保留来源，打开行号/章节并保存草稿与阅读历史', async ({ page, request }, testInfo) => {
  await resetE2eState(request);
  const sessionId = crypto.randomUUID();
  const created = await request.post(`${fakeApiRoot}/api/sessions`, { data: { sessionId, title: '回复原文验收' } });
  const root = (await created.json()).workingDirectory.path as string;
  writeFileSync(join(root, 'source.ts'), Array.from({ length: 150 }, (_, line) => `export const line${line + 1} = ${line + 1};`).join('\n'));
  writeFileSync(join(root, 'readme.md'), '# 阅读说明\n\n' + '背景段落\n\n'.repeat(50) + '## 阅读现场\n\n章节原文');
  await page.goto('/'); await openPanel(page, 'workspace');
  const panel = page.locator(`.conversation-panel[data-session-id="${sessionId}"]`);
  await panel.getByLabel('Multivac 草稿').fill('阅读源码'); await panel.getByLabel('发送消息').click();
  await expectTurnSettled(panel);
  await request.post(`${fakeApiRoot}/api/__e2e/assistant/events/body`, { data: { sessionId, messageId: 'file-reply', delta: '[实现代码](source.ts#L80) 和 [阅读现场](readme.md#阅读现场)。正文路径也可打开。', completed: false } });
  await expect(panel.getByRole('button', { name: '打开原文 source.ts' })).toHaveCount(0);
  await request.post(`${fakeApiRoot}/api/__e2e/assistant/events/body`, { data: { sessionId, messageId: 'file-reply', delta: '[实现代码](source.ts#L80) 和 [阅读现场](readme.md#阅读现场)。正文路径也可打开。', completed: true } });
  await expect(panel.getByRole('button', { name: '打开原文 source.ts' })).toBeVisible();
  await panel.getByLabel('Multivac 草稿').fill('未发送草稿');
  await panel.getByRole('button', { name: '打开原文 source.ts' }).click();
  const browser = panel.getByRole('region', { name: '工作目录文件浏览' });
  await expect(browser.getByRole('article')).toContainText('line80');
  await expect(browser.locator('.location-line[data-line="80"]')).toBeInViewport();
  await expect(panel.getByLabel('Multivac 草稿')).toHaveValue('未发送草稿');
  await panel.getByRole('button', { name: '打开原文 readme.md' }).click();
  await expect(browser.getByRole('heading', { name: '阅读现场', exact: true })).toBeVisible();
  await browser.getByRole('button', { name: '返回上一处阅读' }).click();
  await expect(browser.getByRole('article')).toContainText('line80');
  await page.reload(); await openPanel(page, 'workspace');
  await expect(panel.getByRole('button', { name: '打开原文 source.ts' })).toBeVisible();
  const pageResponse = await request.get(`${fakeApiRoot}/api/sessions/${sessionId}/session`);
  expect(pageResponse.ok()).toBeTruthy();
  const snapshot = await pageResponse.json();
  const source = snapshot.messages.find((message: { fileReferences?: unknown[] }) => message.fileReferences?.length);
  expect(source.fileReferences[0].root).toBe(root);
  await page.screenshot({ path: testInfo.outputPath('reference.png') });
  unlinkSync(join(root, 'source.ts'));
  await panel.getByRole('button', { name: '打开原文 source.ts' }).click();
  await expect(panel.getByRole('alert')).toContainText('不存在');
  await expect(panel.getByLabel('Multivac 草稿')).toHaveValue('未发送草稿');
});

test('回复原文校验延迟时，切换文件或离开工作区会取消旧打开请求', async ({ page, request }) => {
  await resetE2eState(request);
  const sessionId = crypto.randomUUID();
  const created = await request.post(`${fakeApiRoot}/api/sessions`, { data: { sessionId, title: '原文打开竞争' } });
  const root = (await created.json()).workingDirectory.path as string;
  for (const [path, text] of [['current.txt', '当前文件内容'], ['next.txt', '新选择文件内容'], ['old.txt', '过期文件内容']]) writeFileSync(join(root, path!), text!);
  await page.goto('/'); await openPanel(page, 'workspace');
  const panel = page.locator(`.conversation-panel[data-session-id="${sessionId}"]`);
  await expect(panel.getByLabel('Multivac 草稿')).toBeEditable();
  await request.post(`${fakeApiRoot}/api/__e2e/assistant/events/body`, { data: { sessionId, messageId: 'open-race', delta: '[旧原文](old.txt)', completed: true } });
  await expect(panel.getByRole('button', { name: '打开原文 old.txt' })).toBeVisible();
  await panel.getByRole('button', { name: '查看文件', exact: true }).click();
  const browser = panel.getByRole('region', { name: '工作目录文件浏览' });
  for (const action of ['file', 'hide']) {
    await browser.getByRole('button', { name: 'current.txt', exact: true }).click();
    await expect(browser.getByRole('article')).toContainText('当前文件内容');
    let release!: () => void;
    let entered!: () => void;
    let finished!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const completed = new Promise<void>((resolve) => { finished = resolve; });
    await page.route('**/files/content?*', async (route) => {
      if (new URL(route.request().url()).searchParams.get('path') !== 'old.txt') { await route.continue(); return; }
      const response = await route.fetch(); entered(); await gate;
      try { await route.fulfill({ response }); } finally { finished(); }
    });
    await panel.getByRole('button', { name: '打开原文 old.txt' }).click();
    await started;
    if (action === 'file') {
      await browser.getByRole('button', { name: 'next.txt', exact: true }).click();
      await expect(browser.getByRole('article')).toContainText('新选择文件内容');
    } else await openPanel(page, 'home');
    release(); await completed;
    if (action === 'hide') { await expect(page.locator('.workspace-page')).toBeHidden(); await openPanel(page, 'workspace'); }
    await expect(browser.getByRole('article')).toContainText(action === 'file' ? '新选择文件内容' : '当前文件内容');
    await expect(panel.getByRole('alert')).toHaveCount(0);
    await page.unroute('**/files/content?*');
  }
});

async function setupTree(page: Page, request: APIRequestContext, parallel = false) {
  await resetE2eState(request);
  if (parallel) await request.post(`${fakeApiRoot}/api/sessions`, { data: { sessionId: crypto.randomUUID(), title: '另一会话' } });
  const sessionId = crypto.randomUUID();
  const created = await request.post(`${fakeApiRoot}/api/sessions`, { data: { sessionId, title: '目录定位' } });
  const root = (await created.json()).workingDirectory.path as string;
  const deep = 'src/lib/code/target.ts';
  for (const dir of ['docs', 'invalid', 'src/lib/code']) mkdirSync(join(root, dir), { recursive: true });
  writeFileSync(join(root, 'docs/start.txt'), '起点');
  writeFileSync(join(root, 'invalid/short.txt'), '仅一行');
  for (let i = 0; i < 60; i++) writeFileSync(join(root, `src/lib/code/a${i}.ts`), '');
  writeFileSync(join(root, deep), Array.from({ length: 150 }, (_, i) => `line${i + 1}`).join('\n'));
  await page.goto('/'); await openPanel(page, 'workspace');
  if (parallel) {
    await selectWorkspaceLayout(page, 2);
    await setWorkspaceMode(page, 'parallel');
    await expect(page.locator('.conversation-panel:visible')).toHaveCount(2);
  }
  const panel = page.locator(`.conversation-panel[data-session-id="${sessionId}"]`);
  await expect(panel.getByLabel('Multivac 草稿')).toBeEditable();
  await request.post(`${fakeApiRoot}/api/__e2e/assistant/events/body`, { data: {
    sessionId, messageId: 'tree', completed: true,
    delta: `[相对](docs/start.txt) [绝对](${encodeURI(join(root, deep))}#L80) [越界](invalid/short.txt#L2)`,
  } });
  const jump = (path: string) => panel.getByRole('button', { name: `打开原文 ${path}` }).click();
  const tree = panel.getByLabel('会话工作目录', { exact: true });
  const row = (name: string) => tree.getByRole('button', { name, exact: true });
  return { panel, tree, row, jump, deep, root };
}

test('原文跳转同步目录树，保留其他展开项，失败不改选中和展开', async ({ page, request }) => {
  const { panel, tree, row, jump, deep } = await setupTree(page, request);
  await jump('docs/start.txt');
  await expect(panel.getByRole('article', { name: '预览 docs/start.txt' })).toContainText('起点');
  await expect(row('start.txt')).toHaveAttribute('aria-current', 'true');
  await jump('invalid/short.txt');
  await expect(panel.getByRole('alert')).toContainText('引用行号已失效');
  await expect(row('invalid')).toHaveAttribute('aria-expanded', 'false');
  await expect(row('start.txt')).toHaveAttribute('aria-current', 'true');
  await tree.getByLabel('目录文件名搜索').fill('start');
  await expect(tree.getByText('docs/start.txt', { exact: true })).toBeVisible();

  await jump(deep);
  await expect(tree.getByLabel('目录文件名搜索')).toHaveValue('');
  await expect(row('docs')).toHaveAttribute('aria-expanded', 'true');
  await expect(row('target.ts')).toHaveAttribute('aria-current', 'true');
  await expect(row('target.ts')).toBeInViewport({ ratio: 0.99 });
  await expect(panel.locator('.browser-reader .location-line[data-line="80"]')).toBeInViewport();
  await jump('docs/start.txt');
  await expect(row('start.txt')).toBeInViewport({ ratio: 0.99 });

  await row('src').click();
  await expect(row('target.ts')).toHaveCount(0);
  const loading = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.route('**/files?path=src%2Flib%2Fcode&*', async route => {
    loading.resolve();
    await release.promise;
    await route.continue();
  }, { times: 1 });
  await jump(deep);
  await loading.promise;
  await jump('docs/start.txt');
  await expect(row('start.txt')).toHaveAttribute('aria-current', 'true');
  release.resolve();
  await expect(row('target.ts')).toBeAttached();
  await expect(row('start.txt')).toBeInViewport({ ratio: 0.99 });

  await row('docs').click();
  await expect(row('start.txt')).toHaveCount(0);
  await panel.getByLabel('切换文件目录').click();
  await jump(deep);
  await expect(panel.locator('.file-reader-name')).toHaveText('target.ts');
  await expect(tree).toBeHidden();
  await panel.getByLabel('切换文件目录').click();
  await expect(row('target.ts')).toBeInViewport({ ratio: 0.99 });
  await expect(row('docs')).toHaveAttribute('aria-expanded', 'false');
});

test('并排会话跳转深层原文后，聚焦视图中的选中行可见', async ({ page, request }) => {
  const { jump, deep, row } = await setupTree(page, request, true);
  await jump(deep);
  await expect(page.locator('.conversation-panel:visible')).toHaveCount(1);
  await expect(row('target.ts')).toHaveAttribute('aria-current', 'true');
  await expect(row('target.ts')).toBeInViewport({ ratio: 0.99 });
});

for (const manual of [false, true]) {
  test(`上方目录迟到加载后，${manual ? '保留用户主动滚动的位置' : '跳转目标仍然可见'}`, async ({ page, request }) => {
    const { jump, deep, tree, row, root } = await setupTree(page, request);
    mkdirSync(join(root, 'above'));
    for (let i = 0; i < 60; i++) writeFileSync(join(root, `above/note${i}.txt`), '');
    await jump(deep);
    await expect(row('target.ts')).toBeInViewport({ ratio: 0.99 });
    await row('above').click();
    await expect(row('note59.txt')).toBeAttached();
    await tree.getByLabel('目录文件名搜索').fill('start');
    await expect(tree.getByText('docs/start.txt', { exact: true })).toBeVisible();

    const release = Promise.withResolvers<void>();
    await page.route('**/files?path=above&*', async route => {
      await release.promise;
      await route.continue();
    }, { times: 1 });
    const viewport = tree.locator('.scroll-area-viewport');
    const target = row(manual ? 'target.ts' : 'start.txt');
    try {
      await jump(manual ? deep : 'docs/start.txt');
      await expect(target).toHaveAttribute('aria-current', 'true');
      await expect(target).toBeInViewport({ ratio: 0.99 });
      if (manual) {
        await viewport.hover();
        await page.mouse.wheel(0, -3000);
        await expect.poll(() => viewport.evaluate(element => element.scrollTop)).toBe(0);
      }
    } finally { release.resolve(); }
    await expect(row('note59.txt')).toBeAttached();
    if (manual) {
      await expect(target).not.toBeInViewport();
      expect(await viewport.evaluate(element => element.scrollTop)).toBe(0);
    } else await expect(target).toBeInViewport({ ratio: 0.99 });
  });
}

test('消息文件链接打开超限文件时选中原文件并保留定位入口', async ({ page, request }) => {
  await resetE2eState(request);
  const sessionId = crypto.randomUUID();
  const created = await request.post(`${fakeApiRoot}/api/sessions`, { data: { sessionId, title: '大文件引用' } });
  const root = (await created.json()).workingDirectory.path as string;
  writeFileSync(join(root, 'large.txt'), Buffer.alloc(512 * 1024 + 1, 'x'));
  writeFileSync(join(root, 'small.txt'), '正常预览');
  await page.goto('/'); await openPanel(page, 'workspace');
  const panel = page.locator(`.conversation-panel[data-session-id="${sessionId}"]`);
  await expect(panel.getByLabel('Multivac 草稿')).toBeEditable();
  await request.post(`${fakeApiRoot}/api/__e2e/assistant/events/body`, { data: { sessionId, messageId: 'large-file', delta: '[日志](large.txt) 和 [说明](small.txt)', completed: true } });
  await panel.getByRole('button', { name: '打开原文 large.txt' }).click();
  const browser = panel.getByRole('region', { name: '工作目录文件浏览' });
  await expect(browser.locator('.file-reader-name')).toHaveText('large.txt');
  await expect(browser.getByRole('alert')).toContainText('512 KiB');
  await expect(browser.locator('.file-reader').getByRole('button')).toHaveCount(0);
  await browser.locator('.browser-toolbar').getByRole('button', { name: '「large.txt」的文件操作', exact: true }).click();
  await expect(page.getByRole('menuitem', { name: '在文件管理器中显示', exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await panel.getByRole('button', { name: '打开原文 small.txt' }).click();
  await expect(browser.getByRole('article')).toContainText('正常预览');
  await expect(browser.locator('.file-reader').getByRole('alert')).toHaveCount(0);
  unlinkSync(join(root, 'large.txt'));
  await panel.getByRole('button', { name: '打开原文 large.txt' }).click();
  await expect(panel.getByRole('alert')).toContainText('不存在');
  await expect(browser.getByRole('article')).toContainText('正常预览');
});
