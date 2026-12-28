import { expect, test, type Page } from '@playwright/test';
import { fakeApiRoot, openModelSettings, openPanel, requestPanel, resetE2eState } from './test-state.js';

const home = (page: Page) => page.locator('.work-surface').first().getByLabel('Multivac 草稿');
const tasks = (page: Page) => page.getByRole('main', { name: '任务', exact: true });
const active = (page: Page) => page.locator('.workspace-page:visible .conversation-panel.active h2');
const palette = (page: Page) => page.getByRole('dialog', { name: '面板跳转' });
const historyButton = (page: Page, action: '返回' | '前进') => palette(page).getByRole('button', { name: new RegExp(`^${action}`) });

async function move(page: Page, forward = false) {
  const mac = await page.evaluate(() => /Mac/.test(navigator.platform));
  await page.keyboard.press(mac ? (forward ? 'Meta+]' : 'Meta+[') : (forward ? 'Alt+ArrowRight' : 'Alt+ArrowLeft'));
}

async function jump(page: Page, title: string) {
  await page.keyboard.press('ControlOrMeta+K');
  const dialog = page.getByRole('dialog', { name: '快速跳转' });
  await dialog.getByRole('combobox').fill(title);
  await dialog.getByRole('option').filter({ hasText: title }).first().click();
  await expect(active(page)).toHaveText(title);
}

async function expectFresh(page: Page) {
  await expect(home(page)).toBeEditable();
  await page.keyboard.press('ControlOrMeta+G');
  await expect(historyButton(page, '返回')).toBeDisabled();
  await expect(historyButton(page, '前进')).toBeDisabled();
  await page.keyboard.press('Escape');
}

test.beforeEach(async ({ request }) => { await resetE2eState(request); });

test('首页、工作区 A、任务、工作区 B 单跳往返；同工作区切换不截断，窗口和刷新隔离', async ({ page, request, context }) => {
  const project = await (await request.post(`${fakeApiRoot}/api/projects`, { data: { name: '工作区乙' } })).json();
  for (const data of [
    { sessionId: 'nav-a', title: '甲会话' },
    { sessionId: 'nav-a2', title: '甲第二会话' },
    { sessionId: 'nav-b', title: '乙会话', workspaceId: project.workspace.workspaceId },
  ]) expect((await request.post(`${fakeApiRoot}/api/sessions`, { data })).ok()).toBeTruthy();
  await page.goto('/');
  await expectFresh(page);
  await jump(page, '甲会话');
  await openPanel(page, 'management');
  await expect(tasks(page)).toBeVisible();
  await jump(page, '乙会话');
  await page.keyboard.press('ControlOrMeta+G');
  await page.keyboard.press('Tab');
  const back = historyButton(page, '返回');
  await expect(back).toBeFocused();
  await expect(back).toHaveAccessibleName(/返回到任务/);
  await expect(palette(page).locator('.nav-history-tip')).toContainText('返回任务');
  await page.keyboard.press('Enter');
  await expect(tasks(page)).toBeVisible();
  await move(page);
  await expect(active(page)).toHaveText('甲会话');
  await jump(page, '甲第二会话');
  await move(page);
  await expect(home(page)).toBeVisible();
  await move(page, true);
  await expect(active(page)).toHaveText('甲第二会话');
  await move(page, true);
  await expect(tasks(page)).toBeVisible();
  await move(page, true);
  await expect(active(page)).toHaveText('乙会话');
  const other = await context.newPage();
  await other.goto('/');
  await expectFresh(other);
  await other.close();
  await move(page);
  await expect(tasks(page)).toBeVisible();
  await page.getByRole('button', { name: '回到 Multivac', exact: true }).click();
  await expect(home(page)).toBeVisible();
  await page.keyboard.press('ControlOrMeta+G');
  await expect(historyButton(page, '前进')).toBeDisabled();
  await expect(historyButton(page, '返回')).toBeEnabled();
  await page.reload();
  await expectFresh(page);
});

test('导航提示在悬停结束后恢复键盘目标，失焦时保留悬停目标', async ({ page }) => {
  await page.goto('/');
  await expect(home(page)).toBeEditable();
  await openPanel(page, 'workspace');
  await expect(page.locator('.workspace-page')).toBeVisible();
  await openPanel(page, 'management');
  await expect(tasks(page)).toBeVisible();
  await move(page);
  await expect(page.locator('.workspace-page')).toBeVisible();
  await page.mouse.move(0, 0);
  await page.keyboard.press('ControlOrMeta+G');
  const back = historyButton(page, '返回');
  const forward = historyButton(page, '前进');
  const tip = palette(page).locator('.nav-history-tip:visible');
  await expect(forward).toBeEnabled();
  await page.keyboard.press('Tab');
  await expect(back).toBeFocused();
  await expect(tip).toContainText('返回Multivac 首页');
  await back.hover();
  await page.mouse.move(0, 0);
  expect(await back.evaluate(button => button.matches(':focus-visible'))).toBe(true);
  await expect(tip).toContainText('返回Multivac 首页');
  await forward.hover();
  await expect(tip).toContainText('前进任务');
  await page.mouse.move(0, 0);
  await expect(tip).toContainText('返回Multivac 首页');
  await back.hover();
  await page.keyboard.press('Shift+Tab');
  await expect(back).not.toBeFocused();
  await expect(tip).toContainText('返回Multivac 首页');
  await page.mouse.move(0, 0);
  await expect(tip).toHaveCount(0);
});

test('离开确认取消不移动；模态打开时侧键不能穿透', async ({ page }) => {
  await page.goto('/');
  await expect(home(page)).toBeEditable();
  await openModelSettings(page);
  await page.getByRole('button', { name: '编辑', exact: true }).click();
  const name = page.getByLabel('显示名称');
  await name.fill('保留编辑');
  await move(page);
  const confirm = page.getByRole('dialog', { name: '放弃未保存的更改？' });
  await expect(confirm).toBeVisible();
  await confirm.dispatchEvent('mousedown', { button: 3 });
  await confirm.getByRole('button', { name: '继续编辑' }).click();
  await expect(name).toHaveValue('保留编辑');
  await move(page);
  await confirm.getByRole('button', { name: '放弃并离开' }).click();
  await expect(tasks(page)).toBeVisible();
});

test('回放临时失败保留目标，稍后永久缺失跳过到首页', async ({ page }) => {
  await page.goto('/');
  await expect(home(page)).toBeEditable();
  await openPanel(page, 'workspace');
  await expect(page.locator('.workspace-page')).toBeVisible();
  await openPanel(page, 'management');
  await expect(tasks(page)).toBeVisible();
  const scene = '**/api/workspaces/default/scene';
  await page.route(scene, route => route.fulfill({ status: 503, json: {} }), { times: 1 });
  await move(page);
  await expect(page.locator('.shell-navigation-error')).toBeVisible();
  await expect(tasks(page)).toBeVisible();
  await page.route(scene, route => route.fulfill({ status: 404, json: { error: { code: 'NOT_FOUND', message: '工作区不存在。' } } }), { times: 1 });
  await move(page);
  await expect(home(page)).toBeVisible();
  await move(page, true);
  await expect(tasks(page)).toBeVisible();
});

test('慢工作区预读被新的前台导航取代，迟到结果不改变当前页或历史', async ({ page }) => {
  await page.goto('/');
  await expect(home(page)).toBeEditable();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const scene = '**/api/workspaces/default/scene';
  await page.route(scene, async route => { await gate; await route.continue(); }, { times: 1 });
  const started = page.waitForRequest(scene);
  await requestPanel(page, 'workspace');
  await started;
  await openPanel(page, 'management');
  await expect(tasks(page)).toBeVisible();
  const completed = page.waitForResponse(scene);
  release();
  await completed;
  await page.keyboard.press('ControlOrMeta+G');
  await expect(historyButton(page, '返回')).toHaveAccessibleName(/首页/);
  await page.keyboard.press('Escape');
  await expect(tasks(page)).toBeVisible();
});

test('回到工作区读取另一窗口刚切换的现场，不回放旧会话', async ({ page, context, request }) => {
  for (const data of [{ sessionId: 'sync-nav-a', title: '同步甲' }, { sessionId: 'sync-nav-b', title: '同步乙' }]) {
    expect((await request.post(`${fakeApiRoot}/api/sessions`, { data })).ok()).toBeTruthy();
  }
  const focused = async () => (await (await request.get(`${fakeApiRoot}/api/workspaces/default/scene`)).json()).scene.focusedSessionId;
  await page.goto('/');
  await expect(home(page)).toBeEditable();
  await jump(page, '同步甲');
  await expect.poll(focused).toBe('sync-nav-a');
  await openPanel(page, 'management');
  await expect(tasks(page)).toBeVisible();
  const other = await context.newPage();
  await other.goto('/');
  await expect(home(other)).toBeEditable();
  await jump(other, '同步乙');
  await expect.poll(focused).toBe('sync-nav-b');
  await page.locator('.shell-header').dispatchEvent('mousedown', { button: 3 });
  await expect(active(page)).toHaveText('同步乙');
  await page.locator('.shell-header').dispatchEvent('mousedown', { button: 4 });
  await expect(tasks(page)).toBeVisible();
  await other.close();
});

test('Mac 水平手势保护编辑区，显示边缘提示并吞掉同一次手势惯性', async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(navigator, 'platform', { value: 'MacIntel' }));
  await page.goto('/');
  await expect(home(page)).toBeEditable();
  await openPanel(page, 'management');
  await expect(tasks(page)).toBeVisible();
  await page.getByRole('complementary', { name: '管理导航' }).getByRole('button', { name: '模型', exact: true }).click();
  await page.getByRole('button', { name: '编辑', exact: true }).click();
  await page.getByLabel('显示名称').dispatchEvent('wheel', { deltaX: -130 });
  await expect(page.getByLabel('显示名称')).toBeVisible();
  // WheelEvent 没有结束阶段，等待上一串手势静默。
  await page.waitForTimeout(300);
  const header = page.locator('.shell-header');
  await header.dispatchEvent('wheel', { deltaX: -48 });
  await expect(page.locator('.history-edge[data-state="track"][data-direction="back"]')).toBeVisible();
  await header.dispatchEvent('wheel', { deltaX: -60 });
  await expect(tasks(page)).toBeVisible();
  await header.evaluate(node => {
    for (const deltaX of [-130, -100, -20, -40, -60]) node.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaX }));
  });
  await expect(tasks(page)).toBeVisible();
  await page.keyboard.press('ControlOrMeta+G');
  await expect(historyButton(page, '返回')).toHaveAccessibleName(/首页/);
});

for (const platform of ['MacIntel', 'Win32']) {
  test(`${platform} 终端和代码编辑器自行处理导航快捷键`, async ({ page }) => {
    await page.addInitScript(value => Object.defineProperty(navigator, 'platform', { value }), platform);
    await page.goto('/');
    await expect(home(page)).toBeEditable();
    await openPanel(page, 'management');
    await expect(tasks(page)).toBeVisible();
    for (const className of ['xterm', 'cm-editor', 'monaco-editor']) {
      const allowed = await page.evaluate(name => {
        const host = document.createElement('div');
        host.className = name;
        const input = host.appendChild(document.createElement('textarea'));
        document.body.append(host);
        const mac = /Mac/.test(navigator.platform);
        const result = input.dispatchEvent(new KeyboardEvent('keydown', {
          key: mac ? '[' : 'ArrowLeft', altKey: !mac, metaKey: mac, bubbles: true, cancelable: true,
        }));
        host.remove();
        return result;
      }, className);
      expect(allowed).toBe(true);
    }
    await move(page);
    await expect(home(page)).toBeVisible();
  });
}

test('⌘G 历史按钮与原型方案 A 一致：位置、分隔、禁用色、浅色提示、居中限界、长名省略与焦点', async ({ page, request }) => {
  const longName = 'multivac-desktop-electron-shell-refactor';
  const project = await (await request.post(`${fakeApiRoot}/api/projects`, { data: { name: longName } })).json();
  expect((await request.post(`${fakeApiRoot}/api/sessions`, { data: { sessionId: 'nav-long', title: '长名会话', workspaceId: project.workspace.workspaceId } })).ok()).toBeTruthy();
  await page.goto('/');
  await expect(home(page)).toBeEditable();

  // 无历史：两枚图标按钮禁用为浅灰，依次排在 ⌘G 键帽之前，中间一条 1×16 的竖分隔。
  await page.keyboard.press('ControlOrMeta+G');
  const search = palette(page).locator('.palette-search');
  const layout = await search.evaluate(node => {
    const box = (selector: string) => node.querySelector(selector)!.getBoundingClientRect();
    const [back, forward] = [...node.querySelectorAll<HTMLElement>('.nav-history-button')];
    const sep = box('.nav-history-sep');
    const cycle = box('.panel-switcher-cycle');
    return {
      order: [...node.children].map(child => child.getAttribute('class')),
      buttons: [back!, forward!].map(b => [b.offsetWidth, b.offsetHeight, b.querySelector('svg')!.getBoundingClientRect().width]),
      color: getComputedStyle(back!).color,
      sep: [sep.width, sep.height, Math.round(cycle.left - sep.right), Math.round(sep.left - forward!.getBoundingClientRect().right)],
      centered: Math.abs((sep.top + sep.bottom) / 2 - (cycle.top + cycle.bottom) / 2) < 1,
    };
  });
  expect(layout.order.slice(-2)).toEqual(['nav-history', 'panel-switcher-cycle']);
  expect(layout.buttons).toEqual([[26, 26, 15], [26, 26, 15]]);
  expect(layout.color).toBe('rgb(210, 216, 221)');
  expect(layout.sep).toEqual([1, 16, 16, 6]);
  expect(layout.centered).toBe(true);
  await page.keyboard.press('Escape');

  // 历史：长名工作区 → 首页 → 任务，退回首页后返回指向长名工作区、前进指向任务。
  await jump(page, '长名会话');
  await openPanel(page, 'home');
  await openPanel(page, 'management');
  await expect(tasks(page)).toBeVisible();
  await move(page);
  await expect(home(page)).toBeVisible();
  await page.keyboard.press('ControlOrMeta+G');
  const back = historyButton(page, '返回');
  const tip = palette(page).locator('.nav-history-tip');
  await expect(back).toHaveAccessibleName(`返回到工作区 · ${longName}（${await page.evaluate(() => /Mac/.test(navigator.platform)) ? '⌘[' : 'Alt+←'}）`);
  await expect(tip).toHaveCount(0);

  // 悬停：浅底、细边框、阴影的提示浮在按钮上方 8px，长名省略且不超出面板两侧。
  await back.hover();
  await expect(tip).toBeVisible();
  await expect(tip.locator('kbd')).toHaveCount(2);
  const hover = await tip.evaluate(node => {
    const style = getComputedStyle(node);
    const name = node.querySelector<HTMLElement>('.nav-history-tip-name')!;
    const t = node.getBoundingClientRect();
    const p = node.closest('.palette')!.getBoundingClientRect();
    const b = document.querySelector('.nav-history-button')!.getBoundingClientRect();
    return {
      surface: style.backgroundColor === getComputedStyle(node.closest('.palette')!).backgroundColor,
      border: style.borderTopWidth, shadow: style.boxShadow !== 'none',
      ellipsis: getComputedStyle(name).textOverflow === 'ellipsis' && name.scrollWidth > name.clientWidth,
      width: t.width, above: b.top - t.bottom >= 6 && b.top - t.bottom <= 9, inside: t.left >= p.left + 6 && t.right <= p.right - 6,
    };
  });
  expect(hover).toEqual({ surface: true, border: '1px', shadow: true, ellipsis: true, width: 320, above: true, inside: true });
  await expect(back).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');

  // 键盘聚焦前进：2px 焦点环，提示相对按钮水平居中。
  await page.mouse.move(0, 0);
  await expect(tip).toHaveCount(0);
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  const forward = historyButton(page, '前进');
  await expect(forward).toBeFocused();
  await expect(forward).toHaveCSS('outline-width', '2px');
  await expect(tip).toContainText('前进任务');
  const [t, f] = [(await tip.boundingBox())!, (await forward.boundingBox())!];
  expect(Math.abs(t.x + t.width / 2 - (f.x + f.width / 2))).toBeLessThan(1);

  // 输入筛选后清空按钮取代 ⌘G 键帽，历史按钮仍在其前。
  await palette(page).getByRole('combobox').fill('模型');
  const order = await search.evaluate(node => [...node.children].map(child => child.getAttribute('aria-label') ?? child.getAttribute('class')));
  expect(order.slice(-2)).toEqual(['nav-history', '清空筛选']);
});
