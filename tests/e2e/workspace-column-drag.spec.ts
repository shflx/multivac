import { expect, test, type Locator, type Page } from '@playwright/test';
import type { WorkspaceScene } from '@multivac/contracts';
import { currentWorkspaceGroup, ensureWorkspaceRail, expectTurnSettled, fakeApiRoot, openPanel, resetE2eState, selectWorkspace, workspaceLayout } from './test-state.js';

const url = `${fakeApiRoot}/api/workspaces/default/scene`;
const scene = async (page: Page): Promise<WorkspaceScene> => (await page.request.get(url)).json();
const titles = (page: Page) => page.locator('.workspace-slot h2');
const slots = (page: Page) => page.locator('.workspace-slot');
const names = ['甲', '乙', '丙', '丁'];

async function enter(page: Page) {
  await page.goto('/');
  await expect(page.getByLabel('Multivac 草稿')).toBeEditable();
  await openPanel(page, 'workspace');
}

async function setup(page: Page, count: number) {
  await resetE2eState(page.request);
  const ids = names.map(() => crypto.randomUUID());
  for (const [i, title] of names.entries()) {
    expect((await page.request.post(`${fakeApiRoot}/api/sessions`, { data: { sessionId: ids[i], title } })).ok()).toBe(true);
  }
  const data = { ...(await scene(page)).scene, parallelCount: count, slots: ids.slice(0, count), focusedSessionId: ids[0], viewMode: 'parallel' };
  expect((await page.request.put(url, { data })).ok()).toBe(true);
  const saved = page.waitForResponse(response => response.url().endsWith('/default/scene') && response.request().method() === 'PUT');
  await enter(page);
  await saved;
  await expect(titles(page)).toHaveText(names.slice(0, count));
  return ids;
}

async function drag(page: Page, source: Locator, to: number) {
  await source.hover();
  await page.mouse.down();
  const box = (await slots(page).nth(to).boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + 160, { steps: 6 });
  await expect(slots(page).nth(to)).toHaveAttribute('data-drop-note', `放到第 ${to + 1} 栏`);
}

test('三栏交换保留原面板与草稿，只保存一个版本，刷新恢复', async ({ page }) => {
  await setup(page, 3);
  const draft = slots(page).first().getByLabel('Multivac 草稿');
  await draft.fill('换位保留草稿');
  const node = await draft.elementHandle();
  const before = await scene(page);
  await drag(page, slots(page).nth(2).locator('.slot-tag'), 0);
  await expect(slots(page).nth(2)).toHaveAttribute('data-drop-note', '「甲」将换到这里');
  await page.screenshot({ path: '.local/runs/column-drag/dragging.png' });
  await page.mouse.up();
  await expect(titles(page)).toHaveText(['丙', '乙', '甲']);
  await expect(slots(page).last().getByLabel('Multivac 草稿')).toHaveValue('换位保留草稿');
  expect(await node.evaluate(el => el.isConnected)).toBe(true);
  await expect(slots(page).first().locator('.conversation-panel')).toHaveClass(/active/);
  await expect.poll(async () => (await scene(page)).revision).toBe(before.revision + 1);
  await page.screenshot({ path: '.local/runs/column-drag/dropped.png' });
  await enter(page);
  await expect(titles(page)).toHaveText(['丙', '乙', '甲']);
});

test('四栏第三栏换到首栏，窄屏边缘自动横滚', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await setup(page, 4);
  await page.keyboard.press('ControlOrMeta+B');
  await expect(page.locator('.workspace-rail')).toBeVisible();
  await drag(page, titles(page).nth(2), 0);
  await page.mouse.up();
  await expect(titles(page)).toHaveText(['丙', '乙', '甲', '丁']);
  await page.setViewportSize({ width: 1024, height: 800 });
  const grid = page.locator('.workspace-panels.parallel');
  await titles(page).first().hover();
  await page.mouse.down();
  const box = (await grid.boundingBox())!;
  await page.mouse.move(box.x + box.width - 10, box.y + 100, { steps: 5 });
  await expect.poll(() => grid.evaluate(el => el.scrollLeft)).toBeGreaterThan(100);
  await page.mouse.up();
  await expect(titles(page)).toHaveText(['丁', '乙', '甲', '丙']);
});

test('两栏交换同步至另一窗口，不抢焦点', async ({ page, context }) => {
  await setup(page, 2);
  const other = await context.newPage();
  await enter(other);
  await expect(titles(other)).toHaveText(['甲', '乙']);
  const button = workspaceLayout(other).getByRole('button', { name: '聚焦当前会话' });
  await button.focus();
  await drag(page, titles(page).last(), 0);
  await page.mouse.up();
  await expect(titles(page)).toHaveText(['乙', '甲']);
  await expect(titles(other)).toHaveText(['乙', '甲']);
  await expect(button).toBeFocused();
});

test('Esc、拖出、原位与失焦不切当前栏或保存，远端更新取消拖动', async ({ page }) => {
  const ids = await setup(page, 2);
  const before = await scene(page);
  for (const action of ['escape', 'outside', 'self', 'blur']) {
    await drag(page, titles(page).last(), 0);
    if (action === 'escape') await page.keyboard.press('Escape');
    if (action === 'outside') await page.mouse.move(10, 10);
    if (action === 'self') await titles(page).last().hover({ force: true });
    if (action === 'blur') await page.evaluate(() => window.dispatchEvent(new Event('blur')));
    await page.mouse.up();
    await expect(titles(page)).toHaveText(['甲', '乙']);
    await expect(slots(page).first().locator('.conversation-panel')).toHaveClass(/active/);
  }
  await drag(page, titles(page).last(), 0);
  expect((await scene(page)).revision).toBe(before.revision);
  expect((await page.request.put(url, { data: { ...before.scene, slots: [ids[0], ids[2]] } })).ok()).toBe(true);
  await expect(page.locator('.column-ghost')).toHaveCount(0);
  await page.mouse.up();
  await expect(titles(page)).toHaveText(['甲', '丙']);
});

test('侧栏拖入第二栏：已显示则交换，未显示则替换', async ({ page }) => {
  await setup(page, 2);
  await ensureWorkspaceRail(page);
  for (const name of ['甲', '丙']) {
    await drag(page, currentWorkspaceGroup(page).getByRole('button', { name, exact: true }), 1);
    await page.mouse.up();
    await expect(titles(page)).toHaveText(['乙', name]);
    await expect(slots(page).last().locator('.conversation-panel')).toHaveClass(/active/);
  }
});

test('处理中换位沿用原会话，回复仍回到原面板', async ({ page, request }) => {
  const ids = await setup(page, 2);
  const panel = page.locator(`[data-session-id="${ids[0]}"].conversation-panel`);
  const node = await panel.elementHandle();
  const completion = `${fakeApiRoot}/api/__e2e/assistant/prompt-completion`;
  expect((await request.post(`${completion}/arm`)).ok()).toBe(true);
  const draft = panel.getByLabel('Multivac 草稿');
  await draft.fill('处理中换位');
  await draft.press('Enter');
  await expect(panel.getByRole('button', { name: '取消当前处理' })).toBeVisible();
  await drag(page, panel.locator('h2'), 1);
  await page.mouse.up();
  await expect(titles(page)).toHaveText(['乙', '甲']);
  await expect(panel.getByRole('button', { name: '取消当前处理' })).toBeVisible();
  expect((await request.post(`${completion}/release`)).ok()).toBe(true);
  await expectTurnSettled(panel);
  expect(await node.evaluate(el => el.isConnected)).toBe(true);
});

test('最近交换不改变所属工作区顺序', async ({ page }) => {
  await setup(page, 2);
  await selectWorkspace(page, '最近');
  await expect(titles(page)).toHaveCount(2);
  const before = await titles(page).allTextContents();
  await drag(page, titles(page).last(), 0);
  await page.mouse.up();
  await expect(titles(page)).toHaveText(before.reverse());
  await selectWorkspace(page, '默认工作区');
  await expect(titles(page)).toHaveText(['甲', '乙']);
});

for (const count of [2, 3]) {
  test(`${count} 栏换位保留各会话阅读位置和贴底状态`, async ({ page, request }) => {
    const ids = await setup(page, count);
    const views = ids.slice(0, count).map(id => page.locator(
      `.conversation-panel[data-session-id="${id}"] .message-scroll > .scroll-area-viewport`,
    ));
    const top = (view: Locator) => view.evaluate(el => el.scrollTop);
    const gap = (view: Locator) => view.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop);
    for (const [i, view] of views.entries()) {
      const data = {
        sessionId: ids[i], messageId: `assistant:${i}`, completed: true,
        delta: Array.from({ length: 65 }, (_, n) => `第 ${n} 段会话内容。`).join('\n\n'),
      };
      expect((await request.post(`${fakeApiRoot}/api/__e2e/assistant/events/body`, { data })).ok()).toBe(true);
      await expect.poll(() => top(view)).toBeGreaterThan(800);
      await expect.poll(() => gap(view)).toBeLessThan(2);
    }
    const readers = [views[0]!, views[count - 1]!] as const;
    for (const [i, view] of readers.entries()) {
      await view.hover();
      await page.mouse.wheel(0, i ? -640 : -320);
      await expect.poll(() => gap(view)).toBeGreaterThan(i ? 600 : 300);
    }
    const before = await Promise.all([top(readers[0]), top(readers[1])]);
    expect(Math.min(...before)).toBeGreaterThan(0);
    expect(Math.abs(before[0] - before[1])).toBeGreaterThan(100);

    async function checkPositions() {
      for (const [i, view] of readers.entries()) {
        expect(Math.abs(await top(view) - before[i]!)).toBeLessThan(3);
      }
      if (count === 3) await expect.poll(() => gap(views[1]!)).toBeLessThan(2);
    }
    await drag(page, titles(page).first(), count - 1);
    await page.mouse.up();
    await expect(titles(page)).toHaveText(names.slice(0, count).reverse());
    await checkPositions();

    await ensureWorkspaceRail(page);
    const group = currentWorkspaceGroup(page);
    await group.getByRole('button', { name: '甲', exact: true }).hover();
    await group.getByRole('button', { name: '更多「甲」' }).click();
    await page.getByRole('menuitem', { name: '放进第 1 栏' }).click();
    await expect(titles(page)).toHaveText(names.slice(0, count));
    await checkPositions();

    if (count === 3) {
      await drag(page, titles(page).nth(1), 2);
      await page.mouse.up();
      await expect(titles(page)).toHaveText(['甲', '丙', '乙']);
      await checkPositions();
    }
  });
}
