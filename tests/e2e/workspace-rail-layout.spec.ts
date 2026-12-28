import { expect, test, type APIRequestContext, type Locator } from '@playwright/test';
import { expectTooltip, fakeApiRoot, openPanel, resetE2eState, workspaceLayout } from './test-state.js';

/** 逐帧及每次 DOM 更新检查，不能只比较点击前后的最终位置。 */
async function monitorRailPosition(scroll: Locator, target: Locator): Promise<() => Promise<void>> {
  const row = (await target.elementHandle())!;
  const observation = await scroll.evaluateHandle((element, row) => {
    const top = element.scrollTop;
    const y = row.getBoundingClientRect().y;
    const changes: { sameContainer: boolean; connectedRow: boolean; top: number; y: number }[] = [];
    const sample = () => {
      const current = document.querySelector('.workspace-shell .rail-scroll');
      const next = { sameContainer: current === element, connectedRow: row.isConnected,
        top: current?.scrollTop ?? -1, y: row.getBoundingClientRect().y };
      if (!next.sameContainer || !next.connectedRow || Math.abs(next.top - top) > 0.5 || Math.abs(next.y - y) > 0.5) changes.push(next);
    };
    let frame = 0;
    const observeFrame = () => { sample(); frame = requestAnimationFrame(observeFrame); };
    frame = requestAnimationFrame(observeFrame);
    const observer = new MutationObserver(sample);
    observer.observe(element.closest('.workspace-page')!, { childList: true, subtree: true, attributes: true });
    element.addEventListener('scroll', sample);
    return {
      stop: () => {
        sample();
        cancelAnimationFrame(frame);
        observer.disconnect();
        element.removeEventListener('scroll', sample);
        return changes;
      },
    };
  }, row);
  return async () => {
    // 最后再观察两次绘制，覆盖输入区聚焦及其后续布局。
    const changes = await observation.evaluate(async (observation) => {
      await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      return observation.stop();
    });
    await observation.dispose();
    await row.dispose();
    expect(changes).toEqual([]);
  };
}

async function createProject(request: APIRequestContext, name: string): Promise<string> {
  const response = await request.post(`${fakeApiRoot}/api/projects`, { data: { name } });
  expect(response.status()).toBe(201);
  return (await response.json() as { project: { projectId: string } }).project.projectId;
}

test('侧栏按可读空间停靠或浮层，布局与开合偏好各自保持', async ({ page, request }) => {
  await resetE2eState(request);
  for (let n = 1; n <= 4; n++) expect((await request.post(`${fakeApiRoot}/api/sessions`, { data: { sessionId: `rail-${n}`, title: `阅读 ${n}` } })).ok()).toBe(true);
  await page.goto('/');
  await openPanel(page, 'workspace');
  const rail = page.getByRole('complementary', { name: '工作区会话导航' });
  const layout = workspaceLayout(page);
  await expect(rail).toBeVisible();
  await rail.locator('[data-workspace-id="default"] .rail-folder-open').click();
  await layout.getByRole('radio', { name: '并排 4 栏' }).click();
  await expect(page.locator('.workspace-rail-wrap.overlay')).toBeVisible();
  await expect(page.locator('.conversation-panel')).toHaveCount(4);
  await page.screenshot({ path: 'test-results/workspace-rail-overlay.png' });
  await rail.locator('[data-workspace-id="default"]').getByRole('button', { name: '阅读 1', exact: true }).click();
  await expect(rail).toBeHidden();
  await page.keyboard.press('ControlOrMeta+B');
  await expect(rail).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(rail).toBeHidden();
  // 侧栏隐藏时顶栏布局仍可用：聚焦后可读空间足够，侧栏回到停靠。
  await layout.getByRole('button', { name: '聚焦当前会话' }).click();
  await expect(layout.getByRole('button', { name: '聚焦当前会话' })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('.workspace-rail-wrap.overlay')).toHaveCount(0);
  await expect(rail).toBeVisible();
  await expect(page.locator('.conversation-panel')).toHaveCount(1);
  await page.keyboard.press('ControlOrMeta+B');
  await expect(rail).toBeHidden();
  await page.reload();
  await openPanel(page, 'workspace');
  await expect(rail).toBeHidden();
  await expect(page.locator('.conversation-panel')).toHaveCount(1);
  await page.keyboard.press('ControlOrMeta+B');
  await expect(rail).toBeVisible();
  await layout.getByRole('radio', { name: '并排 3 栏' }).click();
  await page.keyboard.press('ControlOrMeta+J');
  await expect(rail).toBeHidden();
  await page.keyboard.press('ControlOrMeta+B');
  await expect(page.locator('.workspace-rail-wrap.overlay')).toBeVisible();
  await page.locator('.conversation-panel').last().locator('h2').click();
  await expect(rail).toBeHidden();
});

test('顶栏布局：聚焦再按回到并排，数字切换栏数，只在普通工作区出现且不挤压全局操作', async ({ page, request }) => {
  await resetE2eState(request);
  for (let n = 1; n <= 3; n++) expect((await request.post(`${fakeApiRoot}/api/sessions`, { data: { sessionId: `toolbar-${n}`, title: `顶栏 ${n}` } })).ok()).toBe(true);
  await page.goto('/');
  const header = page.getByRole('banner');
  const layout = workspaceLayout(page);
  await expect(layout).toHaveCount(0);
  await openPanel(page, 'workspace');
  // 布局在运行状态与 Inbox 之前。
  const order = await header.locator('.shell-actions > *').evaluateAll((nodes) => nodes.map((node) => node.className));
  expect(order.findIndex((name) => name.includes('shell-layout-slot'))).toBeLessThan(order.findIndex((name) => name.includes('shell-inbox')));
  const focus = layout.getByRole('button', { name: '聚焦当前会话' });
  await expect(layout.getByRole('radio', { name: '并排 2 栏' })).toHaveText('2');
  await expect(layout.getByRole('radio', { name: '并排 2 栏' })).toHaveAttribute('aria-checked', 'true');
  await expect(page.locator('.conversation-panel')).toHaveCount(2);
  await focus.click();
  await expect(focus).toHaveAttribute('aria-pressed', 'true');
  await expect(layout.getByRole('radio', { checked: true })).toHaveCount(0);
  await expect(page.locator('.conversation-panel')).toHaveCount(1);
  await focus.click();
  await expect(focus).toHaveAttribute('aria-pressed', 'false');
  await expect(page.locator('.conversation-panel')).toHaveCount(2);
  await layout.getByRole('radio', { name: '并排 3 栏' }).click();
  await expect(page.locator('.conversation-panel')).toHaveCount(3);
  await page.screenshot({ path: 'test-results/workspace-toolbar.png' });

  // 窄窗口：布局与全局操作都保持完整尺寸，不被压缩。
  await page.setViewportSize({ width: 820, height: 700 });
  const widths = async () => header.locator('.workspace-layout-switch, .run-indicator, .focus-cycle-button, .shell-inbox, .shortcut-help-trigger').evaluateAll((nodes) =>
    nodes.map((node) => ({ width: node.getBoundingClientRect().width, scroll: node.scrollWidth, right: node.getBoundingClientRect().right })));
  for (const item of await widths()) {
    expect(item.scroll).toBeLessThanOrEqual(Math.ceil(item.width));
    expect(item.right).toBeLessThanOrEqual(820);
  }
  await page.screenshot({ path: 'test-results/workspace-toolbar-narrow.png' });
  await page.setViewportSize({ width: 1440, height: 900 });

  // 离开工作区（Multivac 首页）后顶栏不显示布局。
  await openPanel(page, 'home');
  await expect(layout).toHaveCount(0);
});

test('最近与项目互斥：左下纯图标切换，返回最后的项目，各自恢复现场、滚动与草稿', async ({ page, request }) => {
  await resetE2eState(request);
  const projectId = await createProject(request, '图标验收');
  expect((await request.post(`${fakeApiRoot}/api/sessions`, { data: { sessionId: 'scope-default', title: '默认的会话' } })).status()).toBe(201);
  for (const n of [1, 2]) expect((await request.post(`${fakeApiRoot}/api/sessions`, { data: { sessionId: `scope-project-${n}`, title: `项目会话 ${n}`, workspaceId: projectId } })).status()).toBe(201);
  await page.goto('/');
  await openPanel(page, 'workspace');
  const rail = page.getByRole('complementary', { name: '工作区会话导航' });
  const project = rail.locator(`[data-workspace-id="${projectId}"]`);
  const fallback = rail.locator('[data-workspace-id="default"]');

  // 项目默认都折叠；点整行只展开或折叠，不切换当前工作区。
  await expect(rail.locator('.rail-folder-open[aria-expanded="true"]')).toHaveCount(0);
  await expect(rail.locator('[data-workspace-id="recent"]')).toHaveCount(0);
  await project.getByRole('button', { name: '图标验收', exact: true }).click();
  await expect(project.locator('.rail-folder')).not.toHaveClass(/active/);
  await expect(project.locator('.rail-item')).toHaveCount(2);
  await expect(fallback.locator('.rail-item')).toHaveCount(0);
  // 再次点击可折叠，再点重新展开；点击其中的会话才切换到该项目工作区。
  await project.getByRole('button', { name: '图标验收', exact: true }).click();
  await expect(project.locator('.rail-item')).toHaveCount(0);
  await project.getByRole('button', { name: '图标验收', exact: true }).click();
  await expect(project.locator('.rail-item')).toHaveCount(2);
  await project.getByRole('button', { name: '项目会话 1', exact: true }).click();
  await expect(project.locator('.rail-folder')).toHaveClass(/active/);
  await workspaceLayout(page).getByRole('button', { name: '聚焦当前会话' }).click();
  await page.locator('.conversation-panel.active').getByLabel('Multivac 草稿').fill('切换后仍在');

  // 左下纯图标：项目视图中是时钟，去最近（跨项目平铺，标出所属项目，不可折叠）。
  const toRecent = rail.getByRole('button', { name: '切换到最近（跨项目）' });
  await expectTooltip(toRecent, '切换到最近（跨项目）');
  await expect(toRecent).toHaveText('');
  await toRecent.click();
  const recent = rail.locator('[data-workspace-id="recent"]');
  await expect(recent.getByRole('heading', { name: /最近/ })).toContainText('7 天');
  await expect(recent.locator('.rail-folder-open')).toHaveCount(0);
  await expect(rail.locator('.rail-group')).toHaveCount(1);
  await expect(rail.getByRole('button', { name: '新建项目' })).toHaveCount(0);
  await expect(recent.locator('.rail-item')).toHaveCount(3);
  await expect(recent.locator('[data-session-id="scope-default"] .rail-owner')).toHaveText('默认工作区');
  await expect(recent.locator('[data-session-id="scope-project-1"] .rail-owner')).toHaveText('图标验收');
  await recent.getByRole('button', { name: '默认的会话', exact: true }).click();
  await expect(page.locator('.conversation-panel.active h2')).toHaveText('默认的会话');
  await page.screenshot({ path: 'test-results/workspace-rail-recent.png' });

  // 最近中是文件夹，返回最后的项目：现场（聚焦）、草稿与展开状态原样恢复。
  const back = rail.getByRole('button', { name: '返回项目 图标验收' });
  await expectTooltip(back, '返回项目 图标验收');
  await back.click();
  await expect(project.locator('.rail-folder')).toHaveClass(/active/);
  await expect(workspaceLayout(page).getByRole('button', { name: '聚焦当前会话' })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('.conversation-panel.active h2')).toHaveText('项目会话 1');
  await expect(page.locator('.conversation-panel.active').getByLabel('Multivac 草稿')).toHaveValue('切换后仍在');
  await expect(project.locator('.rail-item')).toHaveCount(2);
  await page.screenshot({ path: 'test-results/workspace-rail-project.png' });

  // 刷新后仍记得展开与最后的项目；最近同样恢复自己的现场。
  await page.reload();
  await openPanel(page, 'workspace');
  await expect(project.locator('.rail-item')).toHaveCount(2);
  await toRecent.click();
  await expect(page.locator('.conversation-panel.active h2')).toHaveText('默认的会话');
  await page.reload();
  await openPanel(page, 'workspace');
  await expect(rail.getByRole('button', { name: '返回项目 图标验收' })).toBeVisible();

  // 记住的项目失效时回到默认工作区。
  await page.evaluate(() => localStorage.setItem('multivac.workspace.last-project', 'missing-project'));
  await page.reload();
  await openPanel(page, 'workspace');
  await rail.getByRole('button', { name: '返回项目 默认工作区' }).click();
  await expect(fallback.locator('.rail-folder')).toHaveClass(/active/);
});

test('关闭最近后隐藏切换，并回到最后的项目', async ({ page, request }) => {
  await resetE2eState(request);
  const projectId = await createProject(request, '关闭最近');
  expect((await request.post(`${fakeApiRoot}/api/sessions`, {
    data: { sessionId: 'recent-before-close', title: '项目中的会话', workspaceId: projectId },
  })).ok()).toBe(true);
  await page.goto('/');
  await openPanel(page, 'workspace');
  const rail = page.getByRole('complementary', { name: '工作区会话导航' });
  await rail.locator(`[data-workspace-id="${projectId}"]`).getByRole('button', { name: '关闭最近', exact: true }).click();
  await rail.getByRole('button', { name: '项目中的会话', exact: true }).click();
  await expect(rail.locator(`[data-workspace-id="${projectId}"] .rail-folder`)).toHaveClass(/active/);
  await rail.getByRole('button', { name: '切换到最近（跨项目）' }).click();
  await expect(rail.getByRole('button', { name: '返回项目 关闭最近' })).toBeVisible();
  expect((await request.patch(`${fakeApiRoot}/api/preferences`, { data: { recentDays: 0 } })).ok()).toBe(true);
  await expect(rail.locator(`[data-workspace-id="${projectId}"] .rail-folder`)).toHaveClass(/active/);
  await expect(rail.locator('.rail-scope-button')).toHaveCount(0);
  await expect(rail.getByRole('button', { name: /固定工作区侧栏|收起工作区侧栏/ })).toBeVisible();
});

for (const edge of ['顶部', '底部'] as const) {
  test(`点击侧边栏${edge}部分可见的会话时，导航保持原位`, async ({ page, request }) => {
    await resetE2eState(request);
    for (let n = 1; n <= 30; n++) {
      expect((await request.post(`${fakeApiRoot}/api/sessions`, {
        data: { sessionId: `rail-edge-${n}`, title: `边缘会话 ${n}` },
      })).ok()).toBe(true);
    }
    await page.goto('/');
    await openPanel(page, 'workspace');
    const rail = page.getByRole('complementary', { name: '工作区会话导航' });
    await workspaceLayout(page).getByRole('button', { name: '聚焦当前会话' }).click();
    await rail.getByRole('button', { name: '切换到最近（跨项目）' }).click();
    const recent = rail.locator('[data-workspace-id="recent"]');
    await recent.getByRole('button', { name: '边缘会话 30', exact: true }).click();
    await expect(recent.locator('.rail-folder')).toHaveClass(/active/);
    await expect(recent.locator('.rail-item')).toHaveCount(30);
    const scroll = rail.locator('.rail-scroll');
    const target = edge === '顶部' ? 28 : 5;
    const id = `rail-edge-${target}`;
    const position = await scroll.evaluate((element, { id, edge }) => {
      const target = element.querySelector<HTMLElement>(`.rail-group[data-workspace-id="recent"] [data-session-id="${id}"] .rail-session-open`)!;
      const viewport = element.getBoundingClientRect();
      const rect = target.getBoundingClientRect();
      element.scrollTop += edge === '顶部' ? rect.bottom - viewport.top - 12 : rect.top - viewport.bottom + 12;
      const actual = target.getBoundingClientRect();
      return { top: element.scrollTop, x: actual.left + actual.width / 2,
        y: edge === '顶部' ? viewport.top + 6 : viewport.bottom - 6 };
    }, { id, edge });
    await expect.poll(() => scroll.evaluate((element) => element.scrollTop)).toBe(position.top);
    const checkPosition = await monitorRailPosition(scroll, recent.locator(`[data-session-id="${id}"] .rail-session-open`));
    // 直接点当前可见的一小段，避免 locator.click 自带的滚入视口动作掩盖真实点击行为。
    await page.mouse.move(position.x, position.y);
    await page.mouse.down();
    // 按下时就保持行位置并交出焦点，不能等 click 后恢复滚动来掩盖闪跳。
    await expect(recent.locator(`[data-session-id="${id}"] .rail-session-open`)).toBeFocused();
    expect(await scroll.evaluate((element) => element.scrollTop)).toBe(position.top);
    await page.mouse.up();
    await expect(page.locator('.conversation-panel.active h2')).toHaveText(`边缘会话 ${target}`);
    await expect.poll(() => scroll.evaluate((element) => element.scrollTop)).toBe(position.top);
    await checkPosition();
  });
}

test('切换会话、项目与视图保持侧边导航的垂直阅读位置', async ({ page, request }) => {
  await resetE2eState(request);
  const projectId = await createProject(request, '滚动项目');
  expect((await request.post(`${fakeApiRoot}/api/sessions`, {
    data: { sessionId: 'rail-default', title: '默认位置' },
  })).ok()).toBe(true);
  for (let n = 1; n <= 30; n++) {
    expect((await request.post(`${fakeApiRoot}/api/sessions`, {
      data: { sessionId: `rail-scroll-${n}`, title: `滚动位置 ${n}`, workspaceId: projectId },
    })).ok()).toBe(true);
  }
  await page.goto('/');
  await openPanel(page, 'workspace');
  const rail = page.getByRole('complementary', { name: '工作区会话导航' });
  await expect(rail.getByRole('button', { name: '查看归档', includeHidden: true })).toHaveCount(0);
  const scroll = rail.locator('.rail-scroll');
  const own = rail.locator(`[data-workspace-id="${projectId}"]`);
  await own.getByRole('button', { name: '滚动项目', exact: true }).click();
  await expect(own.locator('.rail-item')).toHaveCount(30);
  await own.getByRole('button', { name: '滚动位置 1', exact: true }).click();
  await expect(own.locator('.rail-folder')).toHaveClass(/active/);
  await workspaceLayout(page).getByRole('button', { name: '聚焦当前会话' }).click();
  await scroll.evaluate((element) => { element.scrollTop = 200; });
  await expect.poll(() => scroll.evaluate((element) => element.scrollTop)).toBe(200);
  const target = own.getByRole('button', { name: '滚动位置 20', exact: true });
  await expect(target).toBeInViewport();
  const checkPosition = await monitorRailPosition(scroll, target);
  await target.click();
  await expect(page.locator('.conversation-panel.active h2')).toHaveText('滚动位置 20');
  await expect.poll(() => scroll.evaluate((element) => element.scrollTop)).toBe(200);
  await checkPosition();

  // 同一工作区的切换和会话草稿保存也保持导航位置。
  await own.getByRole('button', { name: '滚动位置 19', exact: true }).click();
  await expect(page.locator('.conversation-panel.active h2')).toHaveText('滚动位置 19');
  await page.locator('.conversation-panel.active').getByLabel('Multivac 草稿').fill('保留导航阅读位置');
  await expect.poll(() => scroll.evaluate((element) => element.scrollTop)).toBe(200);
  await page.keyboard.press('ControlOrMeta+B');
  await expect(rail).toBeHidden();
  await page.keyboard.press('ControlOrMeta+B');
  await expect(rail).toBeVisible();
  await expect.poll(() => scroll.evaluate((element) => element.scrollTop)).toBe(200);

  // 展开目录后，点击其中的会话才会切换工作区。先让目标完整可见，排除浏览器自动滚动。
  const fallback = rail.locator('[data-workspace-id="default"]');
  await fallback.getByRole('button', { name: '默认工作区', exact: true }).click();
  const other = fallback.getByRole('button', { name: '默认位置', exact: true });
  await other.scrollIntoViewIfNeeded();
  const projectTop = await scroll.evaluate((element) => element.scrollTop);
  expect(projectTop).toBeGreaterThan(0);
  await expect(other).toBeInViewport();
  const checkProjectPosition = await monitorRailPosition(scroll, other);
  await other.click();
  await expect(rail.locator('[data-workspace-id="default"] .rail-folder')).toHaveClass(/active/);
  await expect.poll(() => scroll.evaluate((element) => element.scrollTop)).toBe(projectTop);
  await checkProjectPosition();

  // 最近与项目各自记住滚动位置。
  await rail.getByRole('button', { name: '切换到最近（跨项目）' }).click();
  await expect(rail.locator('[data-workspace-id="recent"] .rail-item')).toHaveCount(31);
  await expect.poll(() => scroll.evaluate((element) => element.scrollTop)).toBe(0);
  await scroll.evaluate((element) => { element.scrollTop = 120; });
  await expect.poll(() => scroll.evaluate((element) => element.scrollTop)).toBe(120);
  await rail.getByRole('button', { name: '返回项目 默认工作区' }).click();
  await expect.poll(() => scroll.evaluate((element) => element.scrollTop)).toBe(projectTop);
  await rail.getByRole('button', { name: '切换到最近（跨项目）' }).click();
  await expect.poll(() => scroll.evaluate((element) => element.scrollTop)).toBe(120);

  // 鼠标聚焦的修正不能破坏键盘激活会话。
  const keyboardTarget = rail.locator('[data-workspace-id="recent"]').getByRole('button', { name: '滚动位置 19', exact: true });
  await keyboardTarget.focus();
  const checkKeyboardPosition = await monitorRailPosition(scroll, keyboardTarget);
  await keyboardTarget.press('Enter');
  await expect(page.locator('.conversation-panel.active h2')).toHaveText('滚动位置 19');
  await checkKeyboardPosition();
});
