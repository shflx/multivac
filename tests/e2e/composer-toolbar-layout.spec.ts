import { chooseAgent, openCapabilities } from './composer-helpers.js';
import { expect, test, type Locator, type Page, type TestInfo } from '@playwright/test';
import type { McpScopeEntry, McpService } from '@multivac/contracts';
import { expectTurnSettled, fakeApiRoot, openCreationDialog, openPanel, resetE2eState, setWorkspaceMode } from './test-state.js';

const widths = [540, 460, 430, 400, 360, 320];
const longName = '用于验证窄容器的超长模型名称 GPT Fixture Extended Reasoning';
type McpState = 'hidden' | 'ready' | 'attention';

/** 只模拟 MCP 的读取响应，不连接服务；由真实会话能力菜单渲染服务与状态提醒。 */
async function mockMcp(page: Page, state: McpState) {
  const timestamp = '2026-01-01T00:00:00.000Z';
  const service: McpService = {
    serviceId: 'toolbar-ready', revision: 1, name: '布局工具', source: 'layout-fixture',
    transport: { kind: 'streamable-http', url: 'https://example.invalid/mcp' }, configVersion: 'config-1',
    enabled: true, removed: false, createdAt: timestamp, updatedAt: timestamp,
  };
  const account = {
    accountId: 'toolbar-account', serviceId: service.serviceId, revision: 1, label: '测试账号',
    credentialRef: null, auth: 'none' as const, state: 'ready' as const, createdAt: timestamp, updatedAt: timestamp,
  };
  await page.route('**/api/mcp/scope?**', async route => {
    const entries: McpScopeEntry[] = state === 'hidden' ? [] : [{
      service, accounts: [account], rule: null, connected: true, reason: null, editable: false,
      availability: { serviceId: service.serviceId, accountId: account.accountId, available: true, reasons: [], details: [], ruleVersions: [], preferred: false },
    }];
    if (state === 'attention') entries.push({
      service: { ...service, serviceId: 'toolbar-pending', name: '待连接服务' },
      accounts: [], rule: null, availability: null, reason: '需要连接', editable: false, connected: false,
    });
    await route.fulfill({ json: entries });
  });
}

async function useLongModelName(page: Page) {
  await page.route(/\/api\/(?:assistant|sessions\/[^/]+)\/model-selection$/, async route => {
    const response = await route.fetch();
    const data = await response.json();
    data.options = data.options.map((option: { displayName: string }) => ({ ...option, displayName: longName }));
    await route.fulfill({ response, json: data });
  });
}

async function setCardWidth(composer: Locator, width: number) {
  // 页面保持 1800px，只修改真实输入卡片的 border-box 宽度。
  await composer.evaluate((element, width) => {
    const card = element as HTMLElement;
    card.style.width = `${width}px`;
    card.style.maxWidth = 'none';
    card.style.marginLeft = 'auto';
    card.style.marginRight = 'auto';
  }, width);
  await expect.poll(async () => Math.round((await composer.boundingBox())!.width)).toBe(width);
}

async function measure(composer: Locator) {
  return composer.evaluate(card => {
    const box = (element: Element) => {
      const rect = element.getBoundingClientRect();
      return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, width: rect.width, height: rect.height, cy: rect.top + rect.height / 2 };
    };
    const bar = card.querySelector('.composer-bar')!;
    const left = bar.querySelector('.composer-meta')!;
    const right = bar.querySelector('.composer-submit-actions')!;
    const controls = [...left.children].filter(element => element.tagName !== 'INPUT').map(element => ({
      name: element.className, ...box(element),
      button: box(element.matches('button') ? element : element.querySelector('button')!),
    }));
    const buttons = [...bar.querySelectorAll('button')].map(element => ({
      label: element.getAttribute('aria-label') ?? element.textContent,
      ...box(element), icons: [...element.querySelectorAll('svg')].map(box),
      hit: element.disabled || element.contains(document.elementFromPoint(box(element).left + box(element).width / 2, box(element).cy)),
    }));
    const name = card.querySelector('.model-selector-name')!;
    return { card: box(card), bar: box(bar), left: box(left), right: box(right), controls, buttons,
      speech: right.querySelector('.speech-input') ? box(right.querySelector('.speech-input')!) : null,
      model: box(right.querySelector('.model-selector-trigger')!),
      send: box(right.querySelector('.composer-send-button')!),
      modelName: { width: name.clientWidth, fullWidth: name.scrollWidth, overflow: getComputedStyle(name).textOverflow },
    };
  });
}

async function assertLayout(composer: Locator, width: number, hasAgent: boolean, hasSpeech = true) {
  const value = await measure(composer);
  expect(Math.round(value.card.width)).toBe(width);
  expect(value.left.left).toBeGreaterThanOrEqual(value.bar.left - 1);
  expect(value.right.right).toBeLessThanOrEqual(value.bar.right + 1);
  expect(value.right.right).toBeCloseTo(value.bar.right, 0);
  expect(value.controls).toHaveLength(2);
  await expect(composer.locator('.composer-meta .composer-capabilities-trigger')).toHaveCount(1);
  expect(Boolean(value.speech)).toBe(hasSpeech);
  for (const [index, control] of value.controls.entries()) {
    expect(control.left).toBeGreaterThanOrEqual(value.left.left - 1);
    expect(control.right).toBeLessThanOrEqual(value.left.right + 1);
    expect(control.button.left).toBeGreaterThanOrEqual(control.left - 1);
    expect(control.button.right).toBeLessThanOrEqual(control.right + 1);
    expect(control.cy).toBeCloseTo(value.left.cy, 0);
    if (index) expect(control.left).toBeGreaterThanOrEqual(value.controls[index - 1]!.right);
  }
  for (const button of value.buttons) {
    expect(button.width).toBeGreaterThanOrEqual(28);
    expect(button.height).toBeGreaterThanOrEqual(28);
    expect(button.left).toBeGreaterThanOrEqual(value.bar.left - 1);
    expect(button.right).toBeLessThanOrEqual(value.bar.right + 1);
    expect(button.hit).toBe(true);
    for (const icon of button.icons) {
      expect(icon.width).toBeGreaterThanOrEqual(13);
      expect(icon.left).toBeGreaterThanOrEqual(button.left);
      expect(icon.right).toBeLessThanOrEqual(button.right);
    }
  }
  expect(value.model.cy).toBeCloseTo(value.send.cy, 0);
  expect(value.model.right).toBeLessThan(value.speech?.left ?? value.send.left);
  if (value.speech) {
    expect(value.speech.cy).toBeCloseTo(value.send.cy, 0);
    expect(value.speech.right).toBeLessThan(value.send.left);
  }
  expect(value.left.cy).toBeCloseTo(value.right.cy, 0);
  expect(value.left.right).toBeLessThan(value.right.left);
  expect(value.modelName.width).toBeGreaterThan(0);
  expect(value.modelName.overflow).toBe('ellipsis');
  if (hasAgent && width === 320) expect(value.modelName.fullWidth).toBeGreaterThan(value.modelName.width);
  return value;
}

async function checkMcp(composer: Locator, state: McpState, hasAgent = false) {
  const dialog = await openCapabilities(composer);
  await expect(dialog.getByRole('region', { name: '智能体', exact: true })).toHaveCount(hasAgent ? 1 : 0);
  await expect(dialog.getByRole('region', { name: 'Skill', exact: true })).toBeVisible();
  const mcp = dialog.getByRole('region', { name: 'MCP', exact: true });
  await expect(mcp).toHaveCount(state === 'hidden' ? 0 : 1);
  if (state !== 'hidden') {
    await expect(mcp.locator('.cap-row.ready')).toContainText('布局工具');
    await expect(mcp.locator('.cap-row.blocked')).toHaveCount(state === 'attention' ? 1 : 0);
  }
  await expect(composer.locator('.composer-capabilities-trigger .composer-add-attention')).toHaveCount(state === 'attention' ? 1 : 0);
  await dialog.press('Escape');
  await expect(dialog).toHaveCount(0);
}

async function openSidebar(page: Page) {
  await openPanel(page, 'management');
  const sidebar = page.locator('.multivac-sidebar');
  await expect(page.locator('.app-shell')).toHaveClass(/management-mode/);
  await page.keyboard.press('ControlOrMeta+J');
  await expect(sidebar.getByLabel('Multivac 草稿')).toBeFocused();
  await sidebar.evaluate(element => Promise.all(element.getAnimations().map(animation => animation.finished)));
  return sidebar;
}

async function attachEvidence(testInfo: TestInfo, name: string, measurements: unknown[]) {
  await testInfo.attach(`${name}-sizes.json`, { body: JSON.stringify(measurements, null, 2), contentType: 'application/json' });
}

test.describe('输入工具栏按容器宽度分组', () => {
  test.use({ viewport: { width: 1800, height: 1000 } });
  test.beforeEach(async ({ request }) => { await resetE2eState(request); });
  // 会话切换会刷新模型列表。等已开始的响应改写完成后再释放请求上下文。
  test.afterEach(async ({ page }) => { await page.unrouteAll({ behavior: 'wait' }); });

  for (const state of ['hidden', 'ready', 'attention'] as const) {
    test(`并排工作会话：六种容器宽度、长模型名、智能体选择与移除，MCP=${state}`, async ({ page }, testInfo) => {
      await mockMcp(page, state);
      await useLongModelName(page);
      await page.goto('/');
      await expect(page.getByLabel('Multivac 草稿')).toBeEditable();
      await openPanel(page, 'workspace');
      for (const title of ['工具栏甲', '工具栏乙']) {
        await openCreationDialog(page);
        const dialog = page.getByRole('dialog', { name: '新建会话' });
        await dialog.getByLabel('会话名称').fill(title);
        await dialog.getByRole('button', { name: '创建', exact: true }).click();
        await expect(dialog).toHaveCount(0);
      }
      await setWorkspaceMode(page, 'parallel');
      await expect(page.locator('.conversation-panel')).toHaveCount(2);
      const panel = page.locator('.conversation-panel').filter({ has: page.getByRole('heading', { name: '工具栏乙', exact: true }) });
      const composer = panel.locator('.assistant-composer');
      const draft = composer.getByLabel('Multivac 草稿');
      await expect(draft).toBeEditable();
      await expect(composer.locator('.model-selector-name')).toHaveText(longName);
      const measurements = [];
      for (const width of widths) {
        await setCardWidth(composer, width);
        await draft.fill(`容器 ${width}px 的草稿`);
        // 等待 MCP 的异步读取稳定，避免将首次加载当作隐藏状态。
        await checkMcp(composer, state, true);
        measurements.push({ width, selected: false, ...await assertLayout(composer, width, true) });
        await chooseAgent(composer, '通用执行');
        measurements.push({ width, selected: true, ...await assertLayout(composer, width, true) });
        if ([540, 430, 320].includes(width)) await testInfo.attach(`work-${state}-${width}.png`, { body: await composer.screenshot(), contentType: 'image/png' });
        await composer.getByRole('button', { name: '移除本轮智能体' }).click();
        await expect(composer.getByRole('group', { name: '本轮智能体', exact: true })).toHaveCount(0);
        await expect(draft).toHaveValue(`容器 ${width}px 的草稿`);
        await assertLayout(composer, width, true);
      }
      const fileChooser = page.waitForEvent('filechooser');
      await composer.getByRole('button', { name: '添加图片', exact: true }).click();
      const chooser = await fileChooser;
      expect(chooser.isMultiple()).toBe(true);
      await chooser.setFiles([]);
      const capabilities = await openCapabilities(composer);
      await expect(capabilities).toBeFocused();
      await expect(capabilities.getByRole('region', { name: 'Skill', exact: true })).toBeVisible();
      await capabilities.press('Escape');
      await composer.getByRole('button', { name: /^当前会话模型(?:与上下文)?$/u }).click();
      const modelMenu = composer.locator('.model-selector-menu');
      await expect(modelMenu).toBeVisible();
      await expect(modelMenu.getByLabel('推理等级')).toBeVisible();
      await modelMenu.locator('.model-option button').nth(1).click();
      await expect(modelMenu.locator('.model-option button').nth(1)).toHaveClass(/selected/);
      await expect(modelMenu).toBeVisible();
      await modelMenu.locator('.model-option button').nth(1).press('Escape');
      await draft.fill('窄容器发送回归');
      await composer.getByRole('button', { name: '发送消息', exact: true }).click();
      await expect(panel.locator('article.chat-row.user').filter({ hasText: '窄容器发送回归' })).toHaveCount(1);
      await expect(draft).toHaveValue('');
      await expectTurnSettled(panel);
      await checkMcp(composer, state, true);
      await attachEvidence(testInfo, 'work', measurements);
    });

    test(`共享输入组件：首页、侧栏与不开放智能体的工作会话，MCP=${state}`, async ({ page, request }, testInfo) => {
      await mockMcp(page, state);
      const created = await request.post(`${fakeApiRoot}/api/sessions`, { data: { sessionId: 'toolbar-restricted', title: '共享组件' } });
      expect(created.ok()).toBe(true);
      await page.goto('/multi-session-harness.html');
      await page.waitForFunction(() => '__setViews' in window);
      await page.evaluate(() => {
        (window as unknown as { __setViews(views: unknown[]): void }).__setViews([
          { key: 'home', sessionId: 'global-coordinator', variant: 'page' },
          { key: 'sidebar', sessionId: 'global-coordinator', variant: 'sidebar' },
          { key: 'restricted', sessionId: 'toolbar-restricted', variant: 'page' },
        ]);
      });
      const measurements = [];
      for (const view of ['home', 'sidebar', 'restricted']) {
        const composer = page.locator(`[data-view="${view}"] .assistant-composer`);
        await expect(composer.getByLabel('Multivac 草稿')).toBeEditable();
        await expect(composer.locator('.model-selector-name')).toHaveText('GPT Fixture');
        for (const width of widths) {
          await setCardWidth(composer, width);
          await checkMcp(composer, view === 'restricted' ? 'hidden' : state);
          measurements.push({ view, width, ...await assertLayout(composer, width, false, view !== 'restricted') });
        }
      }
      await attachEvidence(testInfo, 'shared', measurements);
    });

    test(`真实侧栏：长模型名下工具栏保持一行，MCP=${state}`, async ({ page }, testInfo) => {
      await mockMcp(page, state);
      await useLongModelName(page);
      await page.goto('/');
      await expect(page.locator('.assistant-composer').first().getByLabel('Multivac 草稿')).toBeEditable();
      const sidebar = await openSidebar(page);
      const composer = sidebar.locator('.assistant-composer');
      await expect(composer.locator('.model-selector-name')).toHaveText(longName);
      await checkMcp(composer, state);
      const value = await measure(composer);
      await attachEvidence(testInfo, 'sidebar', [value]);
      // 侧栏宽度按工具栏各项的最大宽度确定，模型名截断后左右两组仍在同一行。
      expect(Math.abs(value.left.cy - value.right.cy)).toBeLessThan(1);
      expect(value.left.right).toBeLessThan(value.right.left);
      expect(value.right.right).toBeLessThanOrEqual(value.bar.right + 1);
      expect(value.modelName.overflow).toBe('ellipsis');
      expect(value.modelName.fullWidth).toBeGreaterThan(value.modelName.width);
    });
  }
});


test('真实侧栏模型菜单保持在视口内，选模与发送沿用共享草稿', async ({ page, request }, testInfo) => {
  await resetE2eState(request);
  await mockMcp(page, 'ready');
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto('/');
  const home = page.locator('.assistant-composer').first();
  await expect(home.getByLabel('Multivac 草稿')).toBeEditable();
  await home.getByLabel('Multivac 草稿').fill('首页未发送草稿');
  const sidebar = await openSidebar(page);
  const composer = sidebar.locator('.assistant-composer');
  await expect(composer.getByLabel('Multivac 草稿')).toHaveValue('首页未发送草稿');
  const trigger = composer.getByRole('button', { name: /^当前会话模型(?:与上下文)?$/u });
  await trigger.click();
  const menu = composer.locator('.model-selector-menu');
  await expect(menu).toBeVisible();
  for (const viewport of [{ width: 1280, height: 720 }, { width: 1440, height: 900 }]) {
    await page.setViewportSize(viewport);
    // 等待侧栏入场动画和窗口调整后的布局稳定，再检查用户实际看到的菜单边界。
    await expect.poll(async () => {
      const box = (await menu.boundingBox())!;
      return box.x >= 0 && box.y >= 0 && box.x + box.width <= viewport.width + 1 && box.y + box.height <= viewport.height + 1;
    }).toBe(true);
    await testInfo.attach(`sidebar-model-${viewport.width}.png`, { body: await page.screenshot(), contentType: 'image/png' });
  }
  await menu.locator('.model-option button').nth(1).click();
  await expect(menu.locator('.model-option button').nth(1)).toHaveClass(/selected/);
  // 全局会话的 Pi 选模独立持久化；通过界面恢复默认项，避免影响后续浏览器项目。
  await menu.locator('.model-option button').first().click();
  await expect(menu.locator('.model-option button').first()).toHaveClass(/selected/);
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await trigger.click();
  await page.keyboard.press('ControlOrMeta+G');
  const switcher = page.getByRole('dialog', { name: '面板跳转' });
  await expect(switcher).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(switcher).toHaveCount(0);
  await expect(menu).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(trigger).toBeFocused();
  await composer.getByLabel('Multivac 草稿').fill('侧栏输入发送回归');
  await composer.getByRole('button', { name: '发送消息', exact: true }).click();
  await expectTurnSettled(sidebar);
  await expect(composer.getByLabel('Multivac 草稿')).toHaveValue('');
  await testInfo.attach('sidebar-sent.png', { body: await page.screenshot(), contentType: 'image/png' });
  expect(errors).toEqual([]);
});
