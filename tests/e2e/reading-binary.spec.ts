import { expect, test } from '@playwright/test';
import { openReadingTab, saveReadingNote } from './reading-helpers.js';
import { openPanel, fakeApiRoot } from './test-state.js';
import { textPdf, epub, epubFiles, outlinePdf } from '../../apps/server/tests/fixtures/binary-books.js';

// EPUB 按视口重排，短章节在部分字体下会落在同一页。用足够的正文保证可以真实翻页。
function multiPageEpub() {
  const files = epubFiles();
  const chapter = 'OPS/second.xhtml';
  files[chapter] = files[chapter]!.replace('</body>', '<p>第二章的续文。</p>'.repeat(32) + '</body>');
  return epub(files);
}

for (const format of ['pdf', 'epub'] as const) {
  test(`${format} 文件导入后可翻页、标注、记笔记并刷新恢复`, async ({ page, request }) => {
    await page.addInitScript(() => { File.prototype.arrayBuffer = async () => { throw new Error('二进制导入不应在浏览器整本读入内存'); }; });
    const uploads: string[] = [];
    page.on('request', req => { if (req.url().includes('/books/upload?')) uploads.push(req.headers()['content-type'] ?? ''); });
    await page.goto('/');
    await expect(page.getByLabel('Multivac 草稿')).toBeEditable();
    await openPanel(page, 'management');
    await page.getByRole('complementary', { name: '管理导航' }).getByRole('button', { name: '读书', exact: true }).click();
    await page.getByRole('button', { name: '导入书籍' }).click();
    await page.getByLabel('书籍文件', { exact: true }).setInputFiles({ name: `格式验证.${format}`, mimeType: format === 'pdf' ? 'application/pdf' : 'application/epub+zip', buffer: format === 'pdf' ? textPdf() : multiPageEpub() });
    await page.getByRole('button', { name: '导入', exact: true }).click();
    await expect(page.locator('.reading-toolbar h2')).toHaveText('格式验证', { timeout: 20_000 });
    expect(uploads).toEqual(['application/octet-stream']);
    const firstText = format === 'pdf' ? 'First PDF page.' : '第一章真实正文😀 & 引用。';
    await expect(format === 'pdf' ? page.locator('.reading-pdf-text-layer') : page.getByLabel('书籍正文')).toContainText(firstText);
    if (format === 'pdf') await expect(page.getByRole('button', { name: '当前页书签' })).toBeEnabled();
    await expect(page.getByRole('button', { name: '下一页', exact: true })).toBeEnabled();
    await page.getByRole('button', { name: '下一页', exact: true }).click();
    await expect(page.getByLabel('页码', { exact: true })).toHaveValue('2');
    if (format === 'epub') await expect(page.getByLabel('书籍正文')).toContainText('第二章的续文。');
    await page.getByRole('button', { name: '上一页', exact: true }).click();
    await expect(page.getByLabel('页码', { exact: true })).toHaveValue('1');
    await page.getByRole('button', { name: '当前页书签' }).click();
    await expect(page.getByRole('button', { name: '当前页书签' })).toHaveAttribute('aria-pressed', 'true');
    await page.getByRole('button', { name: '为当前页写笔记' }).click();
    await saveReadingNote(page, `${format} 阅读笔记`);
    const books = await (await request.get(`${fakeApiRoot}/api/reading/books`)).json();
    const book = books.books.find((entry: { title: string; format: string }) => entry.title === '格式验证' && entry.format === format);
    expect(book).toBeTruthy();
    const notes = await (await request.get(`${fakeApiRoot}/api/reading/books/${book.id}/notes`)).json();
    expect(notes.notes[0].location.bookId).toBe(book.id);
    expect(notes.notes[0].location.version).toBe(book.version);
    expect(notes.notes[0].reference).toBeUndefined();
    await page.reload(); await openPanel(page, 'management');
    await page.getByRole('complementary', { name: '管理导航' }).getByRole('button', { name: '读书', exact: true }).click();
    await expect(page.locator('.reading-toolbar h2')).toHaveText('格式验证');
    await expect(page.getByRole('button', { name: '当前页书签' })).toHaveAttribute('aria-pressed', 'true');
    await page.getByRole('button', { name: '阅读笔记', exact: true }).click();
    await expect(page.locator('.reading-note-preview')).toHaveText(`${format} 阅读笔记`);
  });
}

test('扫描 PDF 可显示原页并明确文字能力限制，损坏 EPUB 不替换当前书', async ({ page }) => {
  await page.goto('/'); await openPanel(page, 'management');
  await page.getByRole('complementary', { name: '管理导航' }).getByRole('button', { name: '读书', exact: true }).click();
  await page.getByRole('button', { name: '导入书籍' }).click();
  await page.getByLabel('书籍文件', { exact: true }).setInputFiles({ name: '扫描.pdf', mimeType: 'application/pdf', buffer: textPdf(['']) });
  await page.getByRole('button', { name: '导入', exact: true }).click();
  await expect(page.getByRole('button', { name: '本页文字说明' })).toBeVisible({ timeout: 20_000 });
  await expect(page.locator('.reading-pdf-warning')).toHaveCount(0);
  await page.getByRole('button', { name: '本页文字说明' }).click();
  await expect(page.locator('.reading-pdf-warning')).toContainText('本版本不提供 OCR');
  await page.getByRole('button', { name: '关闭文字说明' }).click();
  await expect(page.locator('.reading-pdf-sheet canvas')).toBeVisible();
  await page.getByRole('button', { name: '当前页书签' }).click();
  await expect(page.getByRole('button', { name: '当前页书签' })).toHaveAttribute('aria-pressed', 'true');
  await openReadingTab(page, '书架');
  await page.getByRole('button', { name: '导入书籍' }).click();
  await page.getByLabel('书籍文件', { exact: true }).setInputFiles({ name: '损坏.epub', mimeType: 'application/epub+zip', buffer: Buffer.from('not an epub') });
  await page.getByRole('button', { name: '导入', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('EPUB 文件损坏');
  await expect(page.locator('.reading-toolbar h2')).toHaveText('扫描');
});

test('PDF 内嵌中文目录显示层级，点击跳到目标页，刷新后保留目录和位置', async ({ page }) => {
  await page.goto('/'); await openPanel(page, 'management');
  await page.getByRole('complementary', { name: '管理导航' }).getByRole('button', { name: '读书', exact: true }).click();
  await page.getByRole('button', { name: '导入书籍' }).click();
  await page.getByLabel('书籍文件', { exact: true }).setInputFiles({ name: '中文目录.pdf', mimeType: 'application/pdf', buffer: outlinePdf() });
  await page.getByRole('button', { name: '导入', exact: true }).click();
  await expect(page.locator('.reading-toolbar h2')).toHaveText('中文目录', { timeout: 20_000 });
  await expect(page.getByRole('button', { name: '下一页', exact: true })).toBeEnabled();
  await openReadingTab(page, '目录');
  const toc = page.getByRole('navigation', { name: '目录', exact: true });
  await expect(toc.getByRole('button')).toHaveText(['正文', '第一章', '第一节', '第二章', '外部资源', '失效目录']);
  await expect(toc.getByRole('button', { name: '正文', exact: true })).toBeDisabled();
  await expect(toc.getByRole('button', { name: '外部资源' })).toBeDisabled();
  await expect(toc.getByRole('button', { name: '失效目录' })).toBeDisabled();
  await expect(toc.getByRole('button', { name: '第一节' })).toHaveCSS('padding-left', '40px');
  await toc.getByRole('button', { name: '第二章' }).click();
  await expect(page.getByLabel('页码', { exact: true })).toHaveValue('3');
  await expect(toc.getByRole('button', { name: '第二章' })).toHaveAttribute('aria-current', 'location');
  await page.reload(); await openPanel(page, 'management');
  await page.getByRole('complementary', { name: '管理导航' }).getByRole('button', { name: '读书', exact: true }).click();
  await expect(page.locator('.reading-toolbar h2')).toHaveText('中文目录', { timeout: 20_000 });
  await expect(page.getByLabel('页码', { exact: true })).toHaveValue('3');
  await expect(page.getByRole('navigation', { name: '目录', exact: true }).getByRole('button', { name: '第二章' })).toHaveAttribute('aria-current', 'location');
});
