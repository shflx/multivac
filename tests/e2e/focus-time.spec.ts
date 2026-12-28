import { expect, test, type Locator, type Page } from '@playwright/test';
import type { FocusTimeStatistics } from '@multivac/contracts';
import { openPanel, resetE2eState } from './test-state.js';

const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
const MIDNIGHT = Date.parse('2026-12-28T00:00:00+08:00');
const NOW = MIDNIGHT + 16 * HOUR + 33 * MINUTE + 42_000;
type Segment = FocusTimeStatistics['daily'][number]['segments'][number];
type Plan = [Segment['phase'], number, number];

/** 今天 5 小时 20 分：专注 4 小时 15 分、调度 1 小时 5 分，当前专注已走 15 分。 */
const TODAY: Plan[] = [['focus', 8.5, 10], ['rest', 10, 10.1], ['harvest', 10.25, 10.75], ['focus', 10.75, 11.5], ['harvest', 13, 13.5], ['focus', 13.5, 15.25],
  ['harvest', 15.5, 15.5 + 5 / 60], ['rest', 15.6, 15.602]];
const workday: Plan[] = [['harvest', 9, 9.5], ['focus', 9.5, 11], ['rest', 11, 11.25], ['harvest', 14, 14.5], ['focus', 14.5, 16.5]];
const evening: Plan[] = [...workday, ['focus', 20, 24]];

function statistics(change: Partial<FocusTimeStatistics> = {}, plan: (offset: number) => Plan[] = () => []): FocusTimeStatistics {
  const daily = Array.from({ length: 30 }, (_, index) => {
    const offset = 29 - index, from = MIDNIGHT - offset * DAY;
    const segments = plan(offset).map(([phase, start, end]) => ({ phase, startedAt: Math.round(from + start * HOUR), endedAt: Math.round(from + end * HOUR) }));
    return { date: new Date(from + 8 * HOUR).toISOString().slice(0, 10), from, until: from + DAY, segments };
  });
  return { revision: 1, serverNow: NOW, trackingStartedAt: 0, timeZone: 'Asia/Shanghai', daily, running: null, ...change };
}
const busy = () => {
  const data = statistics({ running: { phase: 'focus', endsAt: NOW + 25 * MINUTE } }, offset => offset === 0 ? TODAY
    : [8, 15].includes(offset) ? [] : offset === 6 ? [['rest', 9, 9.5]] : offset === 4 ? evening : offset % 7 === 1 ? workday.slice(0, 2) : workday);
  data.daily.at(-1)!.segments.push({ phase: 'focus', startedAt: NOW - 15 * MINUTE, endedAt: NOW });
  return data;
};

/** 浏览器停在固定时刻，接口由 current 决定；返回已发出的读取次数。 */
async function openTime(page: Page, current: () => FocusTimeStatistics | 'fail'): Promise<{ reads: number }> {
  const seen = { reads: 0 };
  await page.clock.install({ time: NOW });
  await page.route('**/api/focus-cycle/statistics?**', route => {
    seen.reads++;
    const data = current();
    return data === 'fail' ? route.fulfill({ status: 500, json: { error: { code: 'INTERNAL_ERROR', message: '读取失败' } } }) : route.fulfill({ json: data });
  });
  await page.goto('/');
  await expect(page.getByRole('button', { name: '快捷键', exact: true })).toBeVisible();
  await openPanel(page, 'management');
  await page.getByRole('complementary', { name: '管理导航' }).getByRole('button', { name: '统计', exact: true }).click();
  return seen;
}
const metrics = (page: Page) => page.locator('.time-summary .usage-metric strong');
const bars = (page: Page) => page.getByRole('group', { name: '每日流动时间' }).getByRole('button');
const fits = (locator: Locator) => locator.evaluate(element => element.scrollWidth <= element.clientWidth);

test.use({ timezoneId: 'Asia/Shanghai', locale: 'zh-CN' });
test.beforeEach(async ({ request }) => { await resetE2eState(request); });

test('默认显示近 7 天，选日和键盘操作更新明细，悬停只提示，范围与用量独立', async ({ page }, info) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  const usage: string[] = [];
  page.on('request', sent => { if (sent.url().includes('/api/usage')) usage.push(sent.url()); });
  const seen = await openTime(page, busy);
  const detail = page.locator('.time-chart .usage-day-detail');

  // 日均 = (120 + 270 × 3 + 510) ÷ 5：今天的 320 分只进合计，仅有休息的一天不算。
  await expect(metrics(page)).toHaveText(['5小时20分', '4小时48分', '29小时20分', '1小时36分']);
  await expect(page.locator('.time-summary')).toContainText('按今天之前有流动时间的 5 天计算');
  await expect(page.locator('.time-summary')).toContainText('专注 4 小时 15 分 · 调度 1 小时 5 分');
  await expect(detail).toContainText('12月28日 周一 · 今天');
  await expect(page.locator('.time-strip-now')).toBeVisible();
  await page.screenshot({ path: info.outputPath('time-7d.png') });
  expect(usage).toEqual([]);

  await bars(page).nth(2).hover();
  await expect(page.getByRole('tooltip').filter({ hasText: '12月24日 周四 · 8 小时 30 分' })).toBeVisible();
  await expect(detail).toContainText('今天');
  await bars(page).nth(2).click();
  await expect(detail).toContainText('12月24日 周四');
  await expect(page.locator('.time-strip-now')).toHaveCount(0);
  await expect(page.locator('.time-strip-track').getByRole('button').last()).toHaveAccessibleName('20:00–24:00 · 专注 4 小时');
  await page.mouse.move(0, 0);
  await page.screenshot({ path: info.outputPath('time-past-day.png') });

  await page.keyboard.press('ArrowRight');
  await expect(detail).toContainText('12月25日');
  await expect(bars(page).nth(3)).toBeFocused();
  await page.keyboard.press('Home');
  await expect(detail).toContainText('12月22日 周二0 分');
  await page.keyboard.press('End');
  const strip = page.locator('.time-strip-track');
  await strip.getByRole('button').first().focus();
  for (let step = 0; step < 7; step++) await page.keyboard.press('ArrowRight');
  await expect(strip.getByRole('button', { name: /^15:36–15:36 · 休息 不足 1 分$/ })).toBeFocused();

  await page.getByRole('radio', { name: '近 30 天', exact: true }).click();
  await expect(bars(page)).toHaveCount(30);
  await bars(page).nth(14).click();
  await expect(detail).toContainText('12月13日 周日没有记录');
  await bars(page).last().click();
  await page.mouse.move(0, 0);
  await page.screenshot({ path: info.outputPath('time-30d.png') });

  // 页签用方向键切换；用量保持自己的范围，隐藏的一侧不请求。
  await page.getByRole('tab', { name: '时间', exact: true }).focus();
  await page.keyboard.press('ArrowRight');
  await expect(page.getByRole('tab', { name: '用量', exact: true })).toBeFocused();
  await expect(page.getByRole('radiogroup', { name: '用量统计范围' }).getByRole('radio', { name: '近 1 天' })).toBeChecked();
  await expect.poll(() => usage.length).toBeGreaterThan(0);
  const before = seen.reads;
  await page.clock.runFor(5_000);
  expect(seen.reads).toBe(before);
  await page.keyboard.press('ArrowLeft');
  await expect(page.getByRole('radio', { name: '近 30 天', exact: true })).toBeChecked();
  expect(errors).toEqual([]);
});

test('倒计时在本地推进并到点封顶，不按秒请求；跨日后重读', async ({ page }) => {
  let data = busy();
  const seen = await openTime(page, () => data);
  await expect(metrics(page).first()).toHaveText('5小时20分');
  const before = seen.reads;
  await page.clock.fastForward(10 * MINUTE);
  await expect(metrics(page).first()).toHaveText('5小时30分');
  await page.clock.fastForward(30 * MINUTE);
  await expect(metrics(page).first()).toHaveText('5小时45分');
  expect(seen.reads).toBe(before);

  data = statistics({ serverNow: MIDNIGHT + DAY + MINUTE });
  data.daily = [...data.daily.slice(1), { date: '2026-12-29', from: MIDNIGHT + DAY, until: MIDNIGHT + 2 * DAY, segments: [] }];
  await page.clock.fastForward(8 * HOUR);
  await expect(page.locator('.usage-day-detail').first()).toContainText('12月29日 周二 · 今天今天还没有记录');
});

test('首次失败、更新失败、刚上线与上线前日期各有明确文案', async ({ page }, info) => {
  let current: FocusTimeStatistics | 'fail' = 'fail';
  await openTime(page, () => current);
  const error = page.locator('.usage-error');
  await expect(error).toContainText('流动时间读取失败，请重试');
  await page.screenshot({ path: info.outputPath('time-error.png') });

  current = statistics({ trackingStartedAt: NOW - MINUTE });
  await page.getByRole('button', { name: '重试', exact: true }).click();
  await expect(page.getByRole('heading', { name: '还没有流动时间' })).toBeVisible();
  await page.screenshot({ path: info.outputPath('time-fresh.png') });

  current = statistics({ trackingStartedAt: MIDNIGHT - 2 * DAY + 9 * HOUR }, offset => offset === 0 ? TODAY.slice(0, 1) : []);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(metrics(page)).toHaveText(['1小时30分', '—', '1小时30分', '0分']);
  await expect(page.locator('.time-summary')).toContainText('今天之前暂无流动时间');
  await expect(page.getByText('从 12月26日开始记录。选择日期查看当天时段。')).toBeVisible();
  await bars(page).nth(3).click();
  await expect(page.locator('.time-chart .usage-day-detail')).toContainText('尚未开始记录专注 —调度 —休息 —');
  await page.mouse.move(0, 0);
  await page.screenshot({ path: info.outputPath('time-partial.png') });

  current = 'fail';
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(error).toContainText('更新失败，显示上次读取的数据。');
  await expect(metrics(page).first()).toHaveText('1小时30分');
  await page.screenshot({ path: info.outputPath('time-stale.png') });
});

test('窄宽度下范围换行、摘要两列、刻度隔列，不横向溢出', async ({ page }, info) => {
  await openTime(page, busy);
  const usage = page.locator('.usage-page');
  await expect(metrics(page)).toHaveCount(4);
  await page.setViewportSize({ width: 900, height: 900 });
  expect(await fits(usage)).toBeTruthy();
  await page.screenshot({ path: info.outputPath('time-900.png') });
  // 桌面窄于断点会改用手机布局，这里只收窄内容区。
  await page.locator('.management-page[data-page="usage"]').evaluate(element => { element.style.maxWidth = '390px'; });
  const boxes = await Promise.all([0, 1, 2].map(async index => (await page.locator('.time-summary .usage-metric').nth(index).boundingBox())!));
  expect(boxes[0]!.y).toBeCloseTo(boxes[1]!.y, 0);
  expect(boxes[2]!.y).toBeGreaterThan(boxes[0]!.y);
  await expect(page.locator('.time-strip-axis .minor').first()).toBeHidden();
  expect(await fits(usage)).toBeTruthy();
  await page.screenshot({ path: info.outputPath('time-390.png') });
});

test('面板各状态的今日页脚', async ({ page, request }, info) => {
  await openTime(page, busy);
  const trigger = page.locator('.focus-cycle-button'), panel = page.getByRole('dialog', { name: '专注循环', exact: true });
  const shot = (name: string) => page.screenshot({ path: info.outputPath(`${name}.png`), animations: 'disabled', clip: { x: 1040, y: 0, width: 400, height: 260 } });
  await trigger.click();
  await panel.getByRole('button', { name: '专注', exact: true }).click();
  await expect(trigger).toHaveAccessibleName(/^专注 · 剩/);
  await expect(panel.locator('.focus-cycle-today')).toHaveText('今日5 小时 20 分');
  await page.mouse.move(0, 500);
  await shot('panel-counting');
  await panel.getByRole('button', { name: '调整时长', exact: true }).click();
  await shot('panel-editing');
  await page.keyboard.press('Escape');

  const clock = '**/api/focus-cycle';
  await page.route(clock, async route => {
    if (route.request().method() !== 'GET') return route.continue();
    const response = await route.fetch(), body = await response.json();
    await route.fulfill({ response, json: { ...body, serverNow: body.cycle.endsAt + 3 * MINUTE } });
  });
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect(panel.getByText('专注时间到', { exact: true })).toBeVisible();
  await shot('panel-due');
  await page.unroute(clock);
  await panel.getByRole('button', { name: '关闭循环', exact: true }).click();
  await expect(trigger).toHaveAccessibleName('专注循环已关闭');
  await shot('panel-off');

  await page.unroute('**/api/focus-cycle/statistics?**');
  await page.route('**/api/focus-cycle/statistics?**', route => route.abort());
  await page.reload();
  await trigger.click();
  await expect(panel.locator('.focus-cycle-today')).toHaveText('今日未读取');
  await shot('panel-unread');
  expect((await request.get('/api/focus-cycle')).ok()).toBeTruthy();
});
