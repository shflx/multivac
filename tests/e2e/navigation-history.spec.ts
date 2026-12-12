import { expect, test, type Page } from '@playwright/test';
import { fakeApiRoot, openModelSettings, openPanel, resetE2eState } from './test-state.js';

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
  await expect(back.locator('.history-tip')).toBeVisible();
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
  await openPanel(page, 'workspace');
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
  await expect(page.locator('.history-edge.back')).toBeVisible();
  await header.dispatchEvent('wheel', { deltaX: -60 });
  await expect(tasks(page)).toBeVisible();
  await header.evaluate(node => {
    for (const deltaX of [-130, -100]) node.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaX }));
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
