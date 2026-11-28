import { expect, test, type Locator } from '@playwright/test';
import { dailyDate, shiftDailyDate } from '@multivac/contracts';
import { fakeApiRoot, openPanel, resetE2eState } from './test-state.js';

async function paste(input: Locator, text: string) {
  await input.evaluate((element, text) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData('text/plain', text);
    element.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
  }, text);
}

const api = `${fakeApiRoot}/api`;
const draft = { kind: 'item', title: '需要延续的事项', date: null, time: null, deadline: null, important: false, projectId: null, source: null } as const;
test.use({ timezoneId: 'UTC' });

test('日常录入、微信预览、转换重试与跨日保留', async ({ page, request }) => {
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
    { ...draft, date: yesterday }, { ...draft, date: shiftDailyDate(today, 3), title: '体检', time: '09:00' },
  ] } });
  expect(seed.ok()).toBeTruthy();
  await page.goto('/');
  await openPanel(page, 'management');
  const openDaily = () => page.getByRole('complementary', { name: '管理导航' }).getByRole('button', { name: '日常', exact: true }).click();
  await openDaily();
  await expect(page.getByText('昨天留下', { exact: true })).toBeVisible();
  const input = page.getByRole('textbox', { name: '写下事项' });
  const tabs = page.getByRole('navigation', { name: '日常视图' });
  await input.fill('明天 10:30 和产品对齐 PRD ! #multivac');
  await expect(page.locator('.daily-entry mark')).toHaveCount(4);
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
  await input.fill('bug：未归属问题');
  await input.press('Enter');
  const sidebar = page.getByRole('complementary', { name: 'bug 收集' });
  await sidebar.getByRole('button', { name: '选择项目' }).click();
  const convert = page.getByRole('dialog', { name: '转成任务' });
  await expect(convert.getByRole('button', { name: '创建任务' })).toBeDisabled();
  await convert.getByRole('button', { name: '取消' }).click();

  await tabs.getByRole('button', { name: /^之后/ }).click();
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
  await page.route('**/api/daily/preview', route => route.fulfill({ json: { items: [
    { ...draft, kind: 'bug', title: '分块复制时丢失空行', projectId: multivac, source: source(0) },
    { ...draft, kind: 'bug', title: '群图片未转发', projectId: wechat, source: source(1) },
    { ...draft, title: '评审会', date: tomorrow, time: '14:00', source: source(2) },
    { ...draft, title: '把 PRD 发给老王', date: tomorrow, deadline: { date: tomorrow, time: '14:00' }, important: true, source: source(3) },
  ] } }));
  await paste(input, chat);
  const preview = page.getByRole('dialog', { name: '从粘贴内容生成事项' });
  await expect(preview.getByText('拆分结果 · 4 条')).toBeVisible();
  await expect(preview.locator('mark')).toHaveCount(4);
  const before = await (await request.get(`${api}/daily?view=bugs`)).json();
  expect(before.total).toBe(1);
  await preview.getByLabel('来源').selectOption('微信');
  await preview.getByRole('checkbox', { name: '添加 群图片未转发' }).uncheck();
  await preview.getByRole('button', { name: '添加 3 条' }).click();
  await expect(preview).toBeHidden();
  await expect(sidebar.getByText('分块复制时丢失空行')).toBeVisible();
  await expect(sidebar.getByText('群图片未转发')).toHaveCount(0);
  await tabs.getByRole('button', { name: /^之后/ }).click();
  await expect(tomorrowGroup.getByRole('button', { name: '评审会', exact: true })).toBeVisible();
  await expect(tomorrowGroup.getByRole('button', { name: '14:00 前', exact: true })).toBeVisible();

  const commandIds: string[] = [];
  await page.route('**/api/daily/convert', async route => {
    commandIds.push(route.request().postDataJSON().commandId);
    if (commandIds.length === 1) {
      expect((await route.fetch()).ok()).toBeTruthy();
      await route.abort('failed');
    } else await route.continue();
  });
  await sidebar.getByRole('region', { name: 'multivac', exact: true }).getByRole('button', { name: '转成任务' }).click();
  await expect(convert.getByLabel('项目', { exact: true })).toHaveValue(multivac);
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
  expect(tasks[0].goal).toContain(quotes[0]);
  await tabs.getByRole('button', { name: '已完成', exact: true }).click();
  await page.getByRole('button', { name: /已转任务/ }).click();
  await expect(page.getByRole('main', { name: '任务' })).toBeVisible();
  await openDaily();
  await tabs.getByRole('button', { name: /^今天/ }).click();
  await expect(page.getByText('昨天留下', { exact: true })).toBeVisible();

  await page.unroute('**/api/daily/preview');
  await paste(input, '测试员 12:00\n模型故障保留的文字');
  await expect(preview.getByRole('alert')).toContainText('全局默认模型不可用');
  await preview.getByRole('button', { name: '按行添加' }).click();
  await preview.getByRole('checkbox', { name: /添加 测试员/ }).uncheck();
  await preview.getByRole('button', { name: '添加 1 条' }).click();
  await expect(page.getByRole('button', { name: '模型故障保留的文字', exact: true })).toBeVisible();

  // 服务器使用真实的今天。让页面时钟从昨天越过午夜，验证它主动重查且刷新分隔线。
  await page.clock.setFixedTime(new Date(`${yesterday}T23:59:59Z`));
  await expect(page.locator('.daily-now')).toHaveText('现在 23:59');
  const refreshed = page.waitForResponse(response => response.url().includes('/api/daily?view=today') && response.ok());
  await page.clock.setFixedTime(new Date(`${today}T00:00:02Z`));
  await refreshed;
  await expect(page.locator('.daily-now')).toHaveText('现在 00:00');
  await expect(page.getByText('昨天留下', { exact: true })).toBeVisible();
});
