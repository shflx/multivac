import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { fakeApiRoot, openPanel, resetE2eState } from './test-state.js';

test('行内绝对路径随正文折行，空格目录不截断，点击与键盘打开准确文件', async ({ page, request }, testInfo) => {
  await resetE2eState(request);
  const sessionId = crypto.randomUUID();
  const response = await request.post(`${fakeApiRoot}/api/sessions`, { data: { sessionId, title: '路径折行' } });
  const root = (await response.json()).workingDirectory.path as string;
  const directory = '.hidden/' + 'very-long-source-directory/'.repeat(6);
  const plain = directory + 'main.ts';
  const spaced = directory + '中文 目录/example.ts';
  for (const path of [plain, spaced, 'main.ts', '目录/example.ts']) {
    mkdirSync(join(root, path, '..'), { recursive: true });
    writeFileSync(join(root, path), `// ${path}\nconst value = 1;\n`);
  }
  await page.goto('/'); await openPanel(page, 'workspace');
  const panel = page.locator(`.conversation-panel[data-session-id="${sessionId}"]`);
  const delta = `实现：\`${root}/${plain}\`。\n\n位置：\`${root}/${spaced}:2\`。\n\n检查：main.ts，${root}/main.ts; [入口](main.ts#L2)\n\n\`main.ts:2:3\` 和 \`missing.ts\`。`;
  await request.post(`${fakeApiRoot}/api/__e2e/assistant/events/body`, { data: { sessionId, messageId: 'paths', delta, completed: true } });
  const body = panel.locator('.markdown-body').filter({ hasText: '实现：' });
  await expect(body).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('paths.png') });
  const link = body.getByRole('button', { name: `打开原文 ${plain}`, exact: true });
  const target = body.getByRole('button', { name: `打开原文 ${spaced}:2`, exact: true });
  expect.soft(await link.evaluate(e => e.getClientRects().length)).toBeGreaterThan(1);
  await expect.soft(body.getByRole('button', { name: '打开原文 main.ts', exact: true })).toHaveCount(2);
  // 在同一个跨行入口内真实拖选，不能误开文件。
  const first = await link.evaluate(e => e.getClientRects()[0]!.toJSON());
  await page.mouse.move(first.left + 5, first.top + 6);
  await page.mouse.down();
  await page.mouse.move(first.left + 90, first.top + 6, { steps: 10 });
  await page.mouse.up();
  const selected = await page.evaluate(() => getSelection()?.toString());
  expect(selected).toBeTruthy();
  expect(`${root}/${plain}`).toContain(selected);
  await expect(panel.getByRole('region', { name: '工作目录文件浏览' })).toHaveCount(0);
  await page.evaluate(() => getSelection()?.removeAllRanges());
  await link.click();
  const article = panel.getByRole('article', { name: `预览 ${plain}` });
  await expect(article).toBeVisible();
  await expect(target).toHaveText(`${root}/${spaced}:2`);
  await target.press('Enter');
  await expect(panel.getByRole('article', { name: `预览 ${spaced}` }).locator('.location-line')).toHaveAttribute('data-line', '2');
});

test('挂载项目附加目录不扩大文件引用浏览范围', async ({ page, request }) => {
  await resetE2eState(request);
  const created = await request.post(`${fakeApiRoot}/api/projects`, { data: { name: '路径范围' } });
  const { project } = await created.json();
  const root = project.directories[0].path;
  const other = await request.post(`${fakeApiRoot}/api/projects`, { data: { name: '临时夹具' } });
  const outside = (await other.json()).project.directories[0].path;
  const extra = join(outside, 'extra');
  mkdirSync(extra);
  for (const folder of [root, extra, outside]) writeFileSync(join(folder, 'file.ts'), 'const ok = true;');
  const patch = await request.patch(`${fakeApiRoot}/api/projects/${project.projectId}`, { data: { directories: [root, extra] } });
  expect(patch.ok()).toBeTruthy();
  const sessionId = crypto.randomUUID();
  await request.post(`${fakeApiRoot}/api/sessions`, { data: { sessionId, title: '附加目录', workspaceId: project.projectId } });
  await page.addInitScript(id => localStorage.setItem('multivac.workspace.current', id), project.projectId);
  await page.goto('/'); await openPanel(page, 'workspace');
  const delta = `范围：\`${root}/file.ts\` 和 \`${extra}/file.ts\` 和 \`${outside}/file.ts\``;
  await request.post(`${fakeApiRoot}/api/__e2e/assistant/events/body`, { data: { sessionId, messageId: 'scope', delta, completed: true } });
  const body = page.locator('.markdown-body').filter({ hasText: '范围：' });
  await expect(body.locator('.file-reference-link')).toHaveText([`${root}/file.ts`]);
  for (const folder of [extra, outside]) {
    const response = await request.get(`${fakeApiRoot}/api/sessions/${sessionId}/files/content`, { params: { root: folder, path: 'file.ts' } });
    expect(response.status()).toBe(409);
  }
});

test('真实断行后的省略行号和同名片段不是入口，完整路径仍打开正确文件', async ({ page, request }) => {
  await resetE2eState(request);
  const sessionId = crypto.randomUUID();
  const response = await request.post(`${fakeApiRoot}/api/sessions`, { data: { sessionId, title: '路径断行' } });
  const root = (await response.json()).workingDirectory.path as string;
  mkdirSync(join(root, 'src'), { recursive: true });
  for (const path of ['a.ts', 'b.ts', 'src/b.ts']) writeFileSync(join(root, path), `// ${path}\n2\n3\n4\n5\n`);
  await page.goto('/'); await openPanel(page, 'workspace');
  const panel = page.locator(`.conversation-panel[data-session-id="${sessionId}"]`);
  const delta = `断行：a.ts:1 然后 ${root}/src/\nb.ts 和 \`:5\`。\n\n跨节点：${root}/src/\n\`b.ts\` 和 \`:5\`，完整：\`${root}/src/b.ts:2\``;
  await request.post(`${fakeApiRoot}/api/__e2e/assistant/events/body`, { data: { sessionId, messageId: 'broken', delta, completed: true } });
  const body = panel.locator('.markdown-body').filter({ hasText: '断行：' });
  await expect(body).toContainText(':5');
  await expect(body.locator('.file-reference-link')).toHaveText(['a.ts:1', `${root}/src/b.ts:2`]);
  await body.getByRole('button', { name: '打开原文 src/b.ts:2', exact: true }).click();
  await expect(panel.getByRole('article', { name: '预览 src/b.ts' }).locator('.location-line')).toHaveAttribute('data-line', '2');
});

test('网址以斜杠结尾时保留普通链接，下一行文件可打开到指定行', async ({ page, request }) => {
  await resetE2eState(request);
  const sessionId = crypto.randomUUID();
  const response = await request.post(`${fakeApiRoot}/api/sessions`, { data: { sessionId, title: '网址换行' } });
  const root = (await response.json()).workingDirectory.path as string;
  writeFileSync(join(root, 'b.ts'), '1\n2\n3\n');
  await page.goto('/'); await openPanel(page, 'workspace');
  const panel = page.locator(`.conversation-panel[data-session-id="${sessionId}"]`);
  const url = 'https://e.com/x/';
  const delta = `网址 ${url}\nb.ts:3`;
  await request.post(`${fakeApiRoot}/api/__e2e/assistant/events/body`, { data: { sessionId, messageId: 'url', delta, completed: true } });
  const body = panel.locator('.markdown-body').filter({ hasText: url });
  await expect(body.getByRole('link', { name: url })).toHaveAttribute('href', url);
  await body.getByRole('button', { name: '打开原文 b.ts:3', exact: true }).click();
  await expect(panel.getByRole('article', { name: '预览 b.ts' }).locator('.location-line')).toHaveAttribute('data-line', '3');
});
