import { expect, test } from '@playwright/test';
import { enterReader, openReadingTab, saveReadingNote } from './reading-helpers.js';
import { expectTurnSettled, fakeApiRoot, openPanel } from './test-state.js';

test('真实书籍从文件导入，切换与刷新读取持久书架', async ({ page, request }, testInfo) => {
  await page.goto('/');
  await openPanel(page, 'management');
  await page.getByRole('complementary', { name: '管理导航' }).getByRole('button', { name: '读书', exact: true }).click();
  await page.getByRole('button', { name: '导入书籍' }).click();
  await page.getByLabel('书籍文件', { exact: true }).setInputFiles({ name: '真实书籍.md', mimeType: 'text/markdown', buffer: Buffer.from('# 第一章\n\n这是从真实文件导入的正文😀。\n\n# 第二章\n\n第二章的内容。') });
  await page.getByLabel('作者', { exact: true }).fill('测试作者');
  await page.getByRole('button', { name: '导入', exact: true }).click();
  await expect(page.locator('.reading-content')).toContainText('这是从真实文件导入的正文😀。');
  const books = await (await request.get(`${fakeApiRoot}/api/reading/books`)).json();
  const book = books.books.find((b: { title: string }) => b.title === '真实书籍');
  expect(book.version).toMatch(/^[a-f0-9]{64}$/u);
  await page.screenshot({ path: testInfo.outputPath('reading-library-desktop.png') });
  await page.reload(); await openPanel(page, 'management');
  await page.getByRole('complementary', { name: '管理导航' }).getByRole('button', { name: '读书', exact: true }).click();
  await openReadingTab(page, '书架');
  await page.getByRole('navigation', { name: '书架' }).getByRole('button', { name: /真实书籍/u }).click();
  await expect(page.locator('.reading-content')).toContainText('第二章的内容。');
  const invalid = await request.post(`${fakeApiRoot}/api/reading/books`, { data: { commandId: 'invalid', format: 'pdf', title: 'pdf', author: '', text: 'data' } });
  expect(invalid.status()).toBe(400);
});

test('书签备注与跨段划线持久化，重新分页后可定位原文', async ({ page, request }, testInfo) => {
  const book = await (await request.post(`${fakeApiRoot}/api/reading/books`, { data: { commandId: 'annotation-book', title: '标注验证', author: '', format: 'md', text: '# 章节\n\n第一段😀正文。\n\n第二段的正文。\n\n# 后文\n\n另一章。' } })).json();
  await page.goto('/'); await openPanel(page, 'management');
  await page.getByRole('complementary', { name: '管理导航' }).getByRole('button', { name: '读书', exact: true }).click();
  await page.getByRole('navigation', { name: '书架' }).getByRole('button', { name: /标注验证/u }).click();
  await page.getByRole('button', { name: '当前页书签' }).click();
  await expect(page.getByRole('button', { name: '当前页书签' })).toHaveAttribute('aria-pressed', 'true');
  await openReadingTab(page, '书签');
  await page.getByRole('button', { name: '编辑备注' }).click();
  await page.getByLabel('书签备注').fill('重读这里'); await page.getByRole('button', { name: '保存备注' }).click();
  await expect(page.getByRole('button', { name: '保存备注' })).toBeDisabled();
  await page.evaluate(() => {
    const paragraphs = document.querySelectorAll('.reading-flow p');
    // 图文分段与高亮都可能增加包装层，选区端点直接定位真实文字节点。
    const a = document.createTreeWalker(paragraphs[0]!, NodeFilter.SHOW_TEXT).nextNode()!;
    const b = document.createTreeWalker(paragraphs[1]!, NodeFilter.SHOW_TEXT).nextNode()!;
    const range = document.createRange(); range.setStart(a, 0); range.setEnd(b, 3);
    const selection = window.getSelection()!; selection.removeAllRanges(); selection.addRange(range);
    document.dispatchEvent(new Event('selectionchange'));
  });
  await page.getByRole('toolbar', { name: '选区操作' }).getByRole('button', { name: '划线', exact: true }).click();
  await expect(page.locator('.reading-flow mark').first()).toBeVisible();
  await page.getByRole('button', { name: '阅读笔记', exact: true }).click();
  await page.getByRole('tab', { name: /^划线 /u }).click();
  await expect(page.locator('.reading-right-pane .reading-highlight-excerpt')).toHaveText('第一段😀正文。\n第二段');
  await page.screenshot({ path: testInfo.outputPath('reading-annotations-desktop.png') });
  await page.reload(); await openPanel(page, 'management');
  await page.getByRole('complementary', { name: '管理导航' }).getByRole('button', { name: '读书', exact: true }).click();
  await expect(page.locator('.reading-flow mark').first()).toBeVisible();
  const records = await (await request.get(`${fakeApiRoot}/api/reading/books/${book.id}/annotations`)).json();
  expect(records.records.find((r: { kind: string }) => r.kind === 'bookmark').remark).toBe('重读这里');
  if (await page.getByRole('button', { name: '阅读笔记', exact: true }).getAttribute('aria-expanded') !== 'true') await page.getByRole('button', { name: '阅读笔记', exact: true }).click();
  await page.getByRole('tab', { name: /^划线 /u }).click();
  await page.locator('.reading-right-pane').getByRole('button', { name: '定位原文', exact: true }).click();
  await expect(page.getByRole('button', { name: '返回阅读处' })).toBeVisible();
  await page.getByRole('button', { name: '移除划线' }).click();
  await page.getByRole('button', { name: '关闭返回提示' }).click();
  await expect(page.locator('.reading-flow mark')).toHaveCount(0);
});

test('原生分页无丢字或重叠，字号和宽度变化保留原文锚点', async ({ page, request }, testInfo) => {
  const text = '# 起点\n\n' + '长段落中的文字😀和组合字符e\u0301。'.repeat(300) + '\n\n下一段原文。\n\n# 终点\n\n最后一段。';
  const book = await (await request.post(`${fakeApiRoot}/api/reading/books`, { data: { commandId: 'pagination-book', title: '分页验证', author: '', format: 'md', text } })).json();
  await page.goto('/'); await openPanel(page, 'management');
  await page.getByRole('complementary', { name: '管理导航' }).getByRole('button', { name: '读书', exact: true }).click();
  await page.getByRole('navigation', { name: '书架' }).getByRole('button', { name: /分页验证/u }).click();
  await expect(page.getByRole('button', { name: '下一页', exact: true })).toBeEnabled();
  const readScene = () => page.evaluate(id => JSON.parse(localStorage.getItem(`multivac.reading.scene.${id}`)!), book.id);
  await page.getByLabel('页码', { exact: true }).fill('3'); await page.getByLabel('页码', { exact: true }).press('Enter');
  await expect(page.getByLabel('页码', { exact: true })).toHaveValue('3');
  const original = (await readScene()).position;
  await page.getByRole('button', { name: '字号', exact: true }).click();
  await page.getByRole('slider').fill('26');
  await expect.poll(async () => (await readScene()).fontSize).toBe(26);
  expect((await readScene()).position).toEqual(original);
  await page.getByRole('slider').press('Escape');
  await page.setViewportSize({ width: 1120, height: 760 });
  await expect(page.locator('.reading-flow')).toBeVisible();
  expect((await readScene()).position).toEqual(original);
  const ranges = await page.evaluate(async bookId => {
    const book = await (await fetch(`/api/reading/books/${bookId}`)).json();
    // 在真实 DOM 上调用同一原生布局读取器，验证稳定段落被完整覆盖。
    const modulePath = '/src/features/reading/reading-layout.ts';
    const { measureReadingPages } = await import(modulePath);
    const viewport = document.querySelector('.reading-page-viewport') as HTMLElement;
    return measureReadingPages(book, document.querySelector('.reading-flow'), viewport.clientWidth);
  }, book.id);
  const ps = book.chapters.flatMap((c: { id: string; paragraphs: { id: string; text: string }[] }) => c.paragraphs.map(p => ({ ...p, chapterId: c.id })));
  for (const p of ps) {
    const covered = ranges.filter((r: { start: { paragraphId: string }; end: { paragraphId: string } }) => {
      const a = ps.findIndex((item: { id: string }) => item.id === r.start.paragraphId), b = ps.findIndex((item: { id: string }) => item.id === r.end.paragraphId), i = ps.indexOf(p);
      return a <= i && b >= i;
    }).map((r: { start: { paragraphId: string; offset: number }; end: { paragraphId: string; offset: number } }) => p.text.slice(r.start.paragraphId === p.id ? r.start.offset : 0, r.end.paragraphId === p.id ? r.end.offset : p.text.length)).join('');
    expect(covered).toBe(p.text);
  }
  await page.screenshot({ path: testInfo.outputPath('reading-pagination-desktop.png') });
  await page.reload(); await openPanel(page, 'management');
  await page.getByRole('complementary', { name: '管理导航' }).getByRole('button', { name: '读书', exact: true }).click();
  await expect(page.locator('.reading-toolbar h2')).toHaveText('分页验证');
  expect((await readScene()).position).toEqual(original);
  await openReadingTab(page, '目录');
  await page.getByRole('navigation', { name: '目录' }).getByRole('button', { name: '终点', exact: true }).click();
  await expect(page.locator('.reading-heading-chapter')).toContainText('终点');
  await page.getByRole('button', { name: '返回阅读处', exact: true }).click();
  expect((await readScene()).position).toEqual(original);
});

test('书伴复用会话链路，翻页不推进已读范围或自动发送，草稿与来源刷新恢复', async ({ page, request }, testInfo) => {
  const book = await (await request.post(`${fakeApiRoot}/api/reading/books`, { data: { commandId: 'companion-book', title: '共读验证', author: '', format: 'md', text: '# 当前\n\n眼前的原文。\n\n# 未来\n\n尚未阅读的未来内容。' } })).json();
  await page.goto('/'); await openPanel(page, 'management');
  await page.getByRole('complementary', { name: '管理导航' }).getByRole('button', { name: '读书', exact: true }).click();
  await page.getByRole('navigation', { name: '书架' }).getByRole('button', { name: /共读验证/u }).click();
  await page.getByRole('button', { name: '书伴', exact: true }).click();
  await expect(page.getByLabel('向书伴提问')).toBeEnabled();
  const session = await (await request.post(`${fakeApiRoot}/api/reading/books/${book.id}/companion`)).json();
  await page.getByRole('button', { name: '下一页', exact: true }).click();
  let scope = await (await request.get(`${fakeApiRoot}/api/reading/books/${book.id}/scope`)).json();
  expect(scope.boundary).toBeNull();
  const before = await (await request.get(`${fakeApiRoot}/api/sessions/${session.sessionId}/session`)).json();
  expect(before.messages).toHaveLength(0);
  await page.getByRole('button', { name: '上一页', exact: true }).click();
  await expect(page.getByRole('button', { name: '本页已读' })).toHaveCount(0);
  await page.getByLabel('向书伴提问').fill('解释当前原文'); await page.getByRole('button', { name: '发送给书伴' }).click();
  await expect(page.locator('.reading-messages .reading-message')).toHaveCount(2);
  await page.getByLabel('向书伴提问').fill('尚未发送的草稿');
  await expect.poll(async () => (await (await request.get(`${fakeApiRoot}/api/sessions/${session.sessionId}/page-state`)).json()).draft).toBe('尚未发送的草稿');
  await page.screenshot({ path: testInfo.outputPath('reading-companion-desktop.png') });
  await page.reload(); await openPanel(page, 'management');
  await page.getByRole('complementary', { name: '管理导航' }).getByRole('button', { name: '读书', exact: true }).click();
  await expect(page.getByLabel('向书伴提问')).toHaveValue('尚未发送的草稿');
  await expect(page.locator('.reading-messages .reading-message')).toHaveCount(2);
  await expect.poll(async () => (await (await request.get(`${fakeApiRoot}/api/reading/books/${book.id}/scope`)).json()).boundary).toBeNull();
  await openPanel(page, 'workspace');
  await expect(page.locator('.workspace-page')).not.toContainText('书伴 · 共读验证');
});

test('笔记草稿刷新恢复，切换原文先处理草稿，保存与修改真实落盘', async ({ page, request }, testInfo) => {
  const book = await (await request.post(`${fakeApiRoot}/api/reading/books`, { data: { commandId: 'notes-book', title: '笔记验证', author: '', format: 'md', text: '# 首章\n\n值得记录的原文。\n\n# 次章\n\n另一处原文。' } })).json();
  await page.goto('/'); await openPanel(page, 'management');
  await page.getByRole('complementary', { name: '管理导航' }).getByRole('button', { name: '读书', exact: true }).click();
  await page.getByRole('navigation', { name: '书架' }).getByRole('button', { name: /笔记验证/u }).click();
  await page.getByRole('button', { name: '为当前页写笔记' }).click();
  await page.getByLabel('笔记内容').fill('未保存的阅读想法');
  await expect.poll(async () => (await (await request.get(`${fakeApiRoot}/api/reading/books/${book.id}/notes`)).json()).draft?.body).toBe('未保存的阅读想法');
  let notes = await (await request.get(`${fakeApiRoot}/api/reading/books/${book.id}/notes`)).json(); expect(notes.notes).toHaveLength(0);
  await page.getByRole('button', { name: '收起笔记，保留草稿' }).click();
  await page.reload(); await openPanel(page, 'management');
  await page.getByRole('complementary', { name: '管理导航' }).getByRole('button', { name: '读书', exact: true }).click();
  await page.getByRole('button', { name: '下一页', exact: true }).click();
  await page.getByRole('button', { name: '为当前页写笔记' }).click();
  await expect(page.getByLabel('笔记内容')).toHaveValue('未保存的阅读想法');
  await expect(page.getByRole('button', { name: '继续原草稿' })).toHaveCount(0);
  await page.getByRole('button', { name: '收起笔记，保留草稿' }).click();
  await page.getByRole('button', { name: '阅读笔记', exact: true }).click();
  await page.getByRole('button', { name: '新建阅读笔记', exact: true }).click();
  await expect(page.getByRole('button', { name: '继续原草稿' })).toBeVisible();
  await page.getByRole('button', { name: '保存并继续' }).click();
  await expect(page.getByLabel('笔记内容')).toHaveValue('');
  await saveReadingNote(page, '第二处想法');
  if (await page.getByRole('button', { name: '阅读笔记', exact: true }).getAttribute('aria-expanded') !== 'true') await page.getByRole('button', { name: '阅读笔记', exact: true }).click();
  await expect(page.getByRole('complementary', { name: '阅读笔记' })).toContainText('未保存的阅读想法');
  await page.getByRole('button', { name: '编辑笔记' }).first().click();
  await saveReadingNote(page, '修改后的想法');
  await expect(page.getByRole('complementary', { name: '阅读笔记' })).toContainText('修改后的想法');
  await page.screenshot({ path: testInfo.outputPath('reading-notes-desktop.png') });
  notes = await (await request.get(`${fakeApiRoot}/api/reading/books/${book.id}/notes`)).json();
  expect(notes.draft).toBeNull();
  expect(notes.notes).toHaveLength(2);
  expect(notes.notes).toEqual(expect.arrayContaining([
    expect.objectContaining({ body: '修改后的想法', revision: 2 }),
    expect.objectContaining({ body: '第二处想法', revision: 1 }),
  ]));
  for (const note of notes.notes) {
    expect(note.location.version).toBe(book.version);
    expect(note.reference).toBeUndefined();
  }
});

test('书伴回复没有操作行，直接输入可继续讨论并使用新的当前页', async ({ page, request }) => {
  const book = await (await request.post(`${fakeApiRoot}/api/reading/books`, { data: { commandId: 'discussion-book', title: '讨论验证', author: '', format: 'md', text: '# 本章\n\n讨论的固定原文。\n\n# 后章\n\n不同的下一页。' } })).json();
  await page.goto('/'); await openPanel(page, 'management');
  await page.getByRole('complementary', { name: '管理导航' }).getByRole('button', { name: '读书', exact: true }).click();
  await page.getByRole('navigation', { name: '书架' }).getByRole('button', { name: /讨论验证/u }).click();
  await page.getByRole('button', { name: '书伴', exact: true }).click();
  const companion = page.getByRole('complementary', { name: '书伴', exact: true });
  await companion.getByLabel('向书伴提问').fill('解释这句');
  await companion.getByRole('button', { name: '发送给书伴' }).click();
  await expect(companion.locator('.reading-message.assistant')).toHaveCount(1);
  await expect(companion.locator('.reading-message-actions')).toHaveCount(0);
  for (const name of ['继续追问', '单独讨论', '存为阅读笔记', '书伴回答操作']) await expect(companion.getByRole('button', { name, exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: '下一页', exact: true }).click();
  await companion.getByLabel('向书伴提问').fill('再解释现在这一页');
  const sent = page.waitForRequest(event => event.method() === 'POST' && new URL(event.url()).pathname.endsWith('/turns'));
  await companion.getByRole('button', { name: '发送给书伴' }).click();
  const context = (await sent).postDataJSON().contextRefs[0];
  expect(context.referenceKind).toBe('current-page');
  expect(context.pageReference.text).toBe('不同的下一页。');
  expect(context.adjacentPages.next).toBeNull();
  expect(context.adjacentPages.previous.start.chapterId).toBe(book.chapters.find((c: { title: string }) => c.title === '本章').id);
  await expect(companion.locator('.reading-message.assistant')).toHaveCount(2);
  const root = await (await request.post(`${fakeApiRoot}/api/reading/books/${book.id}/companion`)).json();
  const history = await (await request.get(`${fakeApiRoot}/api/sessions/${root.sessionId}/session`)).json();
  expect(history.messages).toHaveLength(4);
});

test('读书与笔记独立，原文可交接到 Multivac 引用草稿', async ({ page, request }, testInfo) => {
  const book = await (await request.post(`${fakeApiRoot}/api/reading/books`, { data: { commandId: 'collection-book', title: '收集交接验证', author: '', format: 'txt', text: '值得收集和交接的原文。' } })).json();
  await page.goto('/'); await openPanel(page, 'management');
  await page.getByRole('complementary', { name: '管理导航' }).getByRole('button', { name: '读书', exact: true }).click();
  await page.getByRole('navigation', { name: '书架' }).getByRole('button', { name: /收集交接验证/u }).click();
  await expect(page.locator('.reading-toolbar h2')).toHaveText('收集交接验证');
  await expect(page.locator('.reading-flow p span').first()).toBeVisible();
  const select = () => page.evaluate(() => {
    const span = document.querySelector('.reading-flow p span')!;
    const range = document.createRange(); range.selectNodeContents(span);
    const selection = window.getSelection()!; selection.removeAllRanges(); selection.addRange(range); document.dispatchEvent(new Event('selectionchange'));
  });
  const navigation = page.getByRole('complementary', { name: '管理导航' });
  await expect(navigation.getByRole('button', { name: '会话', exact: true })).toHaveCount(0);
  await expect(navigation.getByRole('button', { name: '笔记', exact: true })).toBeVisible();
  await page.keyboard.press('ControlOrMeta+K');
  const palette = page.getByRole('dialog');
  await expect(palette).toBeVisible();
  await expect(palette.getByRole('option', { name: /^会话/ })).toHaveCount(0);
  await expect(palette.getByRole('option', { name: /^笔记/ })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await select(); await page.getByRole('button', { name: '更多选区操作' }).click();
  await expect(page.getByRole('menuitem', { name: '收进笔记', exact: true })).toHaveCount(0);
  await page.getByRole('menuitem', { name: '交给 Multivac', exact: true }).click();
  const sidebar = page.locator('.multivac-sidebar');
  await expect(sidebar).toBeVisible(); await expect(sidebar.locator('.composer-quote')).toContainText('值得收集和交接的原文。');
  await sidebar.getByLabel('Multivac 草稿').fill('围绕这段原文安排下一步');
  await sidebar.getByLabel('发送消息').click();
  await expectTurnSettled(sidebar);
  const history = await (await request.get(`${fakeApiRoot}/api/assistant/session`)).json();
  const user = history.messages.filter((m: { role: string }) => m.role === 'user').at(-1);
  expect(user.quote.sourceKind).toBe('book'); expect(user.quote.sourceBook.bookId).toBe(book.id);
  expect(user.quote.text).toBe('值得收集和交接的原文。');
  await page.screenshot({ path: testInfo.outputPath('reading-handoff-desktop.png') });
});

test('桌面到手机再返回保留左右偏好、输入法草稿与位置，浮层和焦点不遮挡控件', async ({ page, request }, testInfo) => {
  const title = '跨视口阅读与长书名验证：' + '书籍原文'.repeat(12);
  const book = await (await request.post(`${fakeApiRoot}/api/reading/books`, { data: { commandId: 'responsive-book', title, author: '真实来源', format: 'md', text: '# 阅读章节\n\n' + '真实移动阅读原文与字形😀。'.repeat(80) + '\n\n# 另一章\n\n下一章原文。' } })).json();
  await page.goto('/'); await openPanel(page, 'management');
  await page.getByRole('complementary', { name: '管理导航' }).getByRole('button', { name: '读书', exact: true }).click();
  await page.getByRole('navigation', { name: '书架' }).getByRole('button', { name: new RegExp(title) }).click();
  await openReadingTab(page, '书架');
  await page.getByRole('button', { name: '书伴', exact: true }).click();
  await expect(page.getByLabel('向书伴提问')).toBeEnabled();
  await expect(page.locator('.reading-left-pane')).toBeVisible(); await expect(page.locator('.reading-right-pane')).toBeVisible();
  const companion = await (await request.post(`${fakeApiRoot}/api/reading/books/${book.id}/companion`)).json();
  const question = page.getByLabel('向书伴提问');
  await question.fill('输入法中的内容'); await question.dispatchEvent('compositionstart'); await question.press('Enter');
  const before = await (await request.get(`${fakeApiRoot}/api/sessions/${companion.sessionId}/session`)).json(); expect(before.messages).toHaveLength(0);
  await question.dispatchEvent('compositionend'); await question.fill('跨视口书伴草稿');
  await expect.poll(async () => (await (await request.get(`${fakeApiRoot}/api/sessions/${companion.sessionId}/page-state`)).json()).draft).toBe('跨视口书伴草稿');
  const scene = await page.evaluate(id => JSON.parse(localStorage.getItem(`multivac.reading.scene.${id}`)!), book.id);
  await page.setViewportSize({ width: 1080, height: 800 });
  await expect(page.locator('.reading-left-pane')).toBeHidden(); await expect(page.locator('.reading-right-pane')).toBeVisible();
  await openReadingTab(page, '目录');
  await expect(page.locator('.reading-left-pane')).toBeVisible(); await expect(page.locator('.reading-right-pane')).toBeHidden();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator('.reading-left-pane')).toBeVisible();
  await page.getByRole('button', { name: '返回正文', exact: true }).click();
  await expect(page.getByLabel('书籍正文')).toBeVisible();
  await page.getByRole('button', { name: '书伴', exact: true }).click(); await expect(question).toHaveValue('跨视口书伴草稿');
  await page.getByRole('button', { name: '返回正文', exact: true }).click();
  await expect(page.getByLabel('书籍正文')).toBeVisible();
  const position = await page.evaluate(id => JSON.parse(localStorage.getItem(`multivac.reading.scene.${id}`)!).position, book.id); expect(position).toEqual(scene.position);
  await page.evaluate(() => {
    const paragraph = document.querySelector('.reading-flow p')!;
    const text = document.createTreeWalker(paragraph, NodeFilter.SHOW_TEXT).nextNode()!;
    const range = document.createRange(); range.setStart(text, 0); range.setEnd(text, 10);
    const selection = window.getSelection()!; selection.removeAllRanges(); selection.addRange(range);
    document.dispatchEvent(new Event('selectionchange'));
  });
  const toolbar = page.getByRole('toolbar', { name: '选区操作' }); await expect(toolbar).toBeVisible();
  await page.getByRole('button', { name: '更多选区操作' }).click();
  const menu = page.getByRole('menu', { name: '选区更多操作' }); await expect(menu).toBeVisible();
  const box = await menu.boundingBox(); expect(box!.x).toBeGreaterThanOrEqual(0); expect(box!.x + box!.width).toBeLessThanOrEqual(390);
  const footer = await page.locator('.reading-pagination').boundingBox(); expect(box!.y + box!.height).toBeLessThanOrEqual(footer!.y);
  await menu.press('Escape'); await expect(menu).toHaveCount(0); await expect(page.getByRole('button', { name: '更多选区操作' })).toBeFocused();
  await toolbar.getByRole('button', { name: '写笔记', exact: true }).click();
  await page.getByLabel('笔记内容').fill('手机上尚未保存的阅读笔记');
  await expect.poll(async () => (await (await request.get(`${fakeApiRoot}/api/reading/books/${book.id}/notes`)).json()).draft?.body).toBe('手机上尚未保存的阅读笔记');
  const cardBox = await page.getByRole('dialog', { name: '阅读笔记草稿' }).boundingBox(); expect(cardBox!.x + cardBox!.width).toBeLessThanOrEqual(390);
  await page.screenshot({ path: testInfo.outputPath('reading-mobile-note.png') });
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(page.getByLabel('笔记内容')).toHaveValue('手机上尚未保存的阅读笔记');
  await page.getByLabel('笔记内容').press('Escape'); await expect(page.getByLabel('笔记内容')).toHaveCount(0);
  await expect(page.locator('.reading-left-pane')).toBeVisible(); await expect(page.locator('.reading-right-pane')).toBeVisible();
  await expect(question).toHaveValue('跨视口书伴草稿');
  await page.screenshot({ path: testInfo.outputPath('reading-desktop-restored.png') });
  const after = await (await request.get(`${fakeApiRoot}/api/sessions/${companion.sessionId}/session`)).json(); expect(after.messages).toHaveLength(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test('读书页缩至手机宽度可交接到全局 Multivac，返回后草稿仍保留', async ({ page, request }, testInfo) => {
  const book = await (await request.post(`${fakeApiRoot}/api/reading/books`, { data: { commandId: 'mobile-entry', title: '手机入口验证', author: '', format: 'txt', text: '手机上的真实原文。' } })).json();
  await page.setViewportSize({ width: 390, height: 844 }); await page.goto('/');
  await enterReader(page);
  await page.getByRole('navigation', { name: '书架' }).getByRole('button', { name: /手机入口验证/u }).click();
  await expect(page.getByLabel('书籍正文')).toBeVisible();
  await page.getByRole('button', { name: '为当前页写笔记' }).click(); await page.getByLabel('笔记内容').fill('保留手机草稿');
  await expect.poll(async () => (await (await request.get(`${fakeApiRoot}/api/reading/books/${book.id}/notes`)).json()).draft?.body).toBe('保留手机草稿');
  await page.getByRole('button', { name: '收起笔记，保留草稿' }).click();
  await page.evaluate(() => { const span = document.querySelector('.reading-flow p span')!; const r = document.createRange(); r.selectNodeContents(span); const s = window.getSelection()!; s.removeAllRanges(); s.addRange(r); document.dispatchEvent(new Event('selectionchange')); });
  await page.getByRole('button', { name: '更多选区操作' }).click(); await page.getByRole('menuitem', { name: '交给 Multivac' }).click();
  await expect(page.locator('.assistant-page .composer-quote')).toContainText('手机上的真实原文。');
  await page.screenshot({ path: testInfo.outputPath('reading-mobile-handoff.png') });
  await enterReader(page);
  await page.getByRole('button', { name: '阅读笔记', exact: true }).click();
  await page.getByRole('button', { name: '继续草稿', exact: true }).click(); await expect(page.getByLabel('笔记内容')).toHaveValue('保留手机草稿');
  await expect(page.locator('.desktop-only')).toHaveCount(0);
});

test('延迟命令回执不能回退其他窗口的新笔记草稿，本机输入保留待核对', async ({ page, request }) => {
  const book = await (await request.post(`${fakeApiRoot}/api/reading/books`, { data: { commandId: 'late-note-book', title: '迟到回执验证', author: '', format: 'txt', text: '稳定的笔记原文。' } })).json();
  await page.goto('/'); await openPanel(page, 'management');
  await page.getByRole('complementary', { name: '管理导航' }).getByRole('button', { name: '读书', exact: true }).click();
  await page.getByRole('navigation', { name: '书架' }).getByRole('button', { name: /迟到回执验证/u }).click();
  await page.getByRole('button', { name: '为当前页写笔记' }).click(); await expect(page.getByLabel('笔记内容')).toBeVisible();
  let captured = false; let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route(`**/api/reading/books/${book.id}/notes`, async route => {
    if (route.request().method() !== 'POST' || captured) { await route.continue(); return; }
    captured = true; const response = await route.fetch(); await held; await route.fulfill({ response });
  });
  await page.getByLabel('笔记内容').fill('本机正在编辑的内容');
  await expect.poll(async () => (await (await request.get(`${fakeApiRoot}/api/reading/books/${book.id}/notes`)).json()).draft?.body).toBe('本机正在编辑的内容');
  const state = await (await request.get(`${fakeApiRoot}/api/reading/books/${book.id}/notes`)).json();
  await request.post(`${fakeApiRoot}/api/reading/books/${book.id}/notes`, { data: { commandId: 'other-window-note', expectedRevision: state.revision, action: 'draft', draft: { ...state.draft, body: '其他窗口的新内容' } } });
  release();
  const card = page.getByRole('dialog', { name: '阅读笔记草稿' });
  await expect(card.getByRole('alert')).toContainText('原操作已完成'); await expect(page.getByLabel('笔记内容')).toHaveValue('本机正在编辑的内容');
  await page.reload(); await openPanel(page, 'management');
  await page.getByRole('complementary', { name: '管理导航' }).getByRole('button', { name: '读书', exact: true }).click();
  await page.getByRole('button', { name: '阅读笔记', exact: true }).click(); await page.getByRole('button', { name: '继续草稿' }).click();
  await expect(page.getByLabel('笔记内容')).toHaveValue('本机正在编辑的内容');
  expect((await (await request.get(`${fakeApiRoot}/api/reading/books/${book.id}/notes`)).json()).draft.body).toBe('其他窗口的新内容');
  await card.getByText('服务端草稿', { exact: true }).click(); await expect(card).toContainText('其他窗口的新内容');
  await card.getByRole('button', { name: '核对后保留当前草稿' }).click();
  await expect.poll(async () => (await (await request.get(`${fakeApiRoot}/api/reading/books/${book.id}/notes`)).json()).draft?.body).toBe('本机正在编辑的内容');
});

test('两章排在同一页时，章名跟随目录定位和返回阅读处', async ({ page, request }) => {
  const title = '同页章节';
  const text = '# 前章\n\n前章正文。\n\n# 后章\n\n后章正文。';
  const response = await request.post(`${fakeApiRoot}/api/reading/books`, {
    data: { commandId: 'same-page-chapters', title, author: '', format: 'md', text },
  });
  expect(response.ok()).toBe(true);
  await page.goto('/');
  // 模拟多栏布局忽略强制换栏的浏览器，避免是否跨章同页取决于本机排版。
  await page.addStyleTag({ content: '.reading-flow-chapter { break-before: auto !important; }' });
  await openPanel(page, 'management');
  await page.getByRole('complementary', { name: '管理导航' }).getByRole('button', { name: '读书', exact: true }).click();
  await page.getByRole('navigation', { name: '书架' }).getByRole('button', { name: /同页章节/u }).click();
  const number = page.getByLabel('页码', { exact: true });
  await expect(number).toHaveValue('1');
  await expect(page.getByRole('button', { name: '下一页', exact: true })).toBeDisabled();
  await openReadingTab(page, '目录');
  const heading = page.locator('.reading-heading-chapter');
  await expect(heading).toHaveText('前章');
  await page.getByRole('navigation', { name: '目录' }).getByRole('button', { name: '后章', exact: true }).click();
  await expect(heading).toHaveText('后章');
  await expect(number).toHaveValue('1');
  await page.getByRole('button', { name: '返回阅读处', exact: true }).click();
  await expect(heading).toHaveText('前章');
});
