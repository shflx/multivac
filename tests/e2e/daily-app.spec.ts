import { truncate, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test, type APIRequestContext, type Locator } from '@playwright/test';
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

const draft = { kind: 'item', title: '需要延续的事项', date: null, time: null, deadline: null, important: false, projectId: null, source: null } as const;
test.use({ timezoneId: 'UTC' });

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
  await expect(guide.getByText('dev:', { exact: true })).toBeVisible();
  await expect(guide.getByRole('listitem').filter({ hasText: '直接添加为事项' }).locator('kbd')).toHaveText('↵');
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
  const completed = page.locator('.daily-done-today');
  await expect(completed).not.toHaveAttribute('open');
  await completed.locator('summary').click();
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
  await input.fill('dev: 输入框支持粘贴截图');
  await input.press('Enter');
  const sidebar = page.getByRole('complementary', { name: '开发事项' });
  await sidebar.getByRole('region', { name: '未归属' }).getByRole('button', { name: '转任务', exact: true }).click();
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
      { ...draft, kind: 'bug', title: '分块复制时丢失空行', projectId: multivac, source: source(0) },
      { ...draft, kind: 'bug', title: '群图片未转发', projectId: wechat, source: source(1) },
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
  const before = await (await request.get(`${api}/daily?view=bugs`)).json();
  expect(before.total).toBe(1);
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
  await expect(sidebar.getByText('分块复制时丢失空行')).toBeVisible();
  await expect(sidebar.getByText('群图片未转发')).toHaveCount(0);
  await preview.getByRole('checkbox', { name: '添加 群图片未转发' }).check();
  await preview.getByRole('button', { name: '添加 1 条' }).click();
  await expect(preview).toBeHidden();
  await expect(input).toHaveValue('');
  await expect(sidebar.getByText('群图片未转发')).toBeVisible();
  await tabs.getByRole('button', { name: /^之后/ }).click();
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
  await sidebar.getByRole('region', { name: 'multivac', exact: true }).getByRole('button', { name: '转任务', exact: true }).click();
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
  await expect(sidebar.getByText('分块复制时丢失空行')).toHaveCount(0);
  const tasks = (await (await request.get(`${api}/tasks?projectId=${multivac}`)).json()).tasks;
  expect(tasks).toHaveLength(1);
  expect(tasks[0]).toMatchObject({ status: 'idle', currentRunId: null });
  expect(tasks[0].goal).toBe(`分块复制时丢失空行\n\n原话：${quotes[0]}`);
  await tabs.getByRole('button', { name: '已完成', exact: true }).click();
  await expect(page.getByRole('button', { name: /已转任务/ })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('daily-done.png') });
  await page.getByRole('button', { name: /已转任务/ }).click();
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
  const refreshed = page.waitForResponse(response => response.url().includes('/api/daily?view=today') && response.ok());
  await page.clock.setFixedTime(new Date(`${today}T00:00:02Z`));
  await refreshed;
  await expect(dateHeading.locator('time')).toHaveAttribute('datetime', today);
  await expect(page.getByRole('checkbox', { name: '完成 需要延续的事项', exact: true })).toBeVisible();
});

test('日常首屏加载失败后可重试，窄窗保留输入和开发事项栏', async ({ page, request }, testInfo) => {
  await resetE2eState(request);
  await page.setViewportSize({ width: 840, height: 760 });
  let failFirstRead = () => {};
  const pendingRead = new Promise<void>(resolve => { failFirstRead = resolve; });
  await page.route(/\/api\/daily\?view=today&/, async route => {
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
  const sidebar = app.getByRole('complementary', { name: '开发事项' });
  await expect(sidebar.getByText('暂无开发事项', { exact: false })).toBeVisible();
  const inputPosition = await input.boundingBox();
  const sidebarPosition = await sidebar.boundingBox();
  expect(sidebarPosition!.y).toBeGreaterThan(inputPosition!.y + inputPosition!.height);
  expect(await app.evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1);
  const analyze = app.getByRole('button', { name: '事项分析', exact: true });
  await expect(analyze.getByText('事项', { exact: true })).toBeHidden();
  await app.getByRole('button', { name: '输入用法' }).click();
  const guide = app.getByRole('region', { name: '输入语法' });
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
    { ...draft, kind: 'bug', title: developmentTitle },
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
    return palette.getByRole('option').filter({ hasText: title });
  };
  await openDaily();
  await expect(await openQuickJump(projectTitle)).toBeVisible();
  await page.keyboard.press('Escape');
  await page.getByRole('checkbox', { name: `完成 ${projectTitle}`, exact: true }).click();
  await expect.poll(async () => (await readSession(request, sessionId))?.archivedAt).toEqual(expect.any(String));
  await expect(await openQuickJump(projectTitle)).toHaveCount(0);
  await page.keyboard.press('Escape');
  const completed = page.locator('.daily-done-today');
  await completed.locator('summary').click();
  await completed.getByRole('checkbox', { name: `取消完成 ${projectTitle}`, exact: true }).click();
  await expect.poll(async () => (await readSession(request, sessionId))?.archivedAt).toBeNull();
  await expect(await openQuickJump(projectTitle)).toBeVisible();
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: `打开会话 ${projectTitle}`, exact: true }).click();
  await expect(composer).toHaveValue('先汇总用户反馈，再看搜索行为。');
  await expect(panel).toHaveAttribute('data-session-id', sessionId!);

  await openDaily();
  const sidebar = page.getByRole('complementary', { name: '开发事项' });
  await expect(sidebar.getByRole('button', { name: '转任务', exact: true })).toBeVisible();
  await sidebar.getByRole('button', { name: '新建会话' }).click();
  const development = page.getByRole('region', { name: developmentTitle, exact: true });
  await expect(development.getByRole('textbox', { name: 'Multivac 草稿' })).toHaveValue(developmentTitle);
  await ensureWorkspaceRail(page);
  await expect(currentWorkspaceGroup(page)).toContainText('默认工作区');
  const developmentSessionId = await development.getAttribute('data-session-id');
  await openDaily();
  await sidebar.getByRole('button', { name: '转任务', exact: true }).click();
  const convert = page.getByRole('dialog', { name: '转成任务' });
  await convert.getByRole('button', { name: '项目：选择项目', exact: true }).click();
  await convert.getByRole('option', { name: '产品项目', exact: true }).click();
  await convert.getByRole('button', { name: '创建任务', exact: true }).click();
  await expect(convert).toBeHidden();
  await expect.poll(async () => (await readSession(request, developmentSessionId))?.archivedAt).toEqual(expect.any(String));
  const convertedResults = await openQuickJump(developmentTitle);
  await expect(convertedResults).toHaveCount(1);
  await expect(convertedResults).toHaveAccessibleName(`${developmentTitle} 任务`);
});

test('开发事项兼容已有记录，录入 dev 后可转成待启动的项目任务', async ({ page, request }, testInfo) => {
  await resetE2eState(request);
  const project = await request.post(`${api}/projects`, { data: { name: 'multivac' } });
  expect(project.ok()).toBeTruthy();
  const { projectId } = (await project.json()).workspace.project;
  const legacy = await request.post(`${api}/daily`, { data: {
    kind: 'create', commandId: crypto.randomUUID(), items: [{ ...draft, kind: 'bug', title: '历史记录', projectId }],
  } });
  expect(legacy.ok()).toBeTruthy();
  await page.goto('/');
  await openPanel(page, 'management');
  await page.getByRole('complementary', { name: '管理导航' }).getByRole('button', { name: '日常', exact: true }).click();
  const sidebar = page.getByRole('complementary', { name: '开发事项' });
  await expect(sidebar.getByText('历史记录', { exact: true })).toBeVisible();
  const input = page.getByRole('textbox', { name: '写下事项' });
  await input.fill('dev: 输入框支持粘贴截图');
  await input.press('Enter');
  const unassigned = sidebar.getByRole('region', { name: '未归属' });
  await expect(unassigned.getByText('输入框支持粘贴截图', { exact: true })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('daily-development.png') });
  await unassigned.getByRole('button', { name: '转任务', exact: true }).click();
  const convert = page.getByRole('dialog', { name: '转成任务' });
  await expect(convert.getByRole('button', { name: '创建任务' })).toBeDisabled();
  await convert.getByRole('button', { name: '项目：选择项目', exact: true }).click();
  await convert.getByRole('listbox', { name: '项目' }).getByRole('option', { name: 'multivac', exact: true }).click();
  await convert.getByRole('button', { name: '创建任务' }).click();
  await expect(unassigned).toBeHidden();
  const tasks = (await (await request.get(`${api}/tasks?projectId=${projectId}`)).json()).tasks;
  expect(tasks).toEqual([expect.objectContaining({ title: '输入框支持粘贴截图', status: 'idle', currentRunId: null })]);
});

const startCases = {
  started: '带附件启动',
  rejected: '拒绝后查看任务',
  'missing-image': '附件缺失时保留任务',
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
      kind: 'create', commandId: crypto.randomUUID(), items: [{ ...draft, kind: 'bug', title, projectId, images: [expectedImage] }],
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
    const sidebar = page.getByRole('complementary', { name: '开发事项' });
    await sidebar.getByRole('button', { name: '转任务', exact: true }).click();
    const convert = page.getByRole('dialog', { name: '转成任务' });
    await convert.getByRole('button', { name: '创建并启动', exact: true }).click();
    if (result === 'rejected' || result === 'missing-image') {
      await expect(convert.getByRole('alert')).toContainText('任务已创建，启动未确认。');
      await expect(convert.getByRole('alert')).toContainText(result === 'rejected' ? '当前无法启动任务。' : '图片附件未全部转入。');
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
    expect(startRequests).toBe(result === 'missing-image' ? 0 : 1);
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
  const { session: { sessionId } } = await post('/daily/session', { id: item.id, revision: item.revision });
  const complete = async (revision: number, completed: boolean) => {
    const { items: [changed] } = await post('/daily', { kind: 'complete', commandId: crypto.randomUUID(), id: item.id, revision, completed });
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
    const done = await complete(item.revision, true);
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
  test(`日常便签持久化、快捷键、失败恢复与并发冲突 (${layout})`, async ({ page, request }, testInfo) => {
    await resetE2eState(request);
    if (mobile) await page.setViewportSize({ width: 390, height: 844 });
    const date = dailyDate(new Date(), 'UTC');
    const post = (data: object) => request.post(`${api}/daily`, { data: { ...data, commandId: crypto.randomUUID() } });
    const seed = await post({ kind: 'create', items: [{ ...draft, date, title: '项目例会' }, { ...draft, date, title: '整理会议资料' }] });
    expect(seed.ok()).toBeTruthy();
    const { id } = (await seed.json()).items[0];
    const open = async () => {
      if (!mobile) await openPanel(page, 'management');
      const nav = mobile ? page.getByRole('navigation', { name: '手机导航' }) : page.getByRole('complementary', { name: '管理导航' });
      await nav.getByRole('button', { name: '日常', exact: true }).click();
    };
    const capture = async (state: string) => {
      await page.mouse.move(0, 0);
      await page.screenshot({ path: testInfo.outputPath(`${layout}-${state}.png`), animations: 'disabled' });
    };
    const button = page.getByRole('button', { name: '便签 项目例会' });
    const editor = page.getByRole('textbox', { name: '便签内容' });
    const save = page.getByRole('button', { name: '保存', exact: true });
    await page.goto('/');
    await open();
    await expect(button).toHaveAttribute('title', '添加便签');
    await capture('empty');
    await button.click();
    await expect(editor).toBeFocused();
    const memo = '讨论下周的发布计划\n确认负责人和时间节点';
    await editor.fill(memo);
    await capture('editing');
    await editor.press(mobile ? 'Control+Enter' : 'Meta+Enter');
    await expect(button).toHaveAttribute('title', memo);
    await expect(button).toBeFocused();
    await page.reload();
    await open();
    await expect(button).toHaveAttribute('title', memo);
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
    await page.route('**/api/daily', route => route.fulfill({ status: 500, json: { error: { message: '暂时无法保存' } } }), { times: 1 });
    await save.click();
    await expect(page.getByText('暂时无法保存')).toBeVisible();
    await expect(editor).toHaveValue('我的会议记录');
    await save.click();
    await expect(page.getByRole('alert').filter({ hasText: '便签已在别处更新' })).toContainText('同事补充了新的议题');
    await expect(editor).toHaveValue('我的会议记录');
    await capture('conflict');
    await page.getByRole('button', { name: mobile ? '采用最新' : '用我的覆盖' }).click();
    await expect(editor).toBeHidden();
    await button.click();
    await expect(editor).toHaveValue(mobile ? '同事补充了新的议题' : '我的会议记录');
    await page.getByRole('button', { name: '清空', exact: true }).click();
    await save.click();
    await expect(button).toHaveAttribute('title', '添加便签');
    await expect(button).not.toHaveClass(/has-memo/);

    const input = page.getByRole('textbox', { name: '写下事项' });
    await input.fill('dev: 优化图片预览');
    await input.press('Enter');
    const showDevelopment = async () => {
      if (mobile) await page.getByRole('navigation', { name: '日常视图' }).getByRole('button', { name: /^开发/ }).click();
    };
    await showDevelopment();
    const development = page.getByRole('complementary', { name: '开发事项' });
    const devButton = development.getByRole('button', { name: '便签 优化图片预览', exact: true });
    await devButton.click();
    await expect(editor).toBeFocused();
    const note = '支持左右切换图片，保留缩放比例。\n检查窄屏下的手势操作。';
    await editor.fill(note);
    await save.click();
    await expect(devButton).toHaveAccessibleDescription('已有便签');
    await page.reload();
    await open();
    await showDevelopment();
    await expect(devButton).toHaveAttribute('title', note);
    await devButton.click();
    await expect(editor).toHaveValue(note);
    await capture('development-memo');
    const prefix = '字'.repeat(119) + '📌';
    await editor.fill(prefix + '更多内容');
    await save.click();
    await expect(devButton).toHaveAttribute('title', prefix + '…');
    await devButton.click();
    await development.getByRole('button', { name: '清空', exact: true }).click();
    await save.click();
    await expect(devButton).toHaveAttribute('title', '添加便签');
    await expect(devButton).not.toHaveClass(/has-memo/);

    // 独立弹出面板支持上下分区：添加/勾选子项并与笔记一起持久化。
    await devButton.click();
    const addSubItem = page.getByRole('textbox', { name: '添加子项' });
    await addSubItem.fill('补齐窄屏手势');
    await addSubItem.press('Enter');
    await addSubItem.fill('检查缩放比例');
    await addSubItem.press('Enter');
    await page.getByRole('checkbox', { name: '完成子项 补齐窄屏手势' }).click();
    await editor.fill('优先验证移动端体验');
    await capture('checklist-and-notes');
    await save.click();
    await expect(devButton).toHaveAttribute('title', '- [x] 补齐窄屏手势\n- [ ] 检查缩放比例\n\n优先验证移动端体验');
    await devButton.click();
    await expect(page.getByRole('checkbox', { name: '取消完成子项 补齐窄屏手势' })).toBeChecked();
    await expect(page.getByRole('textbox', { name: '子项 2' })).toHaveValue('检查缩放比例');
    await expect(editor).toHaveValue('优先验证移动端体验');
    await editor.press('Escape');
  });
}
