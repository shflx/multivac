import { expect, test, type Page } from '@playwright/test';
import { analysisEvidenceHref, type AnalysisNotebook, type AnalysisTurn, type Note } from '@multivac/contracts';
import { textPdf } from '../../apps/server/tests/fixtures/binary-books.js';
import { fakeApiRoot, openPanel } from './test-state.js';

async function openAnalysis(page: Page) {
  await expect(page.getByRole('button', { name: '快捷键', exact: true })).toBeVisible();
  await openPanel(page, 'management');
  await page.getByRole('complementary', { name: '管理导航' }).getByRole('button', { name: '分析本', exact: true }).click();
}

test('分析本桌面流程保存资料、项目、回答、版本与独立导出', async ({ page, request }) => {
  test.setTimeout(70_000);
  const api = `${fakeApiRoot}/api`;
  for (const name of ['分析项目甲', '分析项目乙']) expect((await request.post(`${api}/projects`, { data: { name } })).ok()).toBeTruthy();
  await page.goto('/');
  await openAnalysis(page);
  await page.getByLabel('分析本名称', { exact: true }).fill('评审分析本');
  const created = page.waitForResponse(response => response.url().endsWith('/api/analysis') && response.request().method() === 'POST');
  await page.getByRole('button', { name: '创建', exact: true }).click();
  const book = await (await created).json() as AnalysisNotebook;
  const sourcePanel = page.locator('.an-sources');
  const openSources = () => sourcePanel.getByRole('button', { name: '添加', exact: true }).click();
  await openSources();
  let dialog = page.getByRole('dialog', { name: '添加资料' });
  await dialog.getByLabel('上传文件').setInputFiles({ name: '要求.pdf', mimeType: 'application/pdf', buffer: textPdf(['Overview', 'Requirement']) });
  await dialog.getByRole('button', { name: '添加', exact: true }).click();
  await expect(sourcePanel.getByText('2 页 · 已提取文字')).toBeVisible();
  await openSources();
  dialog = page.getByRole('dialog', { name: '添加资料' });
  await dialog.getByLabel('上传文件').setInputFiles({ name: '界面.png', mimeType: 'image/png', buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aF3sAAAAASUVORK5CYII=', 'base64') });
  await dialog.getByRole('button', { name: '添加', exact: true }).click();
  await expect(sourcePanel.getByText('界面.png', { exact: true })).toBeVisible();
  await openSources();
  await page.getByRole('dialog', { name: '添加资料' }).getByRole('tab', { name: '网页链接' }).click();
  await expect(page.getByRole('dialog', { name: '添加资料' }).getByRole('button', { name: '添加', exact: true })).toBeDisabled();
  await page.getByRole('dialog', { name: '添加资料' }).getByRole('button', { name: '取消' }).click();
  await sourcePanel.getByRole('button', { name: '关联', exact: true }).click();
  const project = page.getByRole('dialog', { name: '关联项目' });
  await project.getByRole('checkbox', { name: /分析项目甲/ }).check();
  await project.getByRole('checkbox', { name: /分析项目乙/ }).check();
  await project.getByRole('button', { name: '保存关联' }).click();
  await expect(sourcePanel.getByText('分析项目乙', { exact: true })).toBeVisible();
  const current = await (await request.get(`${api}/analysis/${book.id}`)).json() as AnalysisNotebook;
  const pdf = current.sources.find(source => source.kind === 'pdf')!;
  const href = analysisEvidenceHref({ kind: 'source', sourceId: pdf.id, name: pdf.name, page: 2 });
  const sha = 'a'.repeat(40);
  const code = analysisEvidenceHref({ kind: 'code', projectId: current.projectIds[0]!, path: 'src/example.ts', line: 12, sha });

  // 这里验证浏览器交互。真实 Pi、Git 和依据生成由服务端集成用例覆盖。
  let turns: AnalysisTurn[] = [];
  await page.route(`**/api/analysis/${book.id}/conversation`, async route => {
    if (route.request().method() === 'POST') {
      const input = route.request().postDataJSON() as { id: string; question: string };
      turns = [{ ...input, status: 'completed', reads: ['要求.pdf · p2', `src/example.ts:12 @ ${sha}`],
        answer: `规格与实现一致。[要求.pdf · p2](${href}) [example.ts:12](${code} "src/example.ts:12 @ ${sha}")` }];
    }
    await route.fulfill({ json: { turns } });
  });
  await page.getByText('新建笔记', { exact: true }).click();
  const title = page.getByRole('textbox', { name: '笔记标题', exact: true });
  await title.click();
  await expect(title).toHaveCSS('outline-style', 'none');
  const body = page.getByRole('textbox', { name: '笔记正文', exact: true });
  await body.click();
  await expect(body).toHaveCSS('outline-style', 'none');
  await body.fill('笔记开头。笔记结尾。');
  await page.getByRole('textbox', { name: '向分析助手提问' }).fill('对照第 2 页与实现');
  await page.getByRole('button', { name: '发送问题' }).click();
  await expect(page.locator('.an-trace')).toContainText('读取了 2 项资料或文件');
  // 用文字实际位置点击「笔记」之后，避免依赖不同平台的 Home 键行为。
  const cursor = await body.locator('p').first().evaluate(paragraph => {
    const range = document.createRange();
    range.setStart(paragraph.firstChild!, 1);
    range.setEnd(paragraph.firstChild!, 2);
    const glyph = range.getBoundingClientRect();
    const box = paragraph.getBoundingClientRect();
    return { x: glyph.right - box.left - 1, y: glyph.top + glyph.height / 2 - box.top };
  });
  await body.locator('p').first().click({ position: cursor });
  await expect.poll(() => body.evaluate(() => window.getSelection()?.anchorOffset)).toBe(2);
  await page.getByRole('button', { name: '插入当前笔记', exact: true }).click();
  await expect(body.getByText('将插入到这里 · 光标位置')).toBeVisible();
  const insert = page.getByRole('dialog', { name: '插入当前笔记' });
  await insert.getByRole('button', { name: '插入', exact: true }).click();
  await expect(page.getByText('已插入并保存为版本 2。')).toBeVisible();
  await expect(body.getByRole('link', { name: '要求.pdf · p2' })).toBeVisible();
  const noteNow = (await (await request.get(`${api}/analysis/${book.id}`)).json() as AnalysisNotebook).notes[0]!;
  const saved = await (await request.get(`${api}/analysis/${book.id}/notes/${noteNow.id}`)).json() as Note;
  expect(saved.body.indexOf('规格与实现一致')).toBeGreaterThan(0);
  expect(saved.body).toMatch(/^笔记规格与实现一致/u);
  expect(saved.body.indexOf('规格与实现一致')).toBeLessThan(saved.body.indexOf('笔记结尾'));
  await body.getByRole('link', { name: '要求.pdf · p2' }).click();
  await expect(page.getByRole('dialog', { name: '资料预览' }).locator('iframe')).toHaveAttribute('src', /#page=2$/u);
  await page.getByRole('dialog', { name: '资料预览' }).getByRole('button', { name: '关闭' }).click();
  await page.getByRole('button', { name: '版本历史' }).click();
  await expect(page.getByRole('dialog', { name: '版本历史' }).getByText('v2', { exact: true }).first()).toBeVisible();
  await page.getByRole('button', { name: '关闭版本历史' }).click();
  await page.getByRole('button', { name: '更多笔记操作' }).click();
  await page.getByRole('menuitem', { name: '导出到笔记库' }).click();
  await expect(page.getByText('已导出到笔记库。')).toBeVisible();
  const library = await (await request.get(`${api}/notes`)).json() as { notes: { id: string }[] };
  const exported = await (await request.get(`${api}/notes/${library.notes[0]!.id}`)).json() as Note;
  expect(exported.body).toContain(`src/example.ts:12 @ ${sha}`);
  expect(exported.body).not.toContain('#analysis-evidence/');
  await page.getByRole('textbox', { name: '向分析助手提问' }).fill('尚未发送的问题');
  await page.reload();
  await openAnalysis(page);
  await expect(sourcePanel.getByText('评审分析本')).toBeVisible();
  await expect(page.getByRole('textbox', { name: '向分析助手提问' })).toHaveValue('尚未发送的问题');
  const other = await page.context().newPage();
  try {
    await other.goto('/');
    await openAnalysis(other);
    await body.fill('旧标签页草稿');
    const otherBody = other.getByRole('textbox', { name: '笔记正文', exact: true });
    await otherBody.fill('新版正文');
    await other.getByRole('button', { name: '保存笔记', exact: true }).click();
    await expect(other.getByRole('button', { name: '已保存', exact: true })).toBeVisible();
    const save = page.getByRole('button', { name: '保存笔记', exact: true });
    await save.click();
    await expect(page.getByText('服务端已有 v3，本机草稿已保留')).toBeVisible();
    await expect(body).toHaveText('旧标签页草稿');
    const latest = await (await request.get(`${api}/analysis/${book.id}/notes/${noteNow.id}`)).json() as Note;
    expect(latest.body).toBe('新版正文');
  } finally { await other.close(); }
  await page.setViewportSize({ width: 760, height: 900 });
  await expect(page.getByRole('region', { name: '管理请在桌面使用' })).toBeVisible();
});
