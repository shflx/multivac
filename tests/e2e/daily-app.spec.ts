import { truncate, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { dailyDate, shiftDailyDate, type WorkspaceSession } from '@multivac/contracts';
import { currentWorkspaceGroup, ensureWorkspaceRail, fakeApiRoot, openPanel, resetE2eState } from './test-state.js';

async function paste(input: Locator, text: string) {
  await input.evaluate((element, text) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData('text/plain', text);
    element.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
  }, text);
}

const api = `${fakeApiRoot}/api`;
async function readSession(request: APIRequestContext, sessionId: string | null): Promise<WorkspaceSession | undefined> {
  const response = await request.get(`${api}/sessions?workspace=all&archived=include`);
  expect(response.ok()).toBeTruthy();
  const { sessions } = await response.json() as { sessions: WorkspaceSession[] };
  return sessions.find(session => session.sessionId === sessionId);
}

const draft = { title: '需要延续的事项', date: null, time: null, deadline: null, important: false, projectId: null, source: null } as const;
test.use({ timezoneId: 'UTC' });

async function openDailyApp(page: Page) {
  await page.goto('/');
  await openPanel(page, 'management');
  await page.getByRole('complementary', { name: '管理导航' }).getByRole('button', { name: '日常', exact: true }).click();
}

test('日常录入、行内事项分析、转换重试与跨日保留', async ({ page, request }, testInfo) => {
  await resetE2eState(request);
  const today = dailyDate(new Date(), 'UTC');
  const tomorrow = shiftDailyDate(today, 1);
  const yesterday = shiftDailyDate(today, -1);
  const project = async (name: string) => {
    const response = await request.post(`${api}/projects`, { data: { name } });
    expect(response.ok()).toBeTruthy();
    return (await response.json()).workspace.project.projectId as string;
  };
  const multivac = await project('multivac');
  const wechat = await project('wechat-bridge');
  const seed = await request.post(`${api}/daily`, { data: { kind: 'create', commandId: crypto.randomUUID(), items: [
    { ...draft, date: yesterday }, { ...draft, date: today, title: '项目例会', time: '15:00' },
    { ...draft, date: shiftDailyDate(today, 3), title: '体检', time: '09:00' },
  ] } });
  expect(seed.ok()).toBeTruthy();
  await page.goto('/');
  await openPanel(page, 'management');
  const openDaily = () => page.getByRole('complementary', { name: '管理导航' }).getByRole('button', { name: '日常', exact: true }).click();
  await openDaily();
  await expect(page.getByRole('checkbox', { name: '完成 需要延续的事项', exact: true })).toBeVisible();
  const input = page.getByRole('textbox', { name: '写下事项' });
  const help = page.getByRole('button', { name: '输入用法' });
  const guide = page.getByRole('region', { name: '输入语法' });
  const analyze = page.getByRole('button', { name: '事项分析', exact: true });
  const entryBox = page.locator('.daily-entry');
  await expect(guide).toBeHidden();
  await expect(analyze).toBeDisabled();
  const initialEntry = (await entryBox.boundingBox())!;
  const analysisButton = (await analyze.boundingBox())!;
  expect(analysisButton.x).toBeGreaterThanOrEqual(initialEntry.x);
  expect(analysisButton.x + analysisButton.width).toBeLessThanOrEqual(initialEntry.x + initialEntry.width);
  await input.press('Tab');
  await expect(help).toBeFocused();
  await help.press('Space');
  await expect(guide.getByText('交水费 !', { exact: true })).toBeVisible();
  await expect(guide.getByRole('listitem').filter({ hasText: '只记下来' }).locator('kbd')).toHaveText('↵');
  await expect(guide.getByRole('listitem').filter({ hasText: '记下来，并创建任务' }).locator('kbd')).toHaveText('⌘+↵');
  await expect(guide.getByRole('listitem').filter({ hasText: '智能分析并整理' }).locator('kbd')).toHaveText('Ctrl+↵');
  await page.screenshot({ path: testInfo.outputPath('daily-entry-guide.png') });
  await help.press('Escape');
  await expect(guide).toBeHidden();
  const tabs = page.getByRole('navigation', { name: '日常视图' });
  const dateHeading = page.getByRole('heading', { name: /^\d+ 月 \d+ 日 · 周/ });
  await expect(dateHeading.locator('time')).toHaveAttribute('datetime', today);
  await expect(tabs.getByRole('button', { name: /^今天/ })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('heading', { name: '今天', exact: true })).toHaveCount(0);
  await input.fill('明天 10:30 和产品对齐 PRD ! #');
  const projectSuggestions = page.getByRole('listbox', { name: '关联项目候选' });
  await expect(projectSuggestions.getByRole('option', { name: 'multivac', exact: true })).toBeVisible();
  await expect(projectSuggestions.getByRole('option', { name: 'wechat-bridge', exact: true })).toBeVisible();
  const menu = page.locator('.daily-project-suggestions');
  const hash = page.locator('.daily-entry-shadow').getByText('#', { exact: true });
  await expect.poll(async () => Math.abs((await menu.boundingBox())!.x - (await hash.boundingBox())!.x)).toBeLessThan(1);
  await page.screenshot({ path: testInfo.outputPath('daily-project-suggestions.png') });
  await input.press('Escape');
  await expect(projectSuggestions).toBeHidden();
  const originalDraft = '明天 10:30 和产品对齐 PRD ! #';
  await expect(input).toHaveValue(originalDraft);
  await input.fill(`${'检查项目进度'.repeat(16)} #`);
  await expect(projectSuggestions).toBeVisible();
  await expect.poll(() => input.evaluate(element => element.scrollLeft)).toBeGreaterThan(0);
  await expect.poll(async () => {
    const menuBox = (await menu.boundingBox())!;
    const formBox = (await entryBox.boundingBox())!;
    return Math.abs((menuBox.x + menuBox.width) - (formBox.x + formBox.width));
  }).toBeLessThanOrEqual(1);
  await page.screenshot({ path: testInfo.outputPath('daily-project-suggestions-long.png') });
  await input.fill(originalDraft);
  await input.pressSequentially('ulti');
  await expect(projectSuggestions.getByRole('option')).toHaveCount(1);
  await expect(projectSuggestions.getByRole('option', { name: 'multivac', exact: true })).toHaveAttribute('aria-selected', 'true');
  await input.press('Enter');
  await expect(input).toHaveValue('明天 10:30 和产品对齐 PRD ! #multivac ');
  await expect(projectSuggestions).toBeHidden();
  await expect(input).toHaveCSS('outline-style', 'none');
  await expect(page.locator('.daily-entry')).not.toHaveCSS('box-shadow', 'none');
  await expect(page.locator('.daily-entry mark')).toHaveCount(4);
  const expandedEntry = (await entryBox.boundingBox())!;
  const fixedButton = (await analyze.boundingBox())!;
  expect(expandedEntry.height).toBeGreaterThan(initialEntry.height);
  expect(fixedButton.y + fixedButton.height).toBeLessThanOrEqual(expandedEntry.y + expandedEntry.height);
  expect(fixedButton.height).toBe(analysisButton.height);
  await page.screenshot({ path: testInfo.outputPath('daily-entry-focus.png') });
  await input.press('Enter');
  await expect(input).toHaveValue('');
  await paste(input, '接电费账单\n准备说明\n交水费');
  await expect(page.getByRole('button', { name: '交水费', exact: true })).toBeVisible();
  const water = page.getByRole('checkbox', { name: '完成 交水费', exact: true });
  await water.click();
  await expect(water).toHaveCount(0);
  const completed = page.getByRole('complementary', { name: '已完成' });
  await completed.getByRole('checkbox', { name: '取消完成 交水费', exact: true }).click();
  await expect(water).toBeVisible();
  const editDetails = page.getByRole('button', { name: '编辑详情 交水费', exact: true });
  const deleteItem = page.getByRole('button', { name: '删除事项 交水费', exact: true });
  await expect(editDetails).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('daily-row-actions.png') });
  await deleteItem.click();
  const deleteConfirm = page.getByRole('group', { name: '确认删除 交水费' });
  await expect(deleteConfirm.getByRole('button', { name: '取消' })).toBeFocused();
  await deleteConfirm.getByRole('button', { name: '取消' }).click();
  await expect(deleteConfirm).toBeHidden();
  await expect(water).toBeVisible();
  await expect(deleteItem).toBeFocused();
  await editDetails.press('Enter');
  await expect(editDetails).toHaveAttribute('aria-expanded', 'true');
  const projectField = page.getByRole('button', { name: '项目：未归属', exact: true });
  await expect(projectField).toHaveCSS('height', '34px');
  await projectField.press('ArrowDown');
  const projectOptions = page.getByRole('listbox', { name: '项目' });
  await expect(projectOptions.getByRole('option', { name: '未归属', exact: true })).toBeFocused();
  await page.screenshot({ path: testInfo.outputPath('daily-project-menu.png'), animations: 'disabled' });
  await projectOptions.getByRole('option', { name: 'multivac', exact: true }).click();
  await expect(page.getByRole('button', { name: '项目：multivac', exact: true })).toBeFocused();
  await page.screenshot({ path: testInfo.outputPath('daily-detail-fields.png'), animations: 'disabled' });
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await expect(page.getByRole('button', { name: 'multivac', exact: true })).toBeVisible();
  await page.locator('.daily-row').filter({ hasText: '交水费' }).getByRole('button', { name: '标为重点', exact: true }).click();
  await expect(page.getByRole('button', { name: '取消重点' })).toBeVisible();
  await input.fill('输入框支持粘贴截图');
  await input.press('Enter');
  await page.getByRole('button', { name: '转任务 输入框支持粘贴截图', exact: true }).click();
  const convert = page.getByRole('dialog', { name: '转成任务' });
  await expect(convert.getByLabel('标题')).toHaveValue('输入框支持粘贴截图');
  await expect(convert.getByRole('button', { name: '创建任务' })).toBeDisabled();
  await convert.getByRole('button', { name: '取消' }).click();

  await tabs.getByRole('button', { name: /^之后/ }).click();
  await expect(tabs.getByRole('button', { name: /^之后/ })).toHaveAttribute('aria-pressed', 'true');
  await expect(dateHeading).toBeVisible();
  const tomorrowGroup = page.getByRole('region', { name: /^明天/ });
  await expect(tomorrowGroup.getByRole('button', { name: '和产品对齐 PRD', exact: true })).toBeVisible();
  await page.locator('.daily-row').filter({ hasText: '体检' }).dragTo(tomorrowGroup.getByRole('heading'));
  await expect(tomorrowGroup.getByRole('button', { name: '体检', exact: true })).toBeVisible();
  await page.reload();
  await openPanel(page, 'management');
  await openDaily();
  await expect(input).toBeVisible();
  await tabs.getByRole('button', { name: /^之后/ }).click();
  await expect(tomorrowGroup.getByRole('button', { name: '体检', exact: true })).toBeVisible();
  await tabs.getByRole('button', { name: /^今天/ }).click();

  const quotes = ['笔记切到分块，复制一块贴到飞书，空行全没了', 'wechat 那边群里的图片好像也没转过来', '明天下午两点那个评审会', 'PRD 记得先发我'];
  const chat = `老王 11:02\n${quotes[0]}\n另外 ${quotes[1]}，你有空看看\n对了 ${quotes[2]}别忘了，${quotes[3]}`;
  const source = (index: number) => ({ label: '手动粘贴', quote: quotes[index] });
  const previewInputs: string[] = [];
  const draftText = '这句是尚未保存的草稿';
  const revisedDraft = `${draftText}，已补充`;
  let releaseFirstPreview = () => {};
  const firstPreview = new Promise<void>(resolve => { releaseFirstPreview = resolve; });
  await page.route('**/api/daily/preview', async route => {
    const { text } = route.request().postDataJSON();
    previewInputs.push(text);
    if (text === draftText) await firstPreview;
    await route.fulfill({ json: { items: [
      { ...draft, title: '分块复制时丢失空行', projectId: multivac, source: source(0) },
      { ...draft, title: '群图片未转发', projectId: wechat, source: source(1) },
      { ...draft, title: '评审会', date: tomorrow, time: '14:00', source: source(2) },
      { ...draft, title: '把 PRD 发给老王', date: tomorrow, deadline: { date: tomorrow, time: '14:00' }, important: true, source: source(3) },
    ].map(draft => ({ draft, review: [] })), skipped: 0 } });
  });
  const preview = page.getByRole('region', { name: '事项分析' });
  const analysisHeading = preview.getByRole('heading', { name: '事项分析' });
  await input.fill(draftText);
  await analyze.click();
  try {
    await expect(analysisHeading).toBeFocused();
    await expect(preview.getByRole('status')).toHaveText('正在分析…');
    await expect.poll(() => previewInputs).toEqual([draftText]);
    const cancelled = page.waitForEvent('requestfailed', request => request.url().endsWith('/api/daily/preview'));
    await input.fill(revisedDraft);
    await expect(preview).toBeHidden();
    await expect(input).toBeFocused();
    await expect(input).toHaveValue(revisedDraft);
    await expect(analyze).toBeEnabled();
    await cancelled;
    expect(previewInputs).toEqual([draftText]);
  } finally { releaseFirstPreview(); }
  await analyze.click();
  await expect(preview.getByRole('status')).toHaveText('识别出 4 条');
  expect(previewInputs).toEqual([draftText, revisedDraft]);
  await page.keyboard.press('Escape');
  await expect(preview).toBeHidden();
  await expect(input).toBeFocused();
  await expect(input).toHaveValue(revisedDraft);
  await input.clear();
  await paste(input, chat);
  await expect(preview.getByRole('status')).toHaveText('识别出 4 条');
  await input.fill(`${chat}\n补充：沿用原计划`);
  await expect(preview).toBeHidden();
  expect(previewInputs).toEqual([draftText, revisedDraft, chat]);
  await analyze.click();
  await expect(preview.getByRole('status')).toHaveText('识别出 4 条');
  expect(previewInputs.at(-1)).toBe(`${chat}\n补充：沿用原计划`);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(tabs).toBeVisible();
  await expect(input).toHaveValue(`${chat}\n补充：沿用原计划`);
  await expect(preview.getByText('查看原文', { exact: true })).toHaveCount(0);
  await expect(preview.getByRole('button', { name: '按行添加' })).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath('daily-analysis-inline.png') });
  const laterTitles = async () => (await (await request.get(`${api}/daily?view=later&zone=UTC`)).json()).items.map((item: { title: string }) => item.title);
  expect(await laterTitles()).not.toContain('分块复制时丢失空行');
  await expect(preview.getByText(/手动粘贴|来源/)).toHaveCount(0);
  await preview.getByRole('button', { name: '编辑 评审会', exact: true }).click();
  const editor = preview.getByRole('group', { name: '编辑事项' });
  await editor.getByRole('textbox', { name: '标题' }).fill('需求评审会');
  await editor.getByRole('button', { name: '项目：未归属' }).click();
  await page.getByRole('listbox', { name: '项目' }).getByRole('option', { name: 'multivac', exact: true }).click();
  await expect(editor.getByRole('button', { name: '项目：multivac' })).toBeFocused();
  await expect(editor.getByLabel('截止时间', { exact: true })).toBeInViewport();
  await page.screenshot({ path: testInfo.outputPath('daily-analysis-edit.png') });
  await preview.getByRole('button', { name: '收起编辑 需求评审会', exact: true }).click();
  await expect(editor).toBeHidden();
  await expect(preview.getByText('multivac', { exact: true })).toBeVisible();
  await expect(preview.getByText('multivac · 建议', { exact: true })).toBeVisible();
  await preview.getByRole('checkbox', { name: '添加 群图片未转发' }).uncheck();
  await preview.getByRole('button', { name: '添加 3 条' }).click();
  await expect(preview.getByRole('status')).toHaveText('识别出 1 条');
  expect(await laterTitles()).toContain('分块复制时丢失空行');
  expect(await laterTitles()).not.toContain('群图片未转发');
  await preview.getByRole('checkbox', { name: '添加 群图片未转发' }).check();
  await preview.getByRole('button', { name: '添加 1 条' }).click();
  await expect(preview).toBeHidden();
  await expect(input).toHaveValue('');
  await tabs.getByRole('button', { name: /^之后/ }).click();
  const someday = page.getByRole('region', { name: '有空再说' });
  await expect(someday.getByRole('group', { name: 'wechat-bridge' }).getByRole('button', { name: '群图片未转发', exact: true })).toBeVisible();
  await expect(someday.getByRole('group', { name: 'multivac' }).getByRole('button', { name: '分块复制时丢失空行', exact: true })).toBeVisible();
  await expect(tomorrowGroup.getByRole('button', { name: '需求评审会', exact: true })).toBeVisible();
  await expect(tomorrowGroup.getByRole('button', { name: '14:00 前', exact: true })).toBeVisible();

  await page.screenshot({ path: testInfo.outputPath('daily-later.png') });

  const commandIds: string[] = [];
  await page.route('**/api/daily/convert', async route => {
    commandIds.push(route.request().postDataJSON().commandId);
    if (commandIds.length === 1) {
      expect((await route.fetch()).ok()).toBeTruthy();
      await route.abort('failed');
    } else await route.continue();
  });
  await page.getByRole('button', { name: '转任务 分块复制时丢失空行', exact: true }).click();
  await expect(convert.getByRole('button', { name: '项目：multivac', exact: true })).toBeVisible();
  await expect(convert.getByText(`原话：${quotes[0]}`, { exact: false })).toBeVisible();
  await expect(convert.getByText('来源：', { exact: false })).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath('daily-convert.png') });
  const create = convert.getByRole('button', { name: '创建任务' });
  await create.click();
  await expect(convert.getByRole('alert')).toBeVisible();
  await create.click();
  await expect(convert).toBeHidden();
  expect(commandIds).toHaveLength(2);
  expect(commandIds[0]).toBe(commandIds[1]);
  const tasks = (await (await request.get(`${api}/tasks?projectId=${multivac}`)).json()).tasks;
  expect(tasks).toHaveLength(1);
  expect(tasks[0]).toMatchObject({ status: 'idle', currentRunId: null });
  expect(tasks[0].goal).toBe(`分块复制时丢失空行\n\n原话：${quotes[0]}`);
  // 转任务只是多了一项关联：事项留在进行中，状态按钮直达任务。
  await tabs.getByRole('button', { name: /^今天/ }).click();
  const converted = page.locator('.daily-ongoing-item').filter({ hasText: '分块复制时丢失空行' });
  await page.screenshot({ path: testInfo.outputPath('daily-converted.png') });
  await converted.getByRole('button', { name: '未启动', exact: true }).click();
  await expect(page.getByRole('main', { name: '任务' })).toBeVisible();
  await openDaily();
  await tabs.getByRole('button', { name: /^今天/ }).click();
  await expect(page.getByRole('checkbox', { name: '完成 需要延续的事项', exact: true })).toBeVisible();

  await page.unroute('**/api/daily/preview');
  const unprocessed = '测试员 12:00\n模型故障保留的文字';
  await paste(input, unprocessed);
  await expect(preview.getByRole('alert')).toContainText('全局默认模型不可用');
  await expect(preview.getByRole('button', { name: '重试分析' })).toBeEnabled();
  await preview.getByRole('button', { name: '取消' }).click();
  await expect(preview).toBeHidden();
  await expect(input).toHaveValue(unprocessed);

  // 服务器使用真实的今天。让页面时钟从昨天越过午夜，验证它主动重查并刷新超时状态。
  await page.clock.setFixedTime(new Date(`${yesterday}T23:59:59Z`));
  await expect(dateHeading.locator('time')).toHaveAttribute('datetime', yesterday);
  const refreshed = page.waitForResponse(response => response.url().includes('/api/daily/page?view=today') && response.ok());
  await page.clock.setFixedTime(new Date(`${today}T00:00:02Z`));
  await refreshed;
  await expect(dateHeading.locator('time')).toHaveAttribute('datetime', today);
  await expect(page.getByRole('checkbox', { name: '完成 需要延续的事项', exact: true })).toBeVisible();
});

test('日常首屏加载失败后可重试，窄窗保留输入和已完成标签', async ({ page, request }, testInfo) => {
  await resetE2eState(request);
  await page.setViewportSize({ width: 840, height: 760 });
  let failFirstRead = () => {};
  const pendingRead = new Promise<void>(resolve => { failFirstRead = resolve; });
  await page.route(/\/api\/daily\/page\?view=today&/, async route => {
    await pendingRead;
    await route.fulfill({ status: 503, json: { error: { message: '暂时无法读取事项。' } } });
  }, { times: 1 });
  await page.goto('/');
  await openPanel(page, 'management');
  await page.getByRole('complementary', { name: '管理导航' }).getByRole('button', { name: '日常', exact: true }).click();
  const app = page.getByRole('main', { name: '日常' });
  await expect(app.getByRole('status')).toHaveText('正在读取事项…');
  failFirstRead();
  await expect(app.getByRole('alert')).toContainText('暂时无法读取事项。');
  await app.getByRole('button', { name: '重试', exact: true }).click();
  await expect(app.getByText('今天还没有事项', { exact: true })).toBeVisible();
  const input = app.getByRole('textbox', { name: '写下事项' });
  await expect(app.getByRole('complementary', { name: '已完成' })).toHaveCount(0);
  await expect(app.getByRole('navigation', { name: '日常视图' }).getByRole('button', { name: '已完成', exact: true })).toBeVisible();
  expect(await app.evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1);
  const analyze = app.getByRole('button', { name: '事项分析', exact: true });
  await expect(analyze.getByText('事项', { exact: true })).toBeHidden();
  await app.getByRole('button', { name: '输入用法' }).click();
  const guide = page.getByRole('region', { name: '输入语法' });
  await expect(guide).toBeInViewport({ ratio: 1 });
  await page.screenshot({ path: testInfo.outputPath('daily-narrow-guide.png') });
  await input.click();
  await expect(guide).toBeHidden();
  await page.screenshot({ path: testInfo.outputPath('daily-narrow-empty.png') });
  await input.fill(`${'检查项目进度'.repeat(16)} #`);
  const projectMenu = app.getByText('暂无可关联的项目', { exact: true });
  await expect(projectMenu).toBeInViewport({ ratio: 1 });
  expect(await app.evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1);
});

test('事项分析可先添加正常事项，再核对原话与日期', async ({ page, request }) => {
  await resetE2eState(request);
  const chat = '小林 11:02\n发送会议纪要\n明天整理旧文档\n明天确认参会名单，后天 14:00 前发出';
  const selectedDate = shiftDailyDate(dailyDate(new Date(), 'UTC'), 2);
  const selectedDeadline = { date: shiftDailyDate(selectedDate, 1), time: '14:00' };
  const create: unknown[] = [];
  await page.route('**/api/daily/preview', route => route.fulfill({ json: { items: [
    { draft: { ...draft, title: '发送会议纪要', source: { label: '手动粘贴', quote: '发送会议纪要' } }, review: [] },
    { draft: { ...draft, title: '整理旧文档' }, review: ['quote', 'date'] },
    { draft: { ...draft, title: '确认参会名单' }, review: ['quote', 'date', 'deadline'], deadlineTime: '14:00' },
  ], skipped: 0 } }));
  page.on('request', request => {
    if (request.method() === 'POST' && request.url().endsWith('/api/daily')) create.push(request.postDataJSON().items);
  });
  await page.goto('/');
  await openPanel(page, 'management');
  await page.getByRole('complementary', { name: '管理导航' }).getByRole('button', { name: '日常', exact: true }).click();
  await paste(page.getByRole('textbox', { name: '写下事项' }), chat);
  const preview = page.getByRole('region', { name: '事项分析' });
  await expect(preview.getByText('原话需核对', { exact: true })).toHaveCount(2);
  await expect(preview.getByText('日期需核对', { exact: true })).toHaveCount(2);
  await expect(preview.getByText('截止日期需核对', { exact: true })).toBeVisible();
  await expect(preview.getByRole('checkbox', { name: '添加 发送会议纪要' })).toBeChecked();
  const reviewQuote = preview.getByRole('checkbox', { name: '添加 整理旧文档' });
  await expect(reviewQuote).not.toBeChecked();
  await expect(reviewQuote).toBeDisabled();
  await preview.getByRole('button', { name: '添加 1 条' }).click();
  await expect(preview.getByRole('status')).toHaveText('识别出 2 条');
  await preview.getByRole('button', { name: '编辑 整理旧文档', exact: true }).click();
  await expect(preview.getByLabel('输入原文')).toHaveValue(chat);
  await preview.getByLabel('引用原话').fill('改写的原话');
  await expect(preview.getByRole('button', { name: '确认引用' })).toBeDisabled();
  await preview.getByLabel('引用原话').fill('整理旧文档');
  await preview.getByRole('button', { name: '确认引用' }).click();
  await expect(reviewQuote).toBeDisabled();
  await preview.getByRole('button', { name: '日期留空', exact: true }).click();
  await reviewQuote.check();
  await preview.getByRole('button', { name: '收起编辑 整理旧文档', exact: true }).click();
  await preview.getByRole('button', { name: '编辑 确认参会名单', exact: true }).click();
  await preview.getByRole('button', { name: '无引用添加' }).click();
  const editor = preview.getByRole('group', { name: '编辑事项' });
  const reviewDate = preview.getByRole('checkbox', { name: '添加 确认参会名单' });
  await expect(editor.getByLabel('日期', { exact: true })).toHaveValue('');
  await expect(editor.getByLabel('截止日期', { exact: true })).toHaveValue('');
  await expect(editor.getByLabel('截止时间', { exact: true })).toHaveValue('14:00');
  await editor.getByLabel('日期', { exact: true }).fill(selectedDate);
  await expect(reviewDate).toBeDisabled();
  await editor.getByLabel('截止日期', { exact: true }).fill(selectedDeadline.date);
  await reviewDate.check();
  await preview.getByRole('button', { name: '添加 2 条' }).click();
  await expect(preview).toBeHidden();
  expect(create).toEqual([
    [{ ...draft, title: '发送会议纪要', source: { label: '手动粘贴', quote: '发送会议纪要' } }],
    [{ ...draft, title: '整理旧文档', source: { label: '手动粘贴', quote: '整理旧文档' } }, { ...draft, title: '确认参会名单', date: selectedDate, deadline: selectedDeadline }],
  ]);
  const saved = await request.get(`${api}/daily?view=later&zone=UTC`);
  expect(saved.ok()).toBeTruthy();
  const { items } = await saved.json();
  expect(items.find((item: { title: string }) => item.title === '确认参会名单'))
    .toMatchObject({ date: selectedDate, deadline: selectedDeadline, source: null });
});

test('日常可粘贴或选择图片并分析，取消保留草稿，确认后清空', async ({ page, request }, testInfo) => {
  await resetE2eState(request);
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==';
  const analysisInputs: { text: string; images: string[] }[] = [];
  await page.route('**/api/daily/preview', async route => {
    analysisInputs.push(route.request().postDataJSON());
    await route.fulfill({ json: { items: [{ draft: { ...draft, title: '核对截图', date: dailyDate(new Date(), 'UTC') }, review: [] }], skipped: 0 } });
  });
  await page.goto('/');
  await openPanel(page, 'management');
  await page.getByRole('complementary', { name: '管理导航' }).getByRole('button', { name: '日常', exact: true }).click();
  const input = page.getByRole('textbox', { name: '写下事项' });
  await input.evaluate((element, base64) => {
    const clipboardData = new DataTransfer();
    const bytes = Uint8Array.from(atob(base64), char => char.charCodeAt(0));
    clipboardData.items.add(new File([bytes], '剪贴板截图.png', { type: 'image/png' }));
    element.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
  }, png);
  const images = page.getByRole('group', { name: '已添加的图片' });
  const pasted = images.getByRole('img', { name: '剪贴板截图.png' });
  await expect(pasted).toBeVisible();
  await expect.poll(() => pasted.evaluate(image => (image as HTMLImageElement).naturalWidth)).toBe(1);
  expect(analysisInputs).toHaveLength(0);
  const analyze = page.getByRole('button', { name: '事项分析' });
  await input.press('Enter');
  await expect(page.getByText('请填写事项标题，或按 Ctrl+回车分析图片。', { exact: true })).toBeVisible();
  expect(analysisInputs).toHaveLength(0);
  await input.press('Control+Enter');
  const preview = page.getByRole('region', { name: '事项分析' });
  await expect(preview.getByText('核对截图', { exact: true })).toBeVisible();
  expect(analysisInputs[0]).toMatchObject({ text: '', images: [png] });
  await preview.getByRole('button', { name: '取消', exact: true }).click();
  await expect(pasted).toBeVisible();
  await images.getByRole('button', { name: '移除 剪贴板截图.png' }).click();
  await expect(analyze).toBeDisabled();
  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: '添加图片' }).click();
  await (await chooser).setFiles({ name: '会议截图.png', mimeType: 'image/png', buffer: Buffer.from(png, 'base64') });
  await expect(images.getByRole('img', { name: '会议截图.png' })).toBeVisible();
  await input.fill('整理会议截图中的待办');
  await page.screenshot({ path: testInfo.outputPath('daily-image-draft.png') });
  await input.press('Control+Enter');
  await expect(preview.getByText('核对截图', { exact: true })).toBeVisible();
  expect(analysisInputs[1]).toMatchObject({ text: '整理会议截图中的待办', images: [png] });
  await preview.getByRole('button', { name: '添加 1 条' }).click();
  await expect(page.getByRole('button', { name: '核对截图', exact: true })).toBeVisible();
  await expect(images).toBeHidden();
  await expect(input).toHaveValue('');
});

test('从日常事项打开对应工作区的会话并保留已编辑草稿', async ({ page, request }, testInfo) => {
  await resetE2eState(request);
  const project = await request.post(`${api}/projects`, { data: { name: '产品项目' } });
  expect(project.ok()).toBeTruthy();
  const { projectId } = (await project.json()).workspace.project;
  const date = dailyDate(new Date(), 'UTC');
  const projectTitle = '梳理产品反馈';
  const developmentTitle = '改进搜索';
  const original = '客户说很难找到历史记录。';
  const seeded = await request.post(`${api}/daily`, { data: { kind: 'create', commandId: crypto.randomUUID(), items: [
    { ...draft, date, title: projectTitle, projectId, source: { label: '粘贴', quote: original } },
    { ...draft, date, title: developmentTitle },
  ] } });
  expect(seeded.ok()).toBeTruthy();

  const openDaily = async () => {
    await openPanel(page, 'management');
    await page.getByRole('complementary', { name: '管理导航' }).getByRole('button', { name: '日常', exact: true }).click();
  };
  await page.goto('/');
  await openDaily();
  const create = page.getByRole('button', { name: `新建会话 ${projectTitle}`, exact: true });
  await create.hover();
  await expect(create).toHaveCSS('opacity', '1');
  await page.screenshot({ path: testInfo.outputPath('daily-session-entry.png') });
  await create.press('Enter');
  const panel = page.getByRole('region', { name: projectTitle, exact: true });
  const composer = panel.getByRole('textbox', { name: 'Multivac 草稿' });
  const prefill = `${projectTitle}\n原话：${original}`;
  await expect(composer).toHaveValue(prefill);
  await expect(composer).toBeFocused();
  await expect.poll(() => composer.evaluate(element => (element as HTMLTextAreaElement).selectionStart)).toBe(prefill.length);
  await expect(panel.getByText('会话还没有消息', { exact: true })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('daily-session-draft.png') });
  await ensureWorkspaceRail(page);
  await expect(currentWorkspaceGroup(page)).toContainText('产品项目');
  const sessionId = await panel.getAttribute('data-session-id');
  const saved = page.waitForResponse(response => response.url().endsWith(`/api/sessions/${sessionId}/page-state`) && response.request().method() !== 'GET' && response.ok());
  await composer.fill('先汇总用户反馈，再看搜索行为。');
  await saved;
  await page.reload();
  await openDaily();
  await page.getByRole('button', { name: `打开会话 ${projectTitle}`, exact: true }).click();
  await expect(composer).toHaveValue('先汇总用户反馈，再看搜索行为。');
  await expect(panel).toHaveAttribute('data-session-id', sessionId!);

  const openQuickJump = async (title: string) => {
    await page.keyboard.press('ControlOrMeta+K');
    const palette = page.getByRole('dialog', { name: '快速跳转' });
    await palette.getByRole('combobox').fill(title);
    // 搜索词也会带出「新建会话」选项，它不代表已有会话。
    return palette.getByRole('option').filter({ hasText: title, hasNotText: '新建会话' });
  };
  await openDaily();
  await expect(await openQuickJump(projectTitle)).toBeVisible();
  await page.keyboard.press('Escape');
  await page.getByRole('checkbox', { name: `完成 ${projectTitle}`, exact: true }).click();
  await expect.poll(async () => (await readSession(request, sessionId))?.archivedAt).toEqual(expect.any(String));
  await expect(await openQuickJump(projectTitle)).toHaveCount(0);
  await page.keyboard.press('Escape');
  const completed = page.getByRole('complementary', { name: '已完成' });
  await completed.getByRole('checkbox', { name: `取消完成 ${projectTitle}`, exact: true }).click();
  await expect.poll(async () => (await readSession(request, sessionId))?.archivedAt).toBeNull();
  await expect(await openQuickJump(projectTitle)).toBeVisible();
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: `打开会话 ${projectTitle}`, exact: true }).click();
  await expect(composer).toHaveValue('先汇总用户反馈，再看搜索行为。');
  await expect(panel).toHaveAttribute('data-session-id', sessionId!);

  await openDaily();
  await page.getByRole('button', { name: `新建会话 ${developmentTitle}`, exact: true }).click();
  const development = page.getByRole('region', { name: developmentTitle, exact: true });
  await expect(development.getByRole('textbox', { name: 'Multivac 草稿' })).toHaveValue(developmentTitle);
  await ensureWorkspaceRail(page);
  await expect(currentWorkspaceGroup(page)).toContainText('默认工作区');
  const developmentSessionId = await development.getAttribute('data-session-id');
  await openDaily();
  await page.getByRole('button', { name: `转任务 ${developmentTitle}`, exact: true }).click();
  const convert = page.getByRole('dialog', { name: '转成任务' });
  await convert.getByRole('button', { name: '项目：选择项目', exact: true }).click();
  await convert.getByRole('option', { name: '产品项目', exact: true }).click();
  await convert.getByRole('button', { name: '创建任务', exact: true }).click();
  await expect(convert).toBeHidden();
  // 转任务不代表做完：讨论会话继续保留，和任务一起列在这件事下。
  await expect(page.locator('.daily-ongoing-item').filter({ hasText: developmentTitle })
    .getByRole('button', { name: '1 个会话 · 1 个任务' })).toBeVisible();
  expect((await readSession(request, developmentSessionId))?.archivedAt).toBeNull();
});

test('录入时直接创建任务：没写项目先补选，取消保留输入且不写入', async ({ page, request }) => {
  await resetE2eState(request);
  const project = await request.post(`${api}/projects`, { data: { name: 'multivac' } });
  expect(project.ok()).toBeTruthy();
  const { projectId } = (await project.json()).workspace.project;
  await openDailyApp(page);
  const input = page.getByRole('textbox', { name: '写下事项' });
  const doing = page.getByRole('region', { name: '进行中' });
  const convert = page.getByRole('dialog', { name: '转成任务' });
  const totals = async () => ({
    items: (await (await request.get(`${api}/daily?view=today&zone=UTC`)).json()).total,
    tasks: (await (await request.get(`${api}/tasks?projectId=${projectId}`)).json()).tasks.length,
  });

  await expect(page.getByRole('button', { name: '创建任务', exact: true })).toHaveCount(0);
  await input.fill('整理接口文档');
  await input.press('Meta+Enter');
  await expect(convert.getByRole('button', { name: '创建任务', exact: true })).toBeDisabled();
  await convert.getByRole('button', { name: '取消', exact: true }).click();
  await expect(convert).toBeHidden();
  await expect(input).toHaveValue('整理接口文档');
  await expect(input).toBeFocused();
  expect(await totals()).toEqual({ items: 0, tasks: 0 });

  await page.getByRole('button', { name: '创建任务', exact: true }).click();
  await convert.getByRole('button', { name: '项目：选择项目', exact: true }).click();
  await convert.getByRole('option', { name: 'multivac', exact: true }).click();
  await convert.getByRole('button', { name: '创建任务', exact: true }).click();
  await expect(input).toHaveValue('');
  await expect(doing.locator('.daily-ongoing-item').filter({ hasText: '整理接口文档' }).getByRole('button', { name: '未启动', exact: true })).toBeVisible();

  // 写了项目时一步完成，不再弹窗。
  await input.fill('支持导出周报 #multivac ');
  await input.press('Meta+Enter');
  await expect(page.getByRole('status').filter({ hasText: '已记下，并创建了任务' })).toBeVisible();
  await expect(doing.locator('.daily-ongoing-item')).toHaveCount(2);
  await expect(input).toHaveValue('');
  expect(await totals()).toEqual({ items: 2, tasks: 2 });
  const { tasks } = await (await request.get(`${api}/tasks?projectId=${projectId}`)).json();
  expect(tasks.every((task: { status: string; currentRunId: string | null }) => task.status === 'idle' && task.currentRunId === null)).toBe(true);
});

/** 经真实会话轮次造出「等你查看」的工作；不传事项时留在未归入。 */
async function finishedSession(request: APIRequestContext, title: string, itemId?: string, workspaceId?: string) {
  const sessionId = crypto.randomUUID();
  expect((await request.post(`${api}/sessions`, { data: { sessionId, title, workspaceId } })).status()).toBe(201);
  expect((await request.post(`${api}/sessions/${sessionId}/turns`, { data: {
    commandId: crypto.randomUUID(), assistantSessionId: sessionId, text: title, contextRefs: [],
  } })).ok()).toBeTruthy();
  if (itemId) await claim(request, sessionId, itemId);
  return sessionId;
}

async function claim(request: APIRequestContext, sessionId: string, itemId: string) {
  const views = await Promise.all(['today', 'parked'].map(async view => (await (await request.get(`${api}/daily?view=${view}&zone=UTC`)).json()).items));
  const { id, revision } = views.flat().find((item: { id: string }) => item.id === itemId);
  expect((await request.post(`${api}/daily/links`, { data: {
    kind: 'claim', commandId: crypto.randomUUID(), ref: { type: 'session', sessionId }, zone: 'UTC', target: { id, revision },
  } })).ok()).toBeTruthy();
}

test('创建任务的响应丢失后，Esc 留在日常，重新打开再创建也只有一份', async ({ page, request }) => {
  await resetE2eState(request);
  const response = await request.post(`${api}/projects`, { data: { name: 'multivac' } });
  const projectId = (await response.json()).workspace.project.projectId as string;
  await openDailyApp(page);
  const input = page.getByRole('textbox', { name: '写下事项' });
  const convert = page.getByRole('dialog', { name: '转成任务' });
  const create = async () => {
    await input.press('Meta+Enter');
    await convert.getByRole('button', { name: '项目：选择项目' }).click();
    await convert.getByRole('option', { name: 'multivac', exact: true }).click();
    await convert.getByRole('button', { name: '创建任务' }).click();
  };
  const taskCount = async () => (await (await request.get(`${api}/tasks?projectId=${projectId}`)).json()).tasks.length as number;

  await page.route('**/api/daily/convert', async route => {
    expect((await route.fetch()).ok()).toBeTruthy();
    await route.abort('failed');
  }, { times: 1 });
  await input.fill('修复登录跳转');
  await create();
  await expect(convert.getByRole('alert')).toHaveText('网络连接中断，任务可能已经创建。可以重试，不会重复创建。');
  await page.keyboard.press('Escape');
  await expect(convert).toBeHidden();
  await expect(input).toHaveValue('修复登录跳转');
  await expect(input).toBeFocused();

  await create();
  await expect(input).toHaveValue('');
  const rows = page.locator('.daily-ongoing-item').filter({ hasText: '修复登录跳转' });
  await expect(rows).toHaveCount(1);
  expect(await taskCount()).toBe(1);

  // 对话框里没得到结果，改为在输入框写明项目再创建，仍是同一次。
  await page.route('**/api/daily/convert', async route => {
    expect((await route.fetch()).ok()).toBeTruthy();
    await route.abort('failed');
  }, { times: 1 });
  await input.fill('补充接口文档');
  await create();
  await expect(convert.getByRole('alert')).toBeVisible();
  await convert.getByRole('button', { name: '取消' }).click();
  await input.fill('补充接口文档 #multivac ');
  await input.press('Meta+Enter');
  await expect(input).toHaveValue('');
  await expect(page.locator('.daily-ongoing-item').filter({ hasText: '补充接口文档' })).toHaveCount(1);
  expect(await taskCount()).toBe(2);

  // 成功后不再沿用旧命令，同名的事仍可以再建一件。
  await input.fill('修复登录跳转');
  await create();
  await expect(rows).toHaveCount(2);
  expect(await taskCount()).toBe(3);
});

test('焦点不在便签内时按 Esc 只关闭便签，不离开日常', async ({ page, request }) => {
  await resetE2eState(request);
  const today = dailyDate(new Date(), 'UTC');
  expect((await request.post(`${api}/daily`, { data: { kind: 'create', commandId: crypto.randomUUID(), items: [{ ...draft, date: today }] } })).ok()).toBeTruthy();
  await openDailyApp(page);
  await page.getByRole('button', { name: `便签 ${draft.title}`, exact: false }).click();
  const memo = page.getByRole('dialog', { name: draft.title });
  await memo.evaluate(() => (document.activeElement as HTMLElement).blur());
  await page.keyboard.press('Escape');
  await expect(memo).toBeHidden();
  await expect(page.getByRole('textbox', { name: '写下事项' })).toBeVisible();
});

test('未归入新建一件事：失败可重试，会话和任务的项目刷新后仍显示', async ({ page, request }) => {
  await resetE2eState(request);
  const response = await request.post(`${api}/projects`, { data: { name: '春季计划' } });
  const { workspace } = await response.json();
  await finishedSession(request, '项目讨论', undefined, workspace.workspaceId);
  await finishedSession(request, '日常讨论');
  expect((await request.post(`${api}/tasks`, { data: {
    commandId: crypto.randomUUID(), title: '整理任务', goal: '整理', projectId: workspace.project.projectId,
  } })).ok()).toBeTruthy();
  await openDailyApp(page);
  const doing = page.getByRole('region', { name: '进行中' });
  const create = (title: string) => doing.locator('.daily-link-row').filter({ hasText: title })
    .getByRole('button', { name: '新建一件事' });
  const row = (title: string) => doing.locator('.daily-ongoing-item').filter({ has: page.locator('.daily-title', { hasText: title }) });
  await doing.getByRole('button', { name: '未归入 3' }).click();
  await page.route('**/api/daily/links', route => route.fulfill({ status: 503, json: { error: { message: '暂时无法归入' } } }), { times: 1 });
  await create('项目讨论').click();
  await expect(page.getByRole('alert').filter({ hasText: '暂时无法归入' })).toBeVisible();
  for (const title of ['项目讨论', '整理任务', '日常讨论']) {
    await create(title).click();
    await expect(row(title)).toBeVisible();
  }
  async function checkProjects() {
    for (const title of ['项目讨论', '整理任务']) await expect(row(title).locator('.daily-tag.project')).toHaveText('春季计划');
    await expect(row('日常讨论')).toBeVisible();
    await expect(row('日常讨论').locator('.daily-tag.project')).toHaveCount(0);
  }
  await checkProjects();
  await openDailyApp(page);
  await checkProjects();
});

test('进行中：唯一目标直接打开，多个等你时只展开，未归入可归到已有事项', async ({ page, request }) => {
  await resetE2eState(request);
  const date = dailyDate(new Date(), 'UTC');
  const seeded = await request.post(`${api}/daily`, { data: { kind: 'create', commandId: crypto.randomUUID(), items: [
    { ...draft, date, title: '只有一项工作' }, { ...draft, date, title: '同时推进的事' }, { ...draft, date, title: '还没开始的事' },
  ] } });
  const { items: [single, many] } = await seeded.json();
  const singleSession = await finishedSession(request, '单项讨论', single.id);
  await finishedSession(request, '方案一', many.id);
  await finishedSession(request, '方案二', many.id);
  await finishedSession(request, '散落的讨论');
  await openDailyApp(page);

  const doing = page.getByRole('region', { name: '进行中' });
  const entry = (title: string) => doing.locator('.daily-ongoing-item').filter({ has: page.locator('.daily-title', { hasText: title }) });
  await expect(doing.locator('.daily-ongoing-item')).toHaveCount(2);

  await entry('同时推进的事').getByRole('button', { name: '2 个等你', exact: true }).click();
  await expect(page.getByRole('main', { name: '日常' })).toBeVisible();
  await expect(entry('同时推进的事').locator('.daily-link-row')).toHaveCount(2);
  await expect(entry('同时推进的事').getByRole('button', { name: '2 个会话' })).toHaveAttribute('aria-expanded', 'true');

  // 未归入默认收起；菜单聚焦首项，Esc 关闭并把焦点还给按钮。
  await expect(doing.getByText('散落的讨论')).toHaveCount(0);
  await doing.getByRole('button', { name: '未归入 1', exact: true }).click();
  const existing = doing.getByRole('button', { name: '归入已有', exact: true });
  await existing.click();
  await expect(doing.getByRole('group', { name: '进行中' }).getByRole('button').first()).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(existing).toBeFocused();
  await expect(existing).toHaveAttribute('aria-expanded', 'false');
  await existing.click();
  await doing.getByRole('group', { name: '待办' }).getByRole('button', { name: '还没开始的事', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: '已归入「还没开始的事」' })).toBeVisible();
  await expect(entry('还没开始的事')).toBeVisible();
  await expect(doing.getByRole('button', { name: /^未归入/ })).toHaveCount(0);

  // 稍后继续期间有了新结果，要在收起的底栏上看得到。
  await entry('还没开始的事').hover();
  await doing.getByRole('button', { name: '稍后继续 还没开始的事', exact: true }).click();
  await doing.getByRole('textbox', { name: '稍后继续的原因' }).fill('在等：后端接口');
  await doing.getByRole('button', { name: '先收起', exact: true }).click();
  const parked = doing.locator('.daily-parked');
  await expect(parked.locator('summary')).toContainText('稍后继续');
  await expect(parked.locator('summary').getByText('有新结果')).toHaveCount(0);
  await parked.locator('summary').click();
  await expect(parked.getByText('在等：后端接口', { exact: true })).toBeVisible();
  await parked.getByRole('button', { name: '继续 还没开始的事', exact: true }).click();
  await expect(parked).toHaveCount(0);
  await expect(entry('还没开始的事')).toBeVisible();

  await entry('只有一项工作').getByRole('button', { name: '等你查看', exact: true }).click();
  // 会话内容加载出来并获得焦点才算看过，等到这一步再离开。
  const panel = page.locator(`.conversation-panel[data-session-id="${singleSession}"]`);
  await expect(panel.getByText('单项讨论', { exact: true }).last()).toBeVisible();
  await expect(panel.locator(':focus')).toHaveCount(1);
  await page.waitForFunction(id => Object.entries(localStorage).some(([key, value]) => key.includes('read') && (key + value).includes(id)), singleSession);
  // 看过之后回来，状态随阅读位置更新。
  await openPanel(page, 'management');
  await expect(entry('只有一项工作').getByRole('button', { name: '已查看', exact: true })).toBeVisible();
});

test('处理中完成先确认，完成后按天留下结果；宽度决定用右栏还是标签', async ({ page, request }) => {
  await resetE2eState(request);
  const date = dailyDate(new Date(), 'UTC');
  const seeded = await request.post(`${api}/daily`, { data: { kind: 'create', commandId: crypto.randomUUID(), items: [{ ...draft, date, title: '改进搜索' }] } });
  const { items: [item] } = await seeded.json();
  const { session: { sessionId } } = await (await request.post(`${api}/daily/session`, { data: {
    id: item.id, revision: item.revision, commandId: crypto.randomUUID(),
  } })).json();
  await openDailyApp(page);
  await expect(page.getByRole('checkbox', { name: '完成 改进搜索', exact: true })).toBeVisible();
  await expect(page.getByRole('region', { name: '进行中' })).toHaveCount(0);

  expect((await request.post(`${api}/__e2e/assistant/prompt-completion/arm`)).ok()).toBeTruthy();
  const turn = request.post(`${api}/sessions/${sessionId}/turns`, { data: {
    commandId: crypto.randomUUID(), assistantSessionId: sessionId, text: '开始处理', contextRefs: [],
  } });
  const doing = page.getByRole('region', { name: '进行中' });
  const column = page.getByRole('complementary', { name: '已完成' });
  try {
    // 不刷新页面，由事件带来「进行中」。
    await expect(doing.getByRole('button', { name: 'AI 处理中', exact: true })).toBeVisible();
    const check = doing.getByRole('checkbox', { name: '完成 改进搜索', exact: true });
    await check.click();
    const confirm = doing.getByRole('group', { name: '确认完成' });
    await expect(confirm).toContainText('AI 还在处理');
    await expect(confirm.getByRole('button', { name: '取消', exact: true })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(confirm).toHaveCount(0);
    await expect(check).toBeFocused();
    await check.click();
    await confirm.getByRole('button', { name: '仍标为完成', exact: true }).click();
    await expect(column.getByRole('checkbox', { name: '取消完成 改进搜索', exact: true })).toBeVisible();
    await expect(column.getByText('AI 处理中', { exact: true })).toBeVisible();
  } finally {
    await request.post(`${api}/__e2e/assistant/prompt-completion/release`);
    await turn.catch(() => undefined);
  }
  await expect(column.getByText('AI 处理中', { exact: true })).toHaveCount(0);

  const more = column.getByRole('button', { name: '更多操作 改进搜索', exact: true });
  await more.click();
  await expect(column.getByRole('button', { name: '便签 改进搜索', exact: true })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(more).toBeFocused();
  await expect(column.getByRole('button', { name: '便签 改进搜索', exact: true })).toHaveCount(0);
  await more.click();
  await column.getByRole('button', { name: '删除事项 改进搜索', exact: true }).click();
  await column.getByRole('group', { name: '确认删除 改进搜索' }).getByRole('button', { name: '取消', exact: true }).click();
  await expect(more).toBeFocused();

  const doneTab = page.getByRole('navigation', { name: '日常视图' }).getByRole('button', { name: '已完成', exact: true });
  await page.setViewportSize({ width: 1100, height: 900 });
  await expect(column).toBeVisible();
  await expect(doneTab).toHaveCount(0);
  await page.setViewportSize({ width: 1099, height: 900 });
  await expect(column).toHaveCount(0);
  await doneTab.click();
  await expect(page.getByRole('checkbox', { name: '取消完成 改进搜索', exact: true })).toBeVisible();
  // 停在「已完成」时拉宽，标签消失后回到今天。
  await page.setViewportSize({ width: 1100, height: 900 });
  await expect(column).toBeVisible();
  await expect(page.getByRole('button', { name: /^今天/ })).toHaveAttribute('aria-pressed', 'true');
});

test('手机只显示事项本身：不读取关联，普通待办一键完成，可稍后继续', async ({ page, request }) => {
  await resetE2eState(request);
  await page.setViewportSize({ width: 390, height: 844 });
  const date = dailyDate(new Date(), 'UTC');
  const seeded = await request.post(`${api}/daily`, { data: { kind: 'create', commandId: crypto.randomUUID(), items: [
    { ...draft, date, title: '同时推进的一件标题很长很长很长很长的事' }, { ...draft, date, title: '交水费' },
  ] } });
  await finishedSession(request, '讨论', (await seeded.json()).items[0].id);
  await finishedSession(request, '散落的讨论');
  const restricted: string[] = [];
  page.on('request', request => { if (/\/api\/daily\/(page|unassigned|links)/.test(request.url())) restricted.push(request.url()); });
  await page.goto('/');
  await page.getByRole('navigation', { name: '手机导航' }).getByRole('button', { name: '日常', exact: true }).click();
  const doing = page.getByRole('region', { name: '进行中' });
  await expect(doing.locator('.daily-ongoing-item')).toHaveCount(1);
  await expect(doing.getByText(/等你查看|个会话|未归入|移出/)).toHaveCount(0);
  await expect(page.getByRole('button', { name: /^(打开会话|新建会话|转任务)/ })).toHaveCount(0);

  await page.getByRole('checkbox', { name: '完成 交水费', exact: true }).click();
  await expect(page.getByRole('checkbox', { name: '完成 交水费', exact: true })).toHaveCount(0);
  await expect(page.getByRole('group', { name: '确认完成' })).toHaveCount(0);

  await doing.getByRole('button', { name: /^稍后继续 / }).click();
  await doing.getByRole('button', { name: '先收起', exact: true }).click();
  await doing.locator('.daily-parked > summary').click();
  await expect(doing.getByRole('button', { name: /^继续 / })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
  expect(await page.locator('.daily-list').evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(0);
  expect(restricted).toEqual([]);
});

const startCases = {
  started: '带附件启动',
  rejected: '拒绝后查看任务',
  'missing-image': '附件缺失时不创建任务',
  'snapshot-failed': '受理后目录准备失败',
} as const;
for (const result of ['started', 'rejected', 'missing-image', 'snapshot-failed'] as const) {
  test(`转成任务后立即启动（${startCases[result]}）`, async ({ page, request }) => {
    await resetE2eState(request);
    const project = await request.post(`${api}/projects`, { data: { name: '启动测试项目' } });
    expect(project.ok()).toBeTruthy();
    const { projectId, directories } = (await project.json()).workspace.project;
    const title = '修复启动入口';
    if (result === 'snapshot-failed') {
      const largeFile = join(directories[0].path, 'large-fixture.bin');
      await writeFile(largeFile, '');
      await truncate(largeFile, 64 * 1024 * 1024 + 1);
    }
    const uploaded = await request.post(`${api}/daily/images`, { data: {
      name: '现场.png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    } });
    expect(uploaded.ok()).toBeTruthy();
    const image = await uploaded.json();
    const expectedImage = result === 'missing-image' ? { ...image, id: '0'.repeat(64) } : image;
    const item = await request.post(`${api}/daily`, { data: {
      kind: 'create', commandId: crypto.randomUUID(), items: [{ ...draft, date: dailyDate(new Date(), 'UTC'), title, projectId, images: [expectedImage] }],
    } });
    expect(item.ok()).toBeTruthy();

    let startRequests = 0;
    await page.route('**/api/tasks/*/control', async route => {
      startRequests++;
      expect(route.request().postDataJSON()).toMatchObject({ action: 'start' });
      if (result === 'rejected') {
        await route.fulfill({ status: 409, json: { error: { code: 'TASK_CONFLICT', message: '当前无法启动任务。' } } });
      } else await route.continue();
    });
    await page.goto('/');
    await openPanel(page, 'management');
    await page.getByRole('complementary', { name: '管理导航' }).getByRole('button', { name: '日常', exact: true }).click();
    await page.getByRole('button', { name: `转任务 ${title}`, exact: true }).click();
    const convert = page.getByRole('dialog', { name: '转成任务' });
    await convert.getByRole('button', { name: '创建并启动', exact: true }).click();
    if (result === 'missing-image') {
      // 图片和任务一起写入：原图缺失时不留下没有附件的任务，事项也保持原样。
      await expect(convert.getByRole('alert')).toHaveText('图片不存在。');
      await convert.getByRole('button', { name: '取消', exact: true }).click();
      await expect(page.getByRole('button', { name: `转任务 ${title}`, exact: true })).toBeVisible();
      expect((await (await request.get(`${api}/tasks?projectId=${projectId}`)).json()).tasks).toHaveLength(0);
      expect(startRequests).toBe(0);
      return;
    }
    if (result === 'rejected') {
      await expect(convert.getByRole('alert')).toContainText('任务已创建，启动未确认。');
      await expect(convert.getByRole('alert')).toContainText('当前无法启动任务。');
      await expect(convert.getByRole('button', { name: '创建并启动', exact: true })).toHaveCount(0);
      await convert.getByRole('button', { name: '查看任务', exact: true }).click();
    }
    const taskPage = page.getByRole('main', { name: '任务', exact: true });
    await expect(taskPage.getByRole('heading', { name: title, exact: true })).toBeVisible();
    const snapshotError = '非 Git 项目快照超过文件预算。';
    if (result === 'snapshot-failed') {
      await expect(taskPage.getByRole('region', { name: '当前情况说明' })).toContainText(snapshotError);
    }
    const { tasks } = await (await request.get(`${api}/tasks?projectId=${projectId}`)).json();
    expect(tasks).toHaveLength(1);
    expect(tasks[0].title).toBe(title);
    expect(startRequests).toBe(1);
    if (result === 'started') {
      const { runs } = await (await request.get(`${api}/tasks/${tasks[0].taskId}`)).json();
      expect(runs).toHaveLength(1);
      expect(runs[0].inputSnapshot.attachments).toEqual([expect.objectContaining({ sha256: image.id })]);
    } else if (result === 'snapshot-failed') {
      expect(tasks[0]).toMatchObject({ status: 'failed', reason: snapshotError });
      const { runs } = await (await request.get(`${api}/tasks/${tasks[0].taskId}`)).json();
      expect(runs).toEqual([expect.objectContaining({ status: 'failed', directory: null, runtimeSessionId: null })]);
    } else {
      expect(tasks[0]).toMatchObject({ status: 'idle', currentRunId: null });
    }
  });
}


test('会话空闲后再归档，取消完成撤回待办并保留手动归档', async ({ request }) => {
  await resetE2eState(request);
  const post = async (path: string, data?: object) => {
    const response = await request.post(`${api}${path}`, { data });
    expect(response.ok()).toBeTruthy();
    return response.json();
  };
  const { items: [item] } = await post('/daily', { kind: 'create', commandId: crypto.randomUUID(), items: [draft] });
  const { session: { sessionId } } = await post('/daily/session', { id: item.id, revision: item.revision, commandId: crypto.randomUUID() });
  const complete = async (revision: number, completed: boolean) => {
    const { items: [changed] } = await post('/daily', { kind: 'complete', commandId: crypto.randomUUID(), id: item.id, revision, completed, ...(completed ? { confirmRunning: true } : {}) });
    return changed;
  };
  const archivedAt = async () => (await readSession(request, sessionId))?.archivedAt;
  expect((await request.post(`${api}/__e2e/assistant/prompt-completion/arm`)).ok()).toBeTruthy();
  const running = request.post(`${api}/sessions/${sessionId}/turns`, { data: {
    commandId: 'daily-session-running', assistantSessionId: sessionId, text: '继续梳理事项', contextRefs: [],
  } });
  try {
    await expect.poll(async () => {
      const response = await request.get(`${api}/sessions/${sessionId}/commands/daily-session-running`);
      return response.ok() ? (await response.json()).status : null;
    }).toBe('running');
    // 发出消息后事项进入进行中，修订号随之增加。
    const { items: [doing] } = await (await request.get(`${api}/daily?view=today&zone=UTC`)).json();
    expect(doing).toMatchObject({ id: item.id, phase: { state: 'doing' } });
    const done = await complete(doing.revision, true);
    expect(await archivedAt()).toBeNull();
    const undone = await complete(done.revision, false);
    const doneAgain = await complete(undone.revision, true);
    expect(await archivedAt()).toBeNull();
    expect((await request.post(`${api}/__e2e/assistant/prompt-completion/release`)).ok()).toBeTruthy();
    expect((await running).ok()).toBeTruthy();
    await expect.poll(archivedAt).toEqual(expect.any(String));
    const restored = await complete(doneAgain.revision, false);
    expect(await archivedAt()).toBeNull();

    await post(`/sessions/${sessionId}/archive`);
    const manualArchive = await archivedAt();
    expect(manualArchive).toEqual(expect.any(String));
    const doneWhileArchived = await complete(restored.revision, true);
    await complete(doneWhileArchived.revision, false);
    expect(await archivedAt()).toBe(manualArchive);
  } finally {
    await request.post(`${api}/__e2e/assistant/prompt-completion/release`);
    await running.catch(() => undefined);
  }
});

for (const mobile of [false, true]) {
  const layout = mobile ? 'mobile' : 'desktop';
  const open = async (page: Page) => {
    if (!mobile) await openPanel(page, 'management');
    const nav = mobile ? page.getByRole('navigation', { name: '手机导航' }) : page.getByRole('complementary', { name: '管理导航' });
    await nav.getByRole('button', { name: '日常', exact: true }).click();
  };

  test(`日常便签关闭时自动保存 (${layout})`, async ({ page, request }, testInfo) => {
    await resetE2eState(request);
    if (mobile) await page.setViewportSize({ width: 390, height: 844 });
    const date = dailyDate(new Date(), 'UTC');
    const post = (data: object) => request.post(`${api}/daily`, { data: { ...data, commandId: crypto.randomUUID() } });
    const seed = await post({ kind: 'create', items: [{ ...draft, date, title: '例会' }, { ...draft, date, title: '资料' }] });
    const [, second] = (await seed.json()).items;
    expect((await post({ kind: 'memo', id: second.id, revision: second.revision, memo: '- [ ] 校对\r\n旧笔记' })).ok()).toBeTruthy();
    const writes: (string | null)[] = [];
    page.on('request', req => {
      if (req.method() !== 'POST' || !req.url().endsWith('/api/daily')) return;
      const command = req.postDataJSON();
      if (command.kind === 'memo') writes.push(command.memo);
    });
    const meeting = page.getByRole('button', { name: '便签 例会' });
    const files = page.getByRole('button', { name: '便签 资料' });
    const editor = page.getByRole('textbox', { name: '便签内容' });
    const close = page.getByRole('button', { name: '关闭便签' });
    await page.clock.install();
    await page.goto('/');
    await open(page);
    await meeting.click();
    await editor.fill('会议笔记');
    // 网络回执可以先于下一帧到达。弹窗移除、触发按钮重新启用时就应归还焦点。
    await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now()) + 1000));
    await close.evaluate((button: HTMLButtonElement) => { button.click(); button.click(); });
    await expect(editor).toHaveCount(0);
    await expect(meeting).toBeFocused();
    await page.clock.resume();
    await meeting.click();
    await expect(editor).toHaveValue('会议笔记');
    await close.click();
    await files.click();
    await expect(editor).toHaveValue('旧笔记');
    await close.click();
    await files.click();
    expect(writes).toEqual(['会议笔记']);
    const add = page.getByRole('textbox', { name: '添加子项' });
    await add.fill('字'.repeat(10000));
    await close.click();
    await expect(page.getByRole('alert')).toContainText('请精简后再保存');
    await expect(add).toHaveValue('字'.repeat(10000));
    await add.fill('签字');
    await close.click();
    await expect(files).toBeFocused();
    await page.reload();
    await open(page);
    await files.click();
    await expect(page.getByRole('textbox', { name: '子项 2' })).toHaveValue('签字');
    await expect(editor).toHaveValue('旧笔记');
    await page.getByRole('button', { name: '清空', exact: true }).click();
    await close.click();
    await expect(files).not.toHaveClass(/has-memo/);
    expect(writes).toEqual(['会议笔记', '- [ ] 校对\n- [ ] 签字\n\n旧笔记', null]);
    await meeting.click();
    await expect(editor).toHaveValue('会议笔记');
    await editor.fill('放弃修改');
    await page.getByRole('button', { name: '取消', exact: true }).click();
    await meeting.click();
    await expect(editor).toHaveValue('会议笔记');

    const failOnce = () => page.route('**/api/daily', route => route.fulfill({
      status: 500, json: { error: { message: '暂时无法保存' } },
    }), { times: 1 });
    await editor.fill('修改后的笔记');
    await failOnce();
    await close.click();
    await expect(page.getByRole('alert')).toContainText(/暂时无法保存.*重试/);
    await expect(editor).toHaveValue('修改后的笔记');
    await page.screenshot({ path: testInfo.outputPath(`${layout}-retry.png`) });
    await close.click();
    await expect(meeting).toBeFocused();
    await meeting.click();
    await expect(editor).toHaveValue('修改后的笔记');
    await editor.fill('保存结果未知');
    await failOnce();
    await close.click();
    await expect(page.getByRole('alert')).toContainText('暂时无法保存');
    await editor.fill('修改后的笔记');
    await close.click();
    await expect(meeting).toBeFocused();
    expect(writes.slice(-2)).toEqual(['保存结果未知', '修改后的笔记']);
  });

  test(`日常便签持久化、快捷键、失败恢复与并发冲突 (${layout})`, async ({ page, request }, testInfo) => {
    await resetE2eState(request);
    if (mobile) await page.setViewportSize({ width: 390, height: 844 });
    const date = dailyDate(new Date(), 'UTC');
    const post = (data: object) => request.post(`${api}/daily`, { data: { ...data, commandId: crypto.randomUUID() } });
    const seed = await post({ kind: 'create', items: [{ ...draft, date, title: '项目例会' }, { ...draft, date, title: '整理会议资料' }] });
    expect(seed.ok()).toBeTruthy();
    const { id } = (await seed.json()).items[0];
    // 左上角是 Logo，停在那里会带出它的提示并先占用 Esc；改停在右侧空白处。
    const restPointer = () => page.mouse.move(page.viewportSize()!.width - 2, 400);
    const capture = async (state: string) => {
      await restPointer();
      await page.screenshot({ path: testInfo.outputPath(`${layout}-${state}.png`), animations: 'disabled' });
    };
    const button = page.getByRole('button', { name: '便签 项目例会' });
    const editor = page.getByRole('textbox', { name: '便签内容' });
    const save = page.getByRole('button', { name: '保存', exact: true });
    const expectTip = async (target: Locator, text: string) => {
      await restPointer();
      await target.hover();
      await expect(page.getByRole('tooltip').locator('.ui-tooltip-text')).toHaveText(text);
      await restPointer();
    };
    await page.goto('/');
    await open(page);
    await expectTip(button, '添加便签');
    await capture('empty');
    await button.click();
    await expect(editor).toBeFocused();
    const memo = '讨论下周的发布计划\n确认负责人和时间节点';
    await editor.fill(memo);
    await capture('editing');
    await editor.press(mobile ? 'Control+Enter' : 'Meta+Enter');
    await expect(button).toBeFocused();
    await expectTip(button, memo);
    await page.reload();
    await open(page);
    await expectTip(button, memo);
    await expect(button).toHaveAccessibleDescription('已有便签');
    await capture('saved');
    if (!mobile) {
      // 即使已有便签，未悬停时桌面端事项行也不常驻显示便签图标。
      await expect(button).toHaveCSS('opacity', '0');
    }
    await button.click();
    await expect(page.getByRole('dialog', { name: '项目例会' })).toBeVisible();
    await expect(editor).toHaveValue(memo);
    await editor.fill('不保留');
    await editor.press('Escape');
    await expect(button).toBeFocused();
    await button.click();
    await expect(editor).toHaveValue(memo);

    // 排序只改修订号，便签应自动重试一次。
    expect((await post({ kind: 'sort', id, revision: 2, beforeId: null })).ok()).toBeTruthy();
    await editor.fill('更新后的计划');
    await save.click();
    await expect(editor).toBeHidden();
    await expect(page.locator('.daily-title').last()).toHaveText('项目例会');
    await button.click();
    await expect(editor).toHaveValue('更新后的计划');
    expect((await post({ kind: 'memo', id, revision: 4, memo: '同事补充了新的议题' })).ok()).toBeTruthy();
    await editor.fill('我的会议记录');
    const close = page.getByRole('button', { name: '关闭便签' });
    await page.route('**/api/daily', route => route.fulfill({ status: 500, json: { error: { message: '暂时无法保存' } } }), { times: 1 });
    await save.click();
    await expect(page.getByText('暂时无法保存')).toBeVisible();
    await expect(editor).toHaveValue('我的会议记录');
    await close.click();
    await expect(page.getByRole('alert').filter({ hasText: '便签已在别处更新' })).toContainText('同事补充了新的议题');
    await expect(editor).toHaveValue('我的会议记录');
    await close.click();
    await expect(page.getByText(/请选择「采用最新」/)).toBeVisible();
    await expect(editor).toHaveValue('我的会议记录');
    await capture('conflict');
    await page.getByRole('button', { name: mobile ? '采用最新' : '用我的覆盖' }).click();
    await expect(editor).toBeHidden();
    await button.click();
    await expect(editor).toHaveValue(mobile ? '同事补充了新的议题' : '我的会议记录');
    await page.getByRole('button', { name: '清空', exact: true }).click();
    await save.click();
    await expectTip(button, '添加便签');
    await expect(button).not.toHaveClass(/has-memo/);

    const input = page.getByRole('textbox', { name: '写下事项' });
    await input.fill('优化图片预览');
    await input.press('Enter');
    const addedButton = page.getByRole('button', { name: '便签 优化图片预览', exact: true });
    await addedButton.click();
    await expect(editor).toBeFocused();
    const note = '支持左右切换图片，保留缩放比例。\n检查窄屏下的手势操作。';
    await editor.fill(note);
    await save.click();
    await expect(addedButton).toHaveAccessibleDescription('已有便签');
    await page.reload();
    await open(page);
    await expectTip(addedButton, note);
    await addedButton.click();
    await expect(editor).toHaveValue(note);
    await capture('new-item-memo');
    const prefix = '字'.repeat(119) + '📌';
    await editor.fill(prefix + '更多内容');
    await save.click();
    await expectTip(addedButton, prefix + '…');
    await addedButton.click();
    await page.getByRole('button', { name: '清空', exact: true }).click();
    await save.click();
    await expectTip(addedButton, '添加便签');
    await expect(addedButton).not.toHaveClass(/has-memo/);

    // 独立弹出面板支持上下分区：添加/勾选子项并与笔记一起持久化。
    await addedButton.click();
    const addSubItem = page.getByRole('textbox', { name: '添加子项' });
    await addSubItem.fill('补齐窄屏手势');
    await addSubItem.press('Enter');
    await addSubItem.fill('检查缩放比例');
    await addSubItem.press('Enter');
    await page.getByRole('checkbox', { name: '完成子项 补齐窄屏手势' }).click();
    await editor.fill('优先验证移动端体验');
    await capture('checklist-and-notes');
    await save.click();
    await expectTip(addedButton, '- [x] 补齐窄屏手势\n- [ ] 检查缩放比例\n\n优先验证移动端体验');
    await addedButton.click();
    await expect(page.getByRole('checkbox', { name: '取消完成子项 补齐窄屏手势' })).toBeChecked();
    await expect(page.getByRole('textbox', { name: '子项 2' })).toHaveValue('检查缩放比例');
    await expect(editor).toHaveValue('优先验证移动端体验');
    await editor.press('Escape');
  });
}
