import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import type { FocusCycle, FocusWriteResult } from '@multivac/contracts';
import { ensureWorkspaceRail, fakeApiRoot, openPanel, resetE2eState, setWorkspaceMode, startTerminal } from './test-state.js';

type Control = { action: 'enter'; phase: 'harvest' | 'focus' | 'rest' } | { action: 'extend' | 'enable' | 'disable' }
  | { action: 'setMinutes'; phase: 'harvest' | 'focus' | 'rest'; minutes: number };

const MINUTE = 60_000;
const trigger = (page: Page) => page.locator('.focus-cycle-button');
const panel = (page: Page) => page.getByRole('dialog', { name: '专注循环', exact: true });
const timer = (page: Page) => panel(page).getByRole('timer', { name: '剩余时间' });
const inbox = (page: Page, count: number) => page.getByRole('button', { name: `Inbox，${count} 项待处理`, exact: true });
const drawer = (page: Page) => page.getByRole('dialog', { name: 'Inbox', exact: true });
const pull = (page: Page) => page.getByRole('button', { name: '拉取新内容', exact: true });

async function readCycle(request: APIRequestContext): Promise<{ cycle: FocusCycle; serverNow: number }> {
  return (await request.get(`${fakeApiRoot}/api/focus-cycle`)).json();
}

/** 当前阶段的结束时间；已关闭时没有。 */
async function endsAt(request: APIRequestContext): Promise<number> {
  const { cycle } = await readCycle(request);
  if (cycle.phase === 'off') throw new Error('循环已关闭');
  return cycle.endsAt;
}

/** 等同另一个窗口的操作：直接写服务端，被测页面只能经事件得知。 */
async function control(request: APIRequestContext, action: Control): Promise<FocusWriteResult> {
  const { cycle } = await readCycle(request);
  const response = await request.post(`${fakeApiRoot}/api/focus-cycle`, { headers: { origin: fakeApiRoot }, data: { revision: cycle.revision, ...action } });
  expect(response.ok()).toBeTruthy();
  return response.json();
}

async function ask(request: APIRequestContext, question: string): Promise<{ taskId: string; requestId: string }> {
  const commandId = crypto.randomUUID();
  const { task } = await (await request.post(`${fakeApiRoot}/api/tasks`, { data: { commandId, title: `来源：${question}`, goal: '核对资料' } })).json();
  const asked = await request.post(`${fakeApiRoot}/api/tasks/${task.taskId}/requests`, { data: { commandId: `${commandId}-ask`, question } });
  expect(asked.ok()).toBeTruthy();
  return { taskId: task.taskId, requestId: (await asked.json()).request.requestId };
}

async function openCycle(page: Page): Promise<void> {
  await trigger(page).click();
  await expect(panel(page)).toBeVisible();
}

/** 计时每秒变化，只核对落在预期分钟附近。 */
async function expectRemaining(page: Page, minutes: number): Promise<void> {
  await expect.poll(async () => {
    const [min, sec] = (await timer(page).textContent())!.split(':').map(Number);
    return Math.abs(min! * 60 + sec! - minutes * 60);
  }).toBeLessThanOrEqual(15);
}

test.beforeEach(async ({ request }) => { await resetE2eState(request); });

test('首次启动从调度开始倒计时，面板切换阶段，键盘可打开和关闭', async ({ page }, info) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto('/');
  await expect(trigger(page)).toHaveAccessibleName(/^调度 · 剩 (9|10) 分钟$/);
  await trigger(page).press('Enter');
  await expect(panel(page)).toBeFocused();
  await expectRemaining(page, 10);
  const first = await timer(page).textContent();
  await expect(timer(page)).not.toHaveText(first!);
  await expect(panel(page).getByRole('button', { name: '调度', exact: true })).toHaveAttribute('aria-current', 'step');
  await page.screenshot({ path: info.outputPath('harvest.png'), animations: 'disabled' });

  // 外圈随已过时间填充：刚开始时几乎为空。
  expect(await page.locator('.focus-cycle-ring .bar').evaluate(bar => parseFloat(getComputedStyle(bar).strokeDashoffset) / parseFloat(getComputedStyle(bar).strokeDasharray))).toBeGreaterThan(0.9);

  await panel(page).getByRole('button', { name: '专注', exact: true }).click();
  await expect(trigger(page)).toHaveAccessibleName(/^专注 · 剩 (39|40) 分钟$/);
  await expectRemaining(page, 40);
  await page.screenshot({ path: info.outputPath('focus.png'), animations: 'disabled' });

  await panel(page).getByRole('button', { name: '休息', exact: true }).click();
  await expect(trigger(page)).toHaveAccessibleName(/^休息 · 剩 [45] 分钟$/);
  await page.screenshot({ path: info.outputPath('rest.png'), animations: 'disabled' });

  await page.keyboard.press('Escape');
  await expect(panel(page)).toHaveCount(0);
  await expect(trigger(page)).toBeFocused();
  expect(errors).toEqual([]);
});

/** 把浏览器读到的服务端时刻拨到到点之后；服务端的到点与延长规则由服务端测试覆盖。 */
async function readPastDue(page: Page): Promise<() => Promise<void>> {
  const url = '**/api/focus-cycle';
  await page.route(url, async route => {
    if (route.request().method() !== 'GET') return route.continue();
    const response = await route.fetch();
    const clock = await response.json();
    await route.fulfill({ response, json: { ...clock, serverNow: clock.cycle.endsAt + 3 * MINUTE } });
  });
  return () => page.unroute(url);
}
const rippling = (page: Page) => page.locator('.focus-cycle-ripples');

test('最后一分钟变为琥珀色；到点后停在专注并持续提示，点开后确认才开始休息', async ({ page, request }, info) => {
  test.setTimeout(100_000);
  await control(request, { action: 'setMinutes', phase: 'focus', minutes: 1 });
  await control(request, { action: 'enter', phase: 'focus' });
  await page.goto('/');
  await expect(trigger(page)).toHaveAttribute('data-ending', 'true');
  // 颜色用 5 秒渐变完成。
  const warn = await page.evaluate(() => {
    const probe = document.body.appendChild(document.createElement('i'));
    probe.style.color = 'var(--warn-bright)';
    const color = getComputedStyle(probe).color;
    probe.remove();
    return color;
  });
  await expect(trigger(page)).toHaveCSS('color', warn, { timeout: 8_000 });
  await page.screenshot({ path: info.outputPath('ending.png'), animations: 'disabled' });

  const focused = page.locator('textarea:visible').first();
  await focused.focus();
  await expect(trigger(page)).toHaveAccessibleName('专注时间到 · 刚刚到点', { timeout: 70_000 });
  await expect(rippling(page)).toHaveCount(1);
  await expect(panel(page)).toHaveCount(0);
  await expect(focused).toBeFocused();
  await expect(trigger(page)).not.toHaveAttribute('data-ending', 'true');
  await expect(page.locator('.run-indicator')).toBeHidden();
  await page.waitForTimeout(700);
  await page.screenshot({ path: info.outputPath('due-ripple.png') });
  // 停留超过一轮循环动画，波纹仍在，阶段不变。
  await page.waitForTimeout(6_000);
  expect(await rippling(page).evaluate(node => node.getAnimations({ subtree: true }).filter(item => item.playState === 'running').length)).toBe(1);
  expect((await readCycle(request)).cycle.phase).toBe('focus');

  await openCycle(page);
  await expect(rippling(page)).toHaveCount(0);
  await expect(panel(page).getByText('专注时间到', { exact: true })).toBeVisible();
  await page.waitForTimeout(700);
  await page.screenshot({ path: info.outputPath('due-panel.png') });
  await panel(page).getByRole('button', { name: '开始休息', exact: true }).click();
  await expect(panel(page)).toHaveCount(0);
  await expect(trigger(page)).toBeFocused();
  await expect(trigger(page)).toHaveAccessibleName(/^休息 · 剩 [45] 分钟$/);
});

test('到点后关掉面板不再闪，标记保留；延长继续当前阶段，三种到点各指向下一阶段', async ({ page, request }, info) => {
  await page.goto('/');
  for (const [phase, name, next] of [['focus', '专注', '休息'], ['rest', '休息', '调度'], ['harvest', '调度', '专注']] as const) {
    const restore = await readPastDue(page);
    await control(request, { action: 'enter', phase });
    await expect(trigger(page)).toHaveAccessibleName(`${name}时间到 · 已到点 3 分钟`);
    await expect(rippling(page)).toHaveCount(1);
    await openCycle(page);
    await expect(panel(page).getByRole('button', { name: `开始${next}`, exact: true })).toBeVisible();
    await page.screenshot({ path: info.outputPath(`due-${phase}.png`), animations: 'disabled' });
    await page.keyboard.press('Escape');
    await expect(panel(page)).toHaveCount(0);
    await expect(rippling(page)).toHaveCount(0);
    await expect(trigger(page)).toHaveAttribute('data-due', 'true');

    await openCycle(page);
    await restore();
    await panel(page).getByRole('button', { name: '+5 分钟', exact: true }).click();
    await expect(panel(page)).toHaveCount(0);
    await expect(trigger(page)).toHaveAccessibleName(new RegExp(`^${name} · 剩`));
  }
});

test('减少动态效果时到点只保留颜色和标记', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await readPastDue(page);
  await page.goto('/');
  await expect(trigger(page)).toHaveAttribute('data-due', 'true');
  const running = () => page.locator('.focus-cycle').evaluate(node => node.getAnimations({ subtree: true }).filter(item => item.playState === 'running').length);
  expect(await running()).toBe(0);
  await openCycle(page);
  expect(await running()).toBe(0);
});

test('减少动态效果时最后一分钟直接变色且没有呼吸动画', async ({ page, request }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await control(request, { action: 'setMinutes', phase: 'focus', minutes: 1 });
  await control(request, { action: 'enter', phase: 'focus' });
  await page.goto('/');
  await expect(trigger(page)).toHaveAttribute('data-ending', 'true');
  expect(await trigger(page).evaluate(element => element.getAnimations({ subtree: true }).filter(item => item.playState === 'running').length)).toBe(0);
});

test('连续延长累加且只影响本轮，时长修改从下一轮生效，无效输入恢复原值', async ({ page, request }, info) => {
  await control(request, { action: 'enter', phase: 'focus' });
  await page.goto('/');
  await openCycle(page);
  const before = await endsAt(request);
  const extend = panel(page).getByRole('button', { name: '+5 分钟', exact: true });
  await extend.click();
  await extend.click();
  await expect.poll(() => endsAt(request)).toBe(before + 10 * MINUTE);
  await expectRemaining(page, 50);

  await panel(page).getByRole('button', { name: '调整时长', exact: true }).click();
  await expect(panel(page).getByLabel('调度时长，分钟')).toBeFocused();
  await page.screenshot({ path: info.outputPath('settings.png'), animations: 'disabled' });
  const focus = panel(page).getByLabel('专注时长，分钟');
  for (const invalid of ['0', '181', '文字']) {
    await focus.fill(invalid);
    await focus.blur();
    await expect(focus).toHaveValue('40');
  }
  expect((await readCycle(request)).cycle.minutes.focus).toBe(40);
  await focus.fill('30');
  await focus.press('Enter');
  await expect.poll(async () => (await readCycle(request)).cycle.minutes.focus).toBe(30);
  expect(await endsAt(request)).toBe(before + 10 * MINUTE);
  await expectRemaining(page, 50);

  // Esc 先退出调整并放弃未保存的内容，再关闭面板。
  await panel(page).getByRole('button', { name: '调整时长', exact: true }).click();
  await focus.fill('25');
  await page.keyboard.press('Escape');
  await expect(focus).toHaveCount(0);
  await expect(panel(page)).toBeVisible();
  expect((await readCycle(request)).cycle.minutes.focus).toBe(30);

  // 延长只作用于上一轮，重新进入按新的设定时长开始。
  await panel(page).getByRole('button', { name: '专注', exact: true }).click();
  await expectRemaining(page, 30);
});

test('两个窗口同步阶段，旧状态上的操作不生效，刷新后保持', async ({ page, context, request }) => {
  await page.goto('/');
  const other = await context.newPage();
  await other.goto('/');
  await openCycle(page);
  await panel(page).getByRole('button', { name: '专注', exact: true }).click();
  await expect(trigger(other)).toHaveAccessibleName(/^专注 · 剩/);
  const { cycle } = await readCycle(request);
  const end = await endsAt(request);

  // 同一版本上的第二次操作被拒绝，不会连跳两步。
  const stale = await request.post(`${fakeApiRoot}/api/focus-cycle`, { headers: { origin: fakeApiRoot }, data: { revision: cycle.revision - 1, action: 'enter', phase: 'rest' } });
  expect(stale.status()).toBe(409);
  await other.reload();
  await expect(trigger(other)).toHaveAccessibleName(/^专注 · 剩/);
  expect(await endsAt(request)).toBe(end);
  await other.close();
});

test('调度中新事项只点亮拉取图标，拉取后进入列表，别处处理后立即减少', async ({ page, request }, info) => {
  await page.goto('/');
  await inbox(page, 0).click();
  await expect(pull(page)).toBeDisabled();
  await page.screenshot({ path: info.outputPath('pull-disabled.png'), animations: 'disabled' });
  const first = await ask(request, '采用哪份资料？');
  await expect(pull(page)).toBeEnabled();
  await expect(drawer(page).locator('.inbox-item')).toHaveCount(0);
  await expect(page.locator('.inbox-count')).toHaveCount(0);
  await page.screenshot({ path: info.outputPath('pull-enabled.png'), animations: 'disabled' });

  await pull(page).click();
  await expect(drawer(page).locator('.inbox-item')).toHaveCount(1);
  await expect(page.locator('.inbox-count')).toHaveText('1');
  await expect(page.locator('.inbox-count.fresh')).toHaveCount(0);
  await expect(drawer(page).getByText('新增 1 项', { exact: true })).toHaveCount(1);
  await expect(pull(page)).toBeDisabled();

  // 新事项等待拉取时，已在列表中的事项仍实时更新。
  await ask(request, '需要补充什么？');
  await expect(pull(page)).toBeEnabled();
  const { item } = await (await request.get(`${fakeApiRoot}/api/inbox/${first.requestId}`)).json();
  const { task } = await (await request.get(`${fakeApiRoot}/api/tasks/${first.taskId}`)).json();
  expect(item.status).toBe('pending');
  expect((await request.post(`${fakeApiRoot}/api/tasks/${first.taskId}/control`, { data: { commandId: 'cancel-first', revision: task.revision, action: 'cancel' } })).ok()).toBeTruthy();
  await expect(drawer(page).locator('.inbox-item')).toHaveCount(0);
  await expect(page.locator('.inbox-count')).toHaveCount(0);
  await expect(pull(page)).toBeEnabled();
});

test('管理页与手机列表提供同一拉取入口，数字一致，手机不显示循环', async ({ page, request }, info) => {
  await ask(request, '采用哪份资料？');
  await page.goto('/');
  await openPanel(page, 'management');
  const navigation = page.getByRole('complementary', { name: '管理导航' });
  await navigation.getByRole('button', { name: /^Inbox/ }).click();
  const management = page.getByRole('main', { name: 'Inbox', exact: true });
  await expect(management.getByRole('button', { name: '拉取新内容', exact: true })).toBeEnabled();
  await page.screenshot({ path: info.outputPath('management.png'), animations: 'disabled' });

  // 手机按远程身份读取：没有本机事件，靠自己的拉取和轮询更新。
  const phone = await page.context().newPage();
  await phone.setViewportSize({ width: 390, height: 844 });
  await phone.route('**/api/access', route => route.fulfill({ json: { kind: 'remote', authenticated: true, loginEnabled: true } }));
  await phone.goto('/');
  const tabs = phone.getByRole('navigation', { name: '手机导航' });
  await tabs.getByRole('button', { name: 'Inbox', exact: true }).click();
  await expect(trigger(phone)).toHaveCount(0);
  await expect(pull(phone)).toBeEnabled();
  await phone.screenshot({ path: info.outputPath('phone-enabled.png'), animations: 'disabled' });
  await pull(phone).click();
  await expect(phone.locator('.inbox-item')).toHaveCount(1);
  await expect(tabs.getByRole('button', { name: 'Inbox 1', exact: true })).toBeVisible();
  await expect(pull(phone)).toBeDisabled();
  await phone.screenshot({ path: info.outputPath('phone-list.png'), animations: 'disabled' });

  // 电脑随手机的拉取更新，三处数字一致。
  await expect(inbox(page, 1)).toBeVisible();
  await expect(navigation.getByRole('button', { name: 'Inbox 1', exact: true })).toBeVisible();
  await expect(management.locator('.inbox-item')).toHaveCount(1);
  await page.screenshot({ path: info.outputPath('management-list.png'), animations: 'disabled' });
  await phone.locator('.inbox-item').click();
  await expect(pull(phone)).toHaveCount(0);
  await phone.close();
});

test('专注中授权立即计数，会话未读与普通事项等到调度才出现', async ({ page, request }) => {
  const sessionId = 'focus-quiet-source';
  for (const [id, title] of [[sessionId, '后台来源会话'], ['focus-quiet-reader', '正在阅读的会话']]) {
    expect((await request.post(`${fakeApiRoot}/api/sessions`, { data: { sessionId: id, title } })).ok()).toBeTruthy();
  }
  await page.goto('/');
  await openPanel(page, 'workspace');
  await ensureWorkspaceRail(page);
  const rail = page.getByRole('complementary', { name: '工作区会话导航' });
  await rail.getByRole('button', { name: '正在阅读的会话', exact: true }).first().click();
  await control(request, { action: 'enter', phase: 'focus' });
  await expect(trigger(page)).toHaveAccessibleName(/^专注/);
  await expect(page.locator('.run-indicator')).toBeHidden();

  const turn = (text: string) => request.post(`${fakeApiRoot}/api/sessions/${sessionId}/turns`, { data: { commandId: crypto.randomUUID(), assistantSessionId: sessionId, text, contextRefs: [] } });
  expect((await turn('后台发起的处理')).ok()).toBeTruthy();
  await ask(request, '采用哪份资料？');
  const authorizing = turn('越界写入场景').catch(() => undefined);
  await expect(inbox(page, 1)).toBeVisible();
  await expect(page.locator('.inbox-count.fresh')).toBeVisible();
  const row = rail.locator(`[data-session-id="${sessionId}"]`).first();
  await expect(row.locator('.session-status-badge')).toHaveCount(0);
  await inbox(page, 1).click();
  await drawer(page).locator('.inbox-item').click();
  await drawer(page).getByRole('button', { name: '允许并继续', exact: true }).click();
  await authorizing;
  await expect(inbox(page, 0)).toHaveCount(1);
  await page.keyboard.press('Escape');

  await control(request, { action: 'enter', phase: 'harvest' });
  await expect(inbox(page, 1)).toBeVisible();
  await expect(page.locator('.inbox-count.fresh')).toHaveCount(0);
  await expect(row.getByRole('img', { name: '会话状态：未查看' })).toBeVisible();
  await expect(page.locator('.run-indicator')).toBeVisible();
});

test('有任务运行时切换阶段，顶栏相邻按钮位置不变', async ({ page, request }) => {
  expect((await request.post(`${fakeApiRoot}/api/sessions`, { data: { sessionId: 'focus-layout', title: '布局会话' } })).ok()).toBeTruthy();
  await page.goto('/');
  await openPanel(page, 'workspace');
  const indicator = page.locator('button.run-indicator');
  // 保留亚像素坐标，取整会漏掉半像素偏移。
  const positions = () => Promise.all(['.workspace-layout-switch', '.focus-cycle-button', '.shell-inbox']
    .map(selector => page.locator(selector).evaluate(element => element.getBoundingClientRect().x)));

  expect((await request.post(`${fakeApiRoot}/api/__e2e/assistant/prompt-completion/arm`)).ok()).toBeTruthy();
  try {
    const { task } = await (await request.post(`${fakeApiRoot}/api/tasks`, { data: { commandId: crypto.randomUUID(), title: '持续运行的任务', goal: '核对资料' } })).json();
    expect((await request.post(`${fakeApiRoot}/api/tasks/${task.taskId}/control`, { data: { commandId: crypto.randomUUID(), revision: task.revision, action: 'start' } })).ok()).toBeTruthy();
    await expect(indicator).toHaveClass(/\bok\b/);
    await expect(trigger(page)).toHaveAccessibleName(/^调度/);
    const before = await positions();

    for (const [phase, name] of [['focus', '专注'], ['rest', '休息'], ['harvest', '调度']] as const) {
      await control(request, { action: 'enter', phase });
      await expect(trigger(page)).toHaveAccessibleName(new RegExp(`^${name}`));
      await expect(indicator).toBeVisible({ visible: phase === 'harvest' });
      expect(await positions(), `${name}时的横坐标`).toEqual(before);
    }
  } finally {
    await request.post(`${fakeApiRoot}/api/__e2e/assistant/prompt-completion/release`);
  }
});

test('专注中隐藏终端铃铛，进入调度后显示', async ({ page, request }) => {
  test.skip(process.platform !== 'darwin' || process.arch !== 'arm64');
  expect((await request.post(`${fakeApiRoot}/api/sessions`, { data: { sessionId: 'bell-reader', title: '正在阅读的会话' } })).ok()).toBeTruthy();
  await page.goto('/');
  await openPanel(page, 'workspace');
  await ensureWorkspaceRail(page);
  const daily = page.locator('[data-workspace-id="default"]');
  await daily.getByRole('button', { name: '在「默认工作区」新建会话或终端' }).click();
  await page.getByRole('menuitem', { name: /^空白终端/ }).click();
  await startTerminal(page, '铃铛终端');
  const view = page.locator('.terminal-view');
  await expect(view).toHaveAttribute('data-connection', 'connected');
  await control(request, { action: 'enter', phase: 'focus' });
  await expect(trigger(page)).toHaveAccessibleName(/^专注/);
  await view.locator('textarea').focus();
  await page.keyboard.insertText("sleep 3; printf '\\a'");
  await page.keyboard.press('Enter');
  const rail = page.getByRole('complementary', { name: '工作区会话导航' });
  await rail.getByRole('button', { name: '正在阅读的会话', exact: true }).first().click();
  // 终端可见时会自动标为已读，聚焦会话让它离开画面。
  await setWorkspaceMode(page, 'focus');
  await expect(view).toBeHidden();
  const terminals = async () => (await (await request.post(`${fakeApiRoot}/api/terminals/list`, { headers: { origin: fakeApiRoot }, data: { workspaceId: 'default' } })).json()).terminals;
  await expect.poll(async () => (await terminals())[0]?.notificationCount, { timeout: 10_000 }).toBeGreaterThan(0);
  const bell = rail.locator('.rail-terminal-bell');
  await expect(bell).toHaveCount(0);
  await control(request, { action: 'enter', phase: 'harvest' });
  await expect(bell).toBeVisible();
});

test('关闭循环后积压立即出现、新事项实时到达，重启与刷新后保持关闭，可重新开启', async ({ page, request }, info) => {
  await ask(request, '积压的问题');
  await page.goto('/');
  await expect(inbox(page, 0)).toBeVisible();
  await openCycle(page);
  await panel(page).getByRole('button', { name: '关闭循环', exact: true }).click();
  await expect(trigger(page)).toHaveAccessibleName('专注循环已关闭');
  await expect(inbox(page, 1)).toBeVisible();
  await page.screenshot({ path: info.outputPath('off.png'), animations: 'disabled' });
  await ask(request, '实时到达的问题');
  await expect(inbox(page, 2)).toBeVisible();
  await inbox(page, 2).click();
  await expect(pull(page)).toBeDisabled();
  await page.keyboard.press('Escape');

  expect((await request.post(`${fakeApiRoot}/api/__e2e/restart`)).status()).toBe(202);
  // 先等旧进程退出，避免读到重启前的状态。
  await new Promise(resolve => setTimeout(resolve, 300));
  await expect.poll(async () => (await readCycle(request).catch(() => null))?.cycle.phase, { timeout: 15_000 }).toBe('off');
  await page.reload();
  await expect(trigger(page)).toHaveAccessibleName('专注循环已关闭');
  await openCycle(page);
  await panel(page).getByRole('button', { name: '开启', exact: true }).click();
  await expect(trigger(page)).toHaveAccessibleName(/^调度 · 剩/);
});

test('拉取失败保留原列表并显示原因，可重试', async ({ page, request }) => {
  await ask(request, '采用哪份资料？');
  await page.goto('/');
  await inbox(page, 0).click();
  await page.route('**/api/inbox/pull', route => route.fulfill({ status: 500, json: { error: '保存失败' } }));
  await pull(page).click();
  await expect(drawer(page).getByRole('alert')).toBeVisible();
  await expect(drawer(page).locator('.inbox-item')).toHaveCount(0);
  await page.unroute('**/api/inbox/pull');
  await expect(pull(page)).toBeEnabled();
  await pull(page).click();
  await expect(drawer(page).locator('.inbox-item')).toHaveCount(1);
  await expect(drawer(page).getByRole('alert')).toHaveCount(0);
});

test('页脚显示今日流动时间，整行直达统计；未提交的时长先保存', async ({ page, request }, info) => {
  await control(request, { action: 'enter', phase: 'focus' });
  await page.goto('/');
  const reads: string[] = [];
  page.on('request', sent => { if (sent.url().includes('/api/focus-cycle/statistics')) reads.push(sent.url()); });
  const today = panel(page).getByRole('button', { name: /^今日流动时间/ });
  await openCycle(page);
  await expect(today).toHaveAccessibleName('今日流动时间 0 分，查看统计');
  await expect(today).toHaveText('今日0 分');
  await page.waitForTimeout(3_000);
  expect(reads.length, '倒计时期间不按秒读取').toBeLessThanOrEqual(2);

  // 调整时长时页脚仍在面板最底部。
  await panel(page).getByRole('button', { name: '调整时长', exact: true }).click();
  const [outer, footer] = [(await panel(page).boundingBox())!, (await today.boundingBox())!];
  expect(outer.y + outer.height - footer.y - footer.height).toBeLessThanOrEqual(2);
  await panel(page).getByLabel('专注时长，分钟').fill('35');
  await today.click();
  await expect(panel(page)).toHaveCount(0);
  await expect(page.getByRole('tab', { name: '时间', exact: true })).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByRole('main', { name: '统计', exact: true })).toBeFocused();
  await expect.poll(async () => (await readCycle(request)).cycle.minutes.focus).toBe(35);

  // 已在用量页签时同样直达时间。
  await page.getByRole('tab', { name: '用量', exact: true }).click();
  await openCycle(page);
  await today.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('tab', { name: '时间', exact: true })).toHaveAttribute('aria-selected', 'true');

  await expect(panel(page)).toHaveCount(0);
  await openCycle(page);
  await panel(page).getByRole('button', { name: '关闭循环', exact: true }).click();
  await expect(trigger(page)).toHaveAccessibleName('专注循环已关闭');
  await expect(today).toHaveText('今日0 分');
  await page.screenshot({ path: info.outputPath('off-today.png'), animations: 'disabled' });
});

test('今日时间首读中显示占位，失败显示未读取，仍可进入统计重试', async ({ page }) => {
  let release: () => void = () => {};
  const gate = new Promise<void>(resolve => { release = resolve; });
  const url = '**/api/focus-cycle/statistics?**';
  await page.route(url, async route => { await gate; await route.fulfill({ status: 500, json: { error: { code: 'INTERNAL_ERROR', message: '读取失败' } } }); });
  await page.goto('/');
  await openCycle(page);
  const today = panel(page).locator('.focus-cycle-today');
  await expect(today).toHaveText('今日—');
  release();
  await expect(today).toHaveText('今日未读取');
  await expect(panel(page).getByRole('alert')).toHaveCount(0);
  await today.click();
  await expect(page.locator('.usage-error')).toContainText('流动时间读取失败，请重试');
  await page.unroute(url);
  await page.getByRole('button', { name: '重试', exact: true }).click();
  await expect(page.locator('.usage-error')).toHaveCount(0);
  await expect(page.locator('.time-summary')).toBeVisible();
});
