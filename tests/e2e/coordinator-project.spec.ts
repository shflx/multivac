import { expect, test, type Locator, type Page } from '@playwright/test';
import { COORDINATOR_PROJECT_PATH } from '@multivac/contracts';
import { fakeApiRoot, openModelSettings, openPanel, resetE2eState } from './test-state.js';

const addButton = (scope: Page | Locator) => scope.getByRole('button', { name: '添加图片或文件', exact: true });
const associationItem = (scope: Page | Locator) => scope.getByRole('menuitem', { name: /^关联项目/ });
const chip = (scope: Page | Locator) => scope.getByRole('group', { name: '关联项目', exact: true });
const chipButton = (scope: Page | Locator, name: string) => chip(scope).getByRole('button', { name: `关联项目：${name}`, exact: true });
const unlinkButton = (scope: Page | Locator, name: string) => chip(scope).getByRole('button', { name: `解除关联项目：${name}`, exact: true });

/** 胶囊显示当前项目，并说明新任务默认归入该项目。 */
async function expectCurrentProject(scope: Page | Locator, name: string) {
  const button = chipButton(scope, name);
  await expect(button).toHaveAttribute('aria-expanded', 'false');
  await expect(button).toHaveAccessibleDescription(`新任务默认归入「${name}」，点击切换项目`);
  await expect(unlinkButton(scope, name)).toBeVisible();
}

/** + 始终是普通加号，菜单内的「关联项目」显示当前状态。 */
async function expectAssociation(scope: Page | Locator, current?: string) {
  const button = addButton(scope);
  await button.click();
  await expect(associationItem(scope)).toHaveText(`关联项目${current ? `当前：${current}` : '未关联项目'}`);
  await associationItem(scope).press('Escape');
  await expect(button).toBeFocused();
  if (!current) await expect(chip(scope)).toHaveCount(0);
}

test('# 与 + 菜单关联项目，胶囊切换、独立解除并跨窗口同步', async ({ page, request, context }) => {
  await resetE2eState(request);
  for (const name of ['资料甲', '资料乙']) {
    expect((await request.post(`${fakeApiRoot}/api/projects`, { data: { name } })).status()).toBe(201);
  }
  await page.goto('/');
  await expect(chip(page)).toHaveCount(0);
  const draft = page.getByRole('textbox', { name: 'Multivac 草稿' });
  await draft.fill('一起处理资料');
  await draft.evaluate((element: HTMLTextAreaElement) => element.setSelectionRange(2, 2));
  await draft.press('#');
  const list = page.getByRole('listbox', { name: '项目' });
  await expect(list.getByRole('option')).toHaveCount(2);
  await page.keyboard.insertText('甲');
  await expect(list.getByRole('option', { name: '资料甲' })).toBeVisible();
  await draft.press('Enter');
  await expect(list).toHaveCount(0);
  await expect(draft).toHaveValue('一起处理资料');
  await expect(draft).toBeFocused();
  await expect(draft).toHaveJSProperty('selectionStart', 2);
  await expectCurrentProject(page, '资料甲');
  await expectAssociation(page, '资料甲');

  const other = await context.newPage();
  await other.goto('/');
  await expectCurrentProject(other, '资料甲');

  // 侧栏：经 + 菜单键盘路径打开同一个选择器并切换。
  await openModelSettings(page);
  await page.keyboard.press('ControlOrMeta+J');
  const sidebar = page.locator('.multivac-sidebar');
  await expectCurrentProject(sidebar, '资料甲');
  // 侧栏输入区较窄，胶囊只留图标，完整名称仍在可访问名称里。
  await expect(chip(sidebar).getByText('资料甲', { exact: true })).toBeHidden();
  await expect(sidebar.getByRole('textbox', { name: 'Multivac 草稿' })).toHaveValue('一起处理资料');
  await addButton(sidebar).press('Enter');
  await expect(sidebar.getByRole('menuitem', { name: /^添加图片/ })).toBeFocused();
  await page.keyboard.press('End');
  await expect(associationItem(sidebar)).toBeFocused();
  await page.keyboard.press('Enter');
  const search = sidebar.getByRole('textbox', { name: '搜索项目' });
  await expect(search).toBeFocused();
  await expect(sidebar.getByRole('option', { name: '资料甲' })).toHaveAttribute('aria-selected', 'true');
  await search.fill('乙');
  await sidebar.getByRole('option', { name: '资料乙' }).click();
  await expectCurrentProject(sidebar, '资料乙');
  await expectCurrentProject(other, '资料乙');

  // 首页：点胶囊打开同一选择器，再点胶囊收起；Esc 把焦点还给胶囊。
  await openPanel(page, 'home');
  await expectCurrentProject(page, '资料乙');
  const toggle = chipButton(page, '资料乙');
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await expect(page.getByRole('textbox', { name: '搜索项目' })).toBeFocused();
  await toggle.click();
  await expect(page.getByRole('listbox', { name: '项目' })).toHaveCount(0);
  await toggle.click();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('listbox', { name: '项目' })).toHaveCount(0);
  await expect(toggle).toBeFocused();
  await toggle.press('Enter');
  await page.getByRole('option', { name: '资料甲' }).click();
  await expectCurrentProject(page, '资料甲');
  await expectCurrentProject(other, '资料甲');
  await expect(draft).toHaveValue('一起处理资料');

  // 另一窗口用胶囊上的 × 独立解除，两边胶囊同时隐藏，草稿不变。
  await unlinkButton(other, '资料甲').click();
  await expect(chip(other)).toHaveCount(0);
  await expect(other.getByRole('textbox', { name: 'Multivac 草稿' })).toBeFocused();
  await expect(chip(page)).toHaveCount(0);
  await expectAssociation(page);
  await expect(draft).toHaveValue('一起处理资料');
});

test('解除关联等待期间防重复，失败时保留胶囊与错误反馈', async ({ page, request }) => {
  await resetE2eState(request);
  expect((await request.post(`${fakeApiRoot}/api/projects`, { data: { name: 'pp-playground' } })).status()).toBe(201);
  await page.goto('/');
  const draft = page.getByRole('textbox', { name: 'Multivac 草稿' });
  await draft.press('#');
  await page.getByRole('option', { name: 'pp-playground' }).click();
  await expectCurrentProject(page, 'pp-playground');

  let puts = 0;
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route(COORDINATOR_PROJECT_PATH, async route => {
    if (route.request().method() !== 'PUT') return route.continue();
    puts += 1;
    await held;
    return route.fulfill({ status: 500, json: {} });
  });
  const unlink = unlinkButton(page, 'pp-playground');
  await unlink.click();
  await expect(page.getByRole('status').filter({ hasText: '正在更新项目关联…' })).toBeVisible();
  await expect(unlink).toBeDisabled();
  await unlink.click({ force: true });
  release();
  await expect(page.getByRole('alert').filter({ hasText: '关联更改结果未确认' })).toBeVisible();
  expect(puts).toBe(1);
  await expectCurrentProject(page, 'pp-playground');
  await expect(unlink).toBeEnabled();
});

test('输入 # 后读取关联项目失败，可在原弹层重试并点击选项', async ({ page, request }) => {
  await resetE2eState(request);
  expect((await request.post(`${fakeApiRoot}/api/projects`, { data: { name: '重试项目' } })).status()).toBe(201);
  await page.goto('/');
  await expectAssociation(page);

  let failRead = true;
  let retries = 0;
  await page.route(COORDINATOR_PROJECT_PATH, route => {
    if (route.request().method() === 'GET') {
      if (failRead) return route.fulfill({ status: 500, json: {} });
      retries += 1;
    }
    return route.continue();
  });
  const draft = page.getByRole('textbox', { name: 'Multivac 草稿' });
  await draft.fill('重试时保留正文');
  await draft.press('#');
  const retry = page.getByRole('alert').filter({ hasText: '无法读取关联项目' }).getByRole('button', { name: '重试' });
  await expect(retry).toBeVisible();
  failRead = false;
  await retry.click();
  await expect.poll(() => retries).toBe(1);
  await expect(retry).toHaveCount(0);
  const item = page.getByRole('listbox', { name: '项目' }).getByRole('option', { name: '重试项目' });
  await expect(item).toBeVisible();
  await expect(draft).toBeFocused();
  expect(retries).toBe(1);
  await item.click();
  await expectCurrentProject(page, '重试项目');
  await expectAssociation(page, '重试项目');
  await expect(draft).toHaveValue('重试时保留正文');
});

test('窄屏胶囊退为图标，保留完整名称且不盖住其他按钮', async ({ page, request }, info) => {
  await resetE2eState(request);
  const name = '很长的共享项目名称用于窄屏显示验证';
  expect((await request.post(`${fakeApiRoot}/api/projects`, { data: { name } })).status()).toBe(201);
  await page.setViewportSize({ width: 320, height: 720 });
  await page.goto('/');
  const draft = page.getByRole('textbox', { name: 'Multivac 草稿' });
  await draft.fill('窄屏草稿');
  await draft.press('#');
  await expect(page.getByRole('option', { name, exact: true })).toBeEnabled();
  await draft.press('Enter');
  await expectCurrentProject(page, name);
  await expect(draft).toHaveValue('窄屏草稿');
  await expect(chip(page).getByText(name, { exact: true })).toBeHidden();

  const toolbar = page.locator('.composer-bar:visible');
  expect(await toolbar.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
  const send = page.getByRole('button', { name: '发送消息', exact: true });
  await expect(send).toBeEnabled();
  await expect(send).toBeInViewport({ ratio: 1 });
  // 从左到右依次排列：+、能力、项目胶囊、模型，彼此不重叠。
  const boxes = await Promise.all([
    addButton(page),
    toolbar.getByRole('button', { name: '能力：智能体、Skill、MCP', exact: true }),
    chip(page),
    toolbar.getByRole('button', { name: '当前会话模型与上下文', exact: true }),
  ].map(async item => (await item.boundingBox())!));
  for (let i = 1; i < boxes.length; i += 1) expect(boxes[i - 1]!.x + boxes[i - 1]!.width).toBeLessThanOrEqual(boxes[i]!.x);
  await page.locator('.assistant-composer:visible').screenshot({ path: info.outputPath('narrow-composer.png') });
  await expectAssociation(page, name);
});

test('关联项目不可用时，胶囊以警示提示并可重新选择或解除', async ({ page, request }) => {
  await resetE2eState(request);
  // 模拟服务端已有关联记录，但对应项目无法读取；这里只验证该状态的 UI。
  await page.route(COORDINATOR_PROJECT_PATH, route => route.request().method() === 'GET' ? route.fulfill({
    json: { revision: 1, project: { projectId: crypto.randomUUID(), status: 'unavailable' }, projects: [] },
  }) : route.continue());
  await page.goto('/');
  const toggle = chip(page).getByRole('button', { name: '关联项目不可用', exact: true });
  await expect(toggle).toHaveAccessibleDescription('关联的项目已不可用，点击重新选择或解除关联');
  await expect(toggle.getByText('项目不可用', { exact: true })).toBeVisible();
  await expect(chip(page).getByRole('button', { name: '解除不可用的关联项目', exact: true })).toBeEnabled();
  await toggle.click();
  await expect(page.getByRole('textbox', { name: '搜索项目' })).toBeFocused();
  await expect(page.getByRole('button', { name: '解除项目关联', exact: true })).toBeEnabled();
  await page.keyboard.press('Escape');
  await expect(toggle).toBeFocused();
  await addButton(page).click();
  await expect(associationItem(page)).toHaveText('关联项目关联项目已不可用');
});
