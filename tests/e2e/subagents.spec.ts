import { test, expect, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { fakeApiRoot, resetE2eState, openPanel, openCreationDialog, expandTaskDetail, ensureWorkspaceRail, currentWorkspaceGroup, setWorkspaceMode, selectWorkspaceLayout } from './test-state.js';

const edges = (locator: Locator) => locator.evaluate(el => {
  const { left, right, width } = el.getBoundingClientRect();
  return { left, right, width };
});

async function openAllTraces(scope: Locator) {
  const closed = scope.locator('.run-trace:not([open]) > summary');
  while ((await closed.count()) > 0) {
    await closed.first().click();
  }
}

async function startParallelDelegations(page: Page, request: APIRequestContext) {
  await resetE2eState(request);
  const agent = await request.post(`${fakeApiRoot}/api/agents`, { data: { commandId: crypto.randomUUID(), name: 'W'.repeat(60), description: '适合自包含的检查，不适合授权或外发', delegable: true, instructions: '返回简短结论。' } });
  expect(agent.ok()).toBe(true);
  const { agent: { agentId } } = await agent.json();
  await page.goto('/'); await expect(page.getByLabel('Multivac 草稿')).toBeEditable();
  await openPanel(page, 'workspace'); await openCreationDialog(page);
  const creation = page.getByRole('dialog', { name: '新建会话' });
  await creation.getByLabel('会话名称').fill('委派验证'); await creation.getByRole('button', { name: '创建', exact: true }).click();
  const panel = page.locator('.conversation-panel').filter({ has: page.getByRole('heading', { name: '委派验证', exact: true }) });
  const draft = panel.getByLabel('Multivac 草稿');
  const sessionId = await panel.getAttribute('data-session-id');
  const delegate = (reason: string, extra = {}) => '内部工具：delegate_to_subagent ' + JSON.stringify({ agentId, mode: 'read', goal: reason, context: '仅处理本次给出的资料。', deliverable: '给出结论', reason, ...extra });
  await draft.fill([delegate('核对两个来源'), delegate('检查重复内容')].join('\n'));
  await panel.getByRole('button', { name: '发送消息', exact: true }).click();
  const cards = panel.locator('.run-trace-tool.linked');
  await expect(cards).toHaveCount(2);
  const view = page.getByRole('dialog', { name: '子智能体会话' });
  return { panel, draft, delegate, cards, view, sessionId };
}

test('工作会话并行委派并入轨迹纵线及只读会话视图，运行和用量归属可见', async ({ page, request }, testInfo) => {
  const { panel, draft, delegate, cards, view, sessionId } = await startParallelDelegations(page, request);
  await expect(cards.and(panel.getByRole('button', { name: /，已完成$/ }))).toHaveCount(2);
  await expect(panel.locator('.delegation-batch')).toHaveCount(0);
  const reply = panel.locator('.chat-row.assistant .chat-content').first();
  await expect(reply).toBeVisible();
  await openAllTraces(panel);
  await expect(cards.first()).toContainText('委派');
  for (const width of [2080, 1024, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    const body = await edges(reply);
    const trace = await edges(panel.locator('.run-trace').first());
    // 轨迹与正文左对齐，不出现横向溢出。
    expect(Math.abs(trace.left - body.left)).toBeLessThan(2);
    expect(await panel.locator('.message-scroll').evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  }
  await cards.first().click();
  await expect(view).toContainText('子智能体会话只读'); await expect(view).toContainText('来自「委派验证」的委派');
  await expect(view.locator('textarea,input,[contenteditable=true]')).toHaveCount(0);
  await expect(view.getByRole('button', { name: '发送消息' })).toHaveCount(0);
  await page.keyboard.press('Escape'); await expect(view).toHaveCount(0);
  await expect(cards.first()).toBeFocused();
  await expect.poll(async () => (await (await request.get(`${fakeApiRoot}/api/subagents?parentSessionId=${sessionId}`)).json()).items.length).toBe(2);
  const sessions = await (await request.get(`${fakeApiRoot}/api/sessions`)).json();
  const runs = await (await request.get(`${fakeApiRoot}/api/subagents?parentSessionId=${sessionId}`)).json();
  expect(runs.items.every((item: any) => !JSON.stringify(sessions).includes(item.sessionId))).toBe(true);
  await draft.fill(delegate('运行局部检查', { mode: 'execute', writeScope: ['report.txt'], context: 'bash执行：' + JSON.stringify({ command: "printf '独立完整工具输出'", timeout: 10 }) }));
  await panel.getByRole('button', { name: '发送消息', exact: true }).click();
  await expect(cards.and(panel.getByRole('button', { name: /，已完成$/ }))).toHaveCount(3);
  await page.reload();
  await expect(page.getByLabel('Multivac 草稿')).toBeEditable();
  await openPanel(page, 'workspace');
  await expect(cards).toHaveCount(3);
  await expect(panel.locator('.delegation-batch')).toHaveCount(0);
  await openAllTraces(panel);
  const execute = panel.getByRole('button', { name: /^查看子智能体过程：运行局部检查/ });
  await expect(execute).toBeVisible();
  await execute.click();
  const execution = view.locator('.run-trace-tool').last();
  await expect(execution).toContainText("运行 printf '独立完整工具输出'");
  await expect(execution).toHaveClass(/succeeded/);
  await expect(view.locator('article').last()).toContainText('独立完整工具输出');
  // 桌面保留全局顶栏：子智能体页从顶栏下沿起铺满其余区域，顶栏不被遮挡。
  const shellHeader = page.locator('.shell-header');
  await expect(shellHeader).toBeVisible();
  const headerBox = (await shellHeader.boundingBox())!, viewBox = (await view.boundingBox())!, viewport = page.viewportSize()!;
  expect(viewBox.y).toBeGreaterThanOrEqual(headerBox.y + headerBox.height);
  expect(viewBox).toEqual({ x: 0, y: viewBox.y, width: viewport.width, height: viewport.height - viewBox.y });
  expect(await page.evaluate(({ x, y }) => !!document.elementFromPoint(x, y)?.closest('.shell-header'), { x: headerBox.x + headerBox.width / 2, y: headerBox.y + headerBox.height / 2 })).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('subagent-session-desktop.png') });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(view).toBeVisible();
  expect(await view.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('subagent-session-narrow.png') });
  await view.getByRole('button', { name: '关闭子智能体会话' }).click();
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(page.locator('.app-shell')).not.toHaveClass(/narrow/);
  // 点 Logo 切回 Multivac 首页后，子智能体页不再覆盖新页面。
  await execute.click(); await expect(view).toBeVisible();
  await page.getByRole('button', { name: '回到 Multivac' }).click();
  await expect(view).toHaveCount(0);
  await expect(page.getByLabel('Multivac 草稿').first()).toBeVisible();
  await page.getByRole('banner').getByRole('button', { name: '快捷键', exact: true }).focus();
  await openPanel(page, 'management');
  await page.getByRole('complementary', { name: '管理导航' }).getByRole('button', { name: '任务', exact: true }).click();
  // 任务页不再单列子智能体运行。
  await expect(page.getByRole('region', { name: '子智能体运行' })).toHaveCount(0);
  await page.getByRole('complementary', { name: '管理导航' }).getByRole('button', { name: '统计', exact: true }).click();
  await page.getByRole('tab', { name: '用量', exact: true }).click();
  // 子智能体用量归入父会话，统计页不再单列。
  await expect(page.locator('.usage-page')).not.toContainText('子智能体用量');
});

test('协作条按轮汇总，泳道可查看只读过程，关闭状态保留至下一轮', async ({ page, request }, testInfo) => {
  const { panel, draft, delegate, cards, view } = await startParallelDelegations(page, request);
  // 主轮结束后协作条保留为本轮结束汇总，只有此时出现关闭按钮。
  const bar = panel.locator('.collaboration-bar');
  const dismiss = bar.getByRole('button', { name: '关闭协作条' });
  await expect(bar).toContainText('本轮已结束');
  await expect(bar).toContainText('2 项委派 · 2 项完成');
  await expect(dismiss).toBeVisible();
  await draft.fill(delegate('运行局部检查', { mode: 'execute', writeScope: ['report.txt'], context: 'bash执行：' + JSON.stringify({ command: "sleep 6; printf '独立完整工具输出'", timeout: 10 }) }));
  await panel.getByRole('button', { name: '发送消息', exact: true }).click();
  await expect(bar).toContainText('1 个智能体工作中');
  await expect(bar.locator('.slots i')).toHaveCount(5);
  await expect(dismiss).toHaveCount(0);
  await page.setViewportSize({ width: 2080, height: 900 });
  const composer = panel.locator('.assistant-composer');
  expect(await edges(bar)).toEqual(await edges(composer));
  await bar.getByRole('button', { name: /查看/ }).click();
  const collaboration = panel.getByRole('complementary', { name: '协作现场' });
  const lane = collaboration.locator('.lane');
  await expect(lane).toHaveCount(1);
  // 泳道标题保持简明，运行中第 4 行展示当前步骤，详情在只读会话中查看。
  await expect(lane.locator('.goal')).toHaveText('运行局部检查');
  await expect(lane.locator('.step')).toContainText('sleep 6');
  await expect(collaboration).toHaveCSS('width', '360px');
  expect((await edges(composer)).right).toBeLessThanOrEqual((await edges(collaboration)).left);
  await expect(collaboration.locator('.overview')).toContainText(/主智能体执行中\d+:\d{2}/);
  await expect(collaboration.locator('.overview')).toContainText('并发 1 / 5');
  await expect(collaboration.locator('.axis')).toContainText('现在');
  await expect(lane.locator('.time')).toHaveText(/0:0[1-9]/);
  await expect(lane.locator('.track .seg.running')).toHaveCount(1);
  await panel.screenshot({ path: testInfo.outputPath('collaboration-wide.png') });
  await page.setViewportSize({ width: 800, height: 900 });
  // 窄屏下协作现场直接全屏覆盖会话区，不再使用半屏抽屉与遮罩。
  expect(await collaboration.boundingBox()).toEqual(await panel.locator('.conversation-body').boundingBox());
  await panel.screenshot({ path: testInfo.outputPath('collaboration-narrow.png') });
  await lane.click();
  await expect(view).toContainText("子智能体会话只读");
  await page.keyboard.press('Escape');
  await expect(view).toHaveCount(0);
  await expect(cards.and(panel.getByRole('button', { name: /，已完成$/ }))).toHaveCount(3, { timeout: 10_000 });
  // 全部结束后面板换成本轮交付，协作条出现关闭按钮；关闭后协作条与面板一起移除。
  await expect(collaboration.getByRole('region', { name: '本轮交付' })).toContainText('完成1 项');
  await expect(bar).toContainText(/^本轮已结束1 项委派 · 1 项完成/);
  await page.setViewportSize({ width: 1440, height: 900 });
  await panel.screenshot({ path: testInfo.outputPath('collaboration-ended.png') });
  await dismiss.click();
  await expect(bar).toHaveCount(0);
  await expect(collaboration).toHaveCount(0);
  await expect(draft).toBeFocused();
  await openPanel(page, 'management');
  await openPanel(page, 'workspace');
  await expect(cards).toHaveCount(3);
  await expect(bar).toHaveCount(0);
  await draft.fill(delegate('复核交付'));
  await panel.getByRole('button', { name: '发送消息', exact: true }).click();
  await expect(bar).toContainText('1 项委派 · 1 项完成');
});

test('两层委派在会话与协作现场按层级展示，可逐层打开只读过程并返回', async ({ page, request }, testInfo) => {
  const { panel, draft, delegate, cards, view, sessionId } = await startParallelDelegations(page, request);
  const bar = panel.locator('.collaboration-bar');
  await expect(bar).toContainText('2 项委派 · 2 项完成');
  await openAllTraces(panel);
  await expect(panel.locator('.run-trace-nested')).toHaveCount(0);
  await bar.getByRole('button', { name: /查看/ }).click();
  const scene = panel.getByRole('complementary', { name: '协作现场' });
  await expect(scene.locator('.lane')).toHaveCount(2);
  await expect(scene).not.toContainText('第二层');
  await page.screenshot({ path: testInfo.outputPath('single-level.png') });

  // 第二层停在完成前，确认运行状态与结束都实时更新。
  const barrier = `${fakeApiRoot}/api/__e2e/assistant/prompt-completion`;
  expect((await request.post(`${barrier}/arm`)).ok()).toBe(true);
  const nestedStep = panel.locator('.run-trace-nested .run-trace-tool.linked');
  const child = page.getByRole('dialog', { name: '第二层子智能体会话' });
  const parentView = page.getByRole('dialog', { name: '子智能体会话', exact: true });
  try {
    await draft.fill(delegate('汇总来源', { context: delegate('核对引用') }));
    await panel.getByRole('button', { name: '发送消息', exact: true }).click();
    await expect(bar).toContainText('2 个智能体工作中');
    await expect(nestedStep).toHaveClass(/running/);
    await expect(nestedStep).toContainText('第二层委派');
    // 新一轮的协作现场默认收起。
    await bar.getByRole('button', { name: /查看/ }).click();
    await expect(scene.locator('.lane')).toHaveCount(2);
    const lane = scene.locator('.lane').nth(1);
    await expect(lane).toHaveClass(/nested/);
    await expect(lane).toHaveAccessibleName(/核对引用，W+，第二层，由 W+「汇总来源」委派，执行中$/);
    await page.screenshot({ path: testInfo.outputPath('two-level-running.png') });
  } finally {
    await request.post(`${barrier}/release`);
  }
  await expect(scene.getByRole('region', { name: '本轮交付' })).toContainText('2 项委派（含第二层 1 项）');
  await expect(bar).toContainText('2 项委派 · 2 项完成');
  await expect(cards).toHaveCount(4);
  const { items } = await (await request.get(`${fakeApiRoot}/api/subagents?rootSessionId=${sessionId}`)).json();
  expect(items.filter((item: any) => item.depth === 2)).toHaveLength(1);
  await openAllTraces(panel);
  await expect(nestedStep).toHaveClass(/succeeded/);
  await page.screenshot({ path: testInfo.outputPath('two-level-ended.png') });

  // 键盘打开第一层，再从其委派步骤打开第二层；返回后焦点回到该步骤。
  const upperStep = panel.locator('.run-trace-tool.linked').filter({ hasText: '汇总来源' });
  await upperStep.focus();
  await page.keyboard.press('Enter');
  await expect(parentView).toContainText('来自「委派验证」的委派');
  await openAllTraces(parentView);
  const step = parentView.locator('.run-trace-tool.linked');
  await expect(step).toHaveCount(1);
  await step.focus();
  await page.keyboard.press('Enter');
  await expect(child).toContainText('来自第一层「汇总来源」的委派');
  await expect(child.locator('.subagent-session-level')).toContainText('第二层，由');
  await expect(child.locator('textarea,input,[contenteditable=true]')).toHaveCount(0);
  await expect(child.getByRole('button', { name: '返回第一层子智能体会话' })).toBeFocused();
  await page.screenshot({ path: testInfo.outputPath('second-level-process.png') });
  // 键盘聚焦会弹出按钮提示：先收起提示，再返回。
  await page.keyboard.press('Escape');
  await expect(page.getByRole('tooltip')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(child).toHaveCount(0);
  await expect(step).toBeFocused();
  await step.click();
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await child.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
  await expect(child.locator('.subagent-state')).toBeInViewport({ ratio: 1 });
  await page.screenshot({ path: testInfo.outputPath('second-level-process-narrow.png') });
  await child.getByRole('button', { name: '返回第一层子智能体会话' }).click();
  expect(await parentView.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
  await parentView.getByRole('button', { name: '关闭子智能体会话' }).click();
  await expect(view).toHaveCount(0);

  // 窄宽度不溢出；从协作现场直接打开第二层，关闭后回到现场。
  await page.setViewportSize({ width: 800, height: 900 });
  const nestedLane = scene.locator('.lane.nested');
  expect(await scene.locator('.panel-body').evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
  await nestedLane.click();
  await expect(child).toContainText('来自第一层「汇总来源」的委派');
  await child.getByRole('button', { name: '关闭子智能体会话' }).click();
  await expect(nestedLane).toBeFocused();
  await scene.getByRole('button', { name: '关闭协作现场' }).click();
  expect(await panel.locator('.message-scroll').evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1);
  await page.screenshot({ path: testInfo.outputPath('two-level-narrow.png') });
});

/** 模拟一次触控板滑动：手指位移后跟惯性，惯性到达即视为抬手。普通 Chromium 不提供 momentum，这里补上。 */
async function trackpad(target: Locator, deltaX: number, deltaY = 0) {
  await target.evaluate((node, delta) => {
    for (const momentum of [false, false, true]) {
      const event = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaX: delta.x / 2, deltaY: delta.y / 2 });
      Object.defineProperty(event, 'momentum', { value: momentum });
      node.dispatchEvent(event);
    }
  }, { x: deltaX, y: deltaY });
}

test('导航后退逐层关闭子智能体会话，再回放页面历史；滚动区、弹层与前进不误触', async ({ page, request }) => {
  await page.addInitScript(() => Object.defineProperty(navigator, 'platform', { value: 'MacIntel' }));
  const { panel, draft, delegate, cards } = await startParallelDelegations(page, request);
  await draft.fill(delegate('汇总来源', { context: delegate('核对引用') }));
  await panel.getByRole('button', { name: '发送消息', exact: true }).click();
  await expect(cards).toHaveCount(4);
  await expect(panel.locator('.collaboration-bar')).toContainText('2 项委派 · 2 项完成');
  await openAllTraces(panel);

  const first = page.getByRole('dialog', { name: '子智能体会话', exact: true });
  const second = page.getByRole('dialog', { name: '第二层子智能体会话' });
  const upperStep = panel.locator('.run-trace-tool.linked').filter({ hasText: '汇总来源' });
  const step = first.locator('.run-trace-tool.linked');
  const openBoth = async () => {
    await upperStep.click();
    await openAllTraces(first);
    await step.click();
    await expect(second).toBeVisible();
  };

  // 触控板：每次只退一层，关闭后焦点回到来源步骤，底层页面不变。
  await openBoth();
  await trackpad(second.locator('.message-stream'), -200);
  await expect(second).toHaveCount(0);
  await expect(first).toBeVisible();
  await expect(step).toBeFocused();

  // 纵向滚动、可横向滚动的内容、未过线和前进都不关闭会话。
  const stream = first.locator('.message-stream');
  await trackpad(stream, -200, 400);
  await trackpad(stream, -60);
  await trackpad(stream, 200);
  await stream.evaluate(node => {
    const wide = node.appendChild(document.createElement('div'));
    wide.className = 'wide-probe';
    wide.style.cssText = 'width:100px;overflow-x:auto';
    wide.innerHTML = '<div style="width:400px;height:20px"></div>';
  });
  await trackpad(first.locator('.wide-probe'), -200);
  // 会话之上的弹层仍然阻断后退。
  await page.keyboard.press('ControlOrMeta+G');
  await expect(page.getByRole('dialog', { name: '面板跳转' })).toBeVisible();
  await trackpad(stream, -200);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog', { name: '面板跳转' })).toHaveCount(0);
  await expect(first).toBeVisible();

  await trackpad(stream, -200);
  await expect(first).toHaveCount(0);
  await expect(panel).toBeVisible();

  // 鼠标侧键与快捷键遵循同一规则。
  await openBoth();
  await second.dispatchEvent('mousedown', { button: 3 });
  await expect(second).toHaveCount(0);
  await expect(first).toBeVisible();
  await page.keyboard.press('Meta+[');
  await expect(first).toHaveCount(0);
  await expect(panel).toBeVisible();

  // 会话全部关闭后，后退回放页面历史；退到起点后没有历史，再退不动。
  const home = page.locator('.work-surface').first().getByLabel('Multivac 草稿');
  await trackpad(panel.locator('.conversation-header, header').first(), -200);
  await expect(panel).toBeHidden();
  await expect(home).toBeVisible();
  await trackpad(page.locator('.shell-header'), -200);
  await expect(home).toBeVisible();
  await trackpad(page.locator('.shell-header'), 200);
  await expect(panel).toBeVisible();
});

test('切换会话再返回后协作现场仍停靠右侧，且不影响其他会话', async ({ page, request }, testInfo) => {
  const { panel } = await startParallelDelegations(page, request);
  expect((await request.post(`${fakeApiRoot}/api/sessions`, { data: { sessionId: crypto.randomUUID(), title: '对照会话' } })).ok()).toBe(true);
  const other = page.locator('.conversation-panel').filter({ has: page.getByRole('heading', { name: '对照会话', exact: true }) });
  const bar = panel.locator('.collaboration-bar');
  const collaboration = panel.getByRole('complementary', { name: '协作现场' });
  const body = panel.locator('.conversation-body');
  const conversation = panel.locator('.assistant-conversation');
  const switchTo = async (title: string) => {
    await ensureWorkspaceRail(page);
    await currentWorkspaceGroup(page).getByRole('button', { name: title, exact: true }).click();
  };
  const leaveAndReturn = async () => {
    await switchTo('对照会话');
    await expect(other.getByLabel('Multivac 草稿')).toBeEditable();
    await expect(page.locator('.collaboration-panel')).toHaveCount(0);
    await switchTo('委派验证');
    await expect(bar).toBeVisible();
  };
  const geometry = async () => ({
    body: await edges(body), conversation: await edges(conversation), collaboration: await edges(collaboration),
  });
  const expectDocked = async () => {
    await expect(collaboration).toBeVisible();
    const box = await geometry();
    expect(box.collaboration.width).toBe(360);
    expect(box.collaboration.right).toBeCloseTo(box.body.right, 0);
    expect(box.conversation.left).toBeGreaterThanOrEqual(box.body.left);
    expect(box.conversation.right).toBeLessThanOrEqual(box.collaboration.left + 1);
    return box;
  };

  await setWorkspaceMode(page, 'focus');
  await bar.getByRole('button', { name: /查看/ }).click();
  const before = await expectDocked();
  await page.screenshot({ path: testInfo.outputPath('collaboration-before-switch.png') });
  for (let round = 0; round < 3; round++) {
    await leaveAndReturn();
    await expect(collaboration).toBeVisible();
    if (round === 0) await page.screenshot({ path: testInfo.outputPath('collaboration-after-return.png') });
    expect(await geometry()).toEqual(before);
  }

  // 返回后仍随窗口宽度在停靠与整栏覆盖之间切换，窄栏中往返也不例外。
  await page.setViewportSize({ width: 2080, height: 900 });
  await expectDocked();
  await page.setViewportSize({ width: 800, height: 900 });
  await expect.poll(() => edges(collaboration)).toEqual(await edges(body));
  await leaveAndReturn();
  expect(await collaboration.boundingBox()).toEqual(await body.boundingBox());
  await page.setViewportSize({ width: 1440, height: 900 });
  await expectDocked();

  // 主动关闭后往返不会重新打开。
  await collaboration.getByRole('button', { name: '关闭协作现场' }).click();
  await leaveAndReturn();
  await expect(collaboration).toHaveCount(0);

  // 并排时现场只占所属栏，不遮挡相邻会话；回到并排不自动恢复。
  await bar.getByRole('button', { name: /查看/ }).click();
  await setWorkspaceMode(page, 'parallel');
  await selectWorkspaceLayout(page, 2);
  await expect(other).toBeVisible();
  await expect(panel).toBeVisible();
  await expect(page.locator('.collaboration-panel')).toHaveCount(0);
  await page.setViewportSize({ width: 2080, height: 900 });
  await bar.getByRole('button', { name: /查看/ }).click();
  const docked = await expectDocked();
  expect(docked.collaboration.right).toBeLessThanOrEqual((await edges(other)).left + 1);
  await page.screenshot({ path: testInfo.outputPath('collaboration-parallel.png') });
});

test('任务详情和任务会话时间线展示两个委派及独立只读过程', async ({ page, request }, testInfo) => {
  await resetE2eState(request);
  const createdAgent = await (await request.post(`${fakeApiRoot}/api/agents`, { data: { commandId: crypto.randomUUID(), name: '任务独立检查', description: '适合独立分析，不适合外发', delegable: true, instructions: '' } })).json();
  const goal = ['接口核对', '文档核对'].map(reason => '内部工具：delegate_to_subagent ' + JSON.stringify({ agentId: createdAgent.agent.agentId, mode: 'read', goal: reason, reason, context: '仅当前资料', deliverable: '简短结论' })).join('\n');
  const { task } = await (await request.post(`${fakeApiRoot}/api/tasks`, { data: { commandId: crypto.randomUUID(), title: '任务委派验证', goal } })).json();
  expect((await request.post(`${fakeApiRoot}/api/tasks/${task.taskId}/control`, { data: { commandId: crypto.randomUUID(), revision: task.revision, action: 'start' } })).ok()).toBe(true);
  await expect.poll(async () => (await (await request.get(`${fakeApiRoot}/api/subagents?taskId=${task.taskId}`)).json()).items.filter((item: any) => item.status === 'succeeded').length).toBe(2);
  expect((await request.post(`${fakeApiRoot}/api/__e2e/assistant/prompt-completion/arm`)).ok()).toBe(true);
  const active = (await (await request.post(`${fakeApiRoot}/api/tasks`, { data: { commandId: crypto.randomUUID(), title: '并行运行项', goal: '保持运行面板可操作' } })).json()).task;
  expect((await request.post(`${fakeApiRoot}/api/tasks/${active.taskId}/control`, { data: { commandId: crypto.randomUUID(), revision: active.revision, action: 'start' } })).ok()).toBe(true);
  await expect.poll(async () => (await (await request.get(`${fakeApiRoot}/api/tasks/${active.taskId}`)).json()).task.status).toBe('running');
  await page.goto('/'); await expect(page.getByRole('button', { name: '快捷键', exact: true })).toBeVisible();
  await openPanel(page, 'management'); await page.getByRole('complementary', { name: '管理导航' }).getByRole('button', { name: '任务', exact: true }).click();
  await page.getByRole('button', { name: `查看任务：${task.title}`, exact: true }).click();
  let relationReads = 0;
  page.on('request', request => { if (request.url().includes('/relations?') || request.url().includes('/api/tasks?parentTaskId=')) relationReads++; });
  const inspector = page.getByRole('complementary', { name: '任务详情' });
  // 子智能体委派列在完整详情的进展中。
  await expandTaskDetail(page);
  await expect(inspector.locator('.subagent-open')).toHaveCount(2);
  await inspector.getByRole('button', { name: `进入现场：${task.title}`, exact: true }).click();
  const timeline = page.getByRole('region', { name: '任务会话视图' });
  const cards = timeline.locator('.run-trace-tool.linked');
  await expect(cards).toHaveCount(2);
  await expect(timeline.locator('.delegation-batch')).toHaveCount(0);
  await expect(timeline.locator('.collaboration-bar')).toContainText(/^本轮已结束2 项委派 · 2 项完成/);
  await expect(timeline.locator('.run-trace ~ .chat-row.assistant').first()).toBeVisible();
  await openAllTraces(timeline);
  await cards.first().click();
  const view = page.getByRole('dialog', { name: '子智能体会话' });
  await expect(view).toContainText('的委派'); await expect(view).toContainText('子智能体会话只读');
  const childClose = view.getByRole('button', { name: '关闭子智能体会话' });
  await expect(childClose).toBeFocused();
  for (const [key, name] of [['G', '面板跳转'], ['K', '快速跳转']]) {
    const palette = page.getByRole('dialog', { name, exact: true });
    await page.keyboard.press(`ControlOrMeta+${key}`);
    await expect.soft(palette.getByRole('combobox')).toBeFocused({ timeout: 1200 });
    if (await palette.isVisible()) {
      await page.keyboard.press('ArrowDown');
      await page.keyboard.press('Escape');
      await expect(palette).toHaveCount(0);
      await expect(childClose).toBeFocused();
    }
  }
  const indicator = page.getByRole('button', { name: /^运行中：/ });
  await indicator.click();
  const popover = page.getByRole('dialog', { name: '运行状态', exact: true });
  const all = popover.getByRole('button', { name: '查看全部' });
  const row = popover.getByRole('button', { name: /并行运行项/ });
  await expect(all).toBeFocused();
  await expect(row).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('task-subagent-run-popover.png') });
  const hit = await all.evaluate(button => {
    const { x, y, width, height } = button.getBoundingClientRect();
    return document.elementFromPoint(x + width / 2, y + height / 2)?.closest('button, .subagent-session')?.className;
  });
  expect.soft(hit).toBe('run-popover-all');
  await page.keyboard.press('ArrowDown'); await expect(row).toBeFocused();
  await page.keyboard.press('ArrowUp'); await expect(all).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(popover).toHaveCount(0);
  await expect(indicator).toBeFocused();
  await expect(view).toBeVisible();
  await indicator.click();
  await view.locator('.subagent-session-title').click();
  await expect.soft(popover).toHaveCount(0, { timeout: 1200 });
  await childClose.click();
  expect((await request.post(`${fakeApiRoot}/api/__e2e/assistant/prompt-completion/release`)).ok()).toBe(true);
  // 委派区域与关系区域不能共用 key；查询结果写回缓存后应保留原组件。
  expect(relationReads).toBeLessThan(10);
});

test('真实重启中断执行子级并回收进程，原委派不重放，过程仍可读', async ({ page, request }) => {
  await resetE2eState(request);
  const { agent } = await (await request.post(`${fakeApiRoot}/api/agents`, { data: { commandId: crypto.randomUUID(), name: '重启独立检查', description: '适合运行检查，不适合外发', delegable: true, instructions: '' } })).json();
  const sessionId = crypto.randomUUID();
  expect((await request.post(`${fakeApiRoot}/api/sessions`, { data: { sessionId, title: '重启委派父级' } })).ok()).toBe(true);
  const text = '内部工具：delegate_to_subagent#restart-delegate ' + JSON.stringify({ agentId: agent.agentId, mode: 'execute', goal: '等待核对', reason: '重启停止验证', deliverable: '进程退出证据', context: 'bash执行：' + JSON.stringify({ command: 'node -e "setInterval(()=>{},1000)"', mode: 'foreground' }), writeScope: ['check.txt'] });
  const pending = request.post(`${fakeApiRoot}/api/sessions/${sessionId}/turns`, { data: { assistantSessionId: sessionId, commandId: 'restart-parent', text, contextRefs: [] } }).catch(() => null);
  let child: any;
  await expect.poll(async () => {
    const result = await (await request.get(`${fakeApiRoot}/api/subagents?parentSessionId=${sessionId}`)).json(); child = result.items[0];
    const processes = await (await request.get(`${fakeApiRoot}/api/processes?activeOnly=true`)).json();
    return child?.status === 'running' && processes.processes.some((process: any) => process.sessionId === child.sessionId && process.state === 'running' && process.pid);
  }).toBe(true);
  await page.goto('/'); await expect(page.getByRole('button', { name: '快捷键', exact: true })).toBeVisible();
  await openPanel(page, 'management'); await page.getByRole('complementary', { name: '管理导航' }).getByRole('button', { name: '任务', exact: true }).click();
  await expect(page.getByRole('region', { name: '子智能体运行' })).toHaveCount(0);
  expect((await request.post(`${fakeApiRoot}/api/__e2e/restart`)).status()).toBe(202);
  let wentDown = false;
  await expect.poll(async () => {
    try { const response = await request.get(`${fakeApiRoot}/api/assistant/page-state`, { timeout: 500 }); if (!response.ok()) wentDown = true; return response.ok() && wentDown; }
    catch { wentDown = true; return false; }
  }, { timeout: 30000, intervals: [50, 100, 250] }).toBe(true);
  await pending;
  const after = await (await request.get(`${fakeApiRoot}/api/subagents?parentSessionId=${sessionId}`)).json();
  expect(after.items).toHaveLength(1); expect(after.items[0].id).toBe(child.id); expect(after.items[0].status).toBe('interrupted'); expect(after.items[0].summary).toContain('未自动重放');
  await expect.poll(async () => (await (await request.get(`${fakeApiRoot}/api/subagents?parentSessionId=${sessionId}`)).json()).items[0].stopConfirmed, { timeout: 15000 }).toBe(true);
  const process = await (await request.get(`${fakeApiRoot}/api/subagents/${child.id}/process`)).json();
  expect(process.available).toBe(true); expect(process.items.some((item: any) => item.role === 'tool' && item.phase === 'input')).toBe(true);
});

test('任务会话中途进入与刷新恢复当前运行，确认停止后可关闭本轮汇总并保留历史', async ({ page, request }) => {
  await resetE2eState(request);
  const { agent } = await (await request.post(`${fakeApiRoot}/api/agents`, { data: { commandId: crypto.randomUUID(), name: '现场检查', description: '适合独立检查', delegable: true, instructions: '' } })).json();
  const goal = '内部工具：delegate_to_subagent ' + JSON.stringify({ agentId: agent.agentId, mode: 'read', goal: '检查现场', reason: '独立检查', context: '仅当前资料', deliverable: '简短结论' });
  const { task } = await (await request.post(`${fakeApiRoot}/api/tasks`, { data: { commandId: crypto.randomUUID(), title: '现场验证', goal } })).json();
  const barrier = `${fakeApiRoot}/api/__e2e/assistant/prompt-completion`;
  expect((await request.post(`${barrier}/arm`)).ok()).toBe(true);
  const timeline = page.getByRole('region', { name: '任务会话视图' });
  const bar = timeline.locator('.collaboration-bar');
  const panel = timeline.getByRole('complementary', { name: '协作现场' });
  try {
    expect((await request.post(`${fakeApiRoot}/api/tasks/${task.taskId}/control`, { data: { commandId: crypto.randomUUID(), revision: task.revision, action: 'start' } })).ok()).toBe(true);
    await expect.poll(async () => (await (await request.get(`${fakeApiRoot}/api/subagents?taskId=${task.taskId}`)).json()).items[0]?.status).toBe('running');
    await page.goto('/');
    await expect(page.getByRole('button', { name: '快捷键', exact: true })).toBeVisible();
    await openPanel(page, 'management');
    await page.getByRole('complementary', { name: '管理导航' }).getByRole('button', { name: '任务', exact: true }).click();
    await page.getByRole('button', { name: `查看任务：${task.title}`, exact: true }).click();
    await page.getByRole('button', { name: `进入现场：${task.title}`, exact: true }).click();
    await expect(bar).toContainText('主智能体执行中');
    await page.reload();
    await expect(bar).toContainText('1 个智能体工作中');
    await expect(timeline.locator('.run-trace-tool.linked')).toHaveCount(1);
    await bar.getByRole('button').click();
    await expect(panel.locator('.lane')).toHaveCount(1);
    const root = timeline.locator('.conversation-body');
    await root.evaluate((element) => { element.parentElement!.style.flex = '0 0 1080px'; });
    const box = (await root.boundingBox())!;
    const scene = (await panel.boundingBox())!;
    expect(scene.x + scene.width).toBeCloseTo(box.x + box.width, 0);
    expect(scene.y + scene.height).toBeCloseTo(box.y + box.height, 0);
    expect(scene.x).toBeGreaterThan(box.x);
    expect(await panel.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
    const dock = timeline.locator('.task-readonly');
    expect(await edges(bar)).toEqual(await edges(dock));
    const barBox = (await bar.boundingBox())!;
    expect(barBox.y + barBox.height).toBeLessThanOrEqual((await dock.boundingBox())!.y + 1);
  } finally {
    await request.post(`${barrier}/release`);
  }
  await expect(bar).toContainText('本轮已结束');
  await expect(bar).toContainText('1 项委派 · 1 项完成');
  await expect(panel.getByRole('region', { name: '本轮交付' })).toBeVisible();
  await bar.getByRole('button', { name: '关闭协作条' }).click();
  await expect(panel).toHaveCount(0);
  await expect(bar).toHaveCount(0);
  await expect(timeline.locator('.run-trace-tool.linked.succeeded')).toHaveCount(1);
});

test('任务会话暂停恢复后两轮委派并入各自轨迹，重连与重开现场只显示新运行', async ({ page, request }, testInfo) => {
  await resetE2eState(request);
  const { agent } = await (await request.post(`${fakeApiRoot}/api/agents`, { data: {
    commandId: crypto.randomUUID(), name: '分轮核对', description: '独立检查', delegable: true, instructions: '',
  } })).json();
  const goal = '内部工具：delegate_to_subagent ' + JSON.stringify({ agentId: agent.agentId, mode: 'read', goal: '每轮检查', reason: '核对', context: '当前资料', deliverable: '结论' });
  const { task } = await (await request.post(`${fakeApiRoot}/api/tasks`, { data: { commandId: crypto.randomUUID(), title: '跨轮验证', goal } })).json();
  const url = `${fakeApiRoot}/api/tasks/${task.taskId}`;
  const detail = async () => (await request.get(url)).json();
  const children = async () => (await (await request.get(`${fakeApiRoot}/api/subagents?taskId=${task.taskId}`)).json()).items;
  const control = async (action: 'start' | 'pause' | 'resume') => {
    const { revision } = (await detail()).task;
    const response = await request.post(`${url}/control`, { data: { commandId: crypto.randomUUID(), revision, action } });
    expect(response.ok(), await response.text()).toBe(true);
  };
  const barrier = `${fakeApiRoot}/api/__e2e/assistant/prompt-completion`;
  const timeline = page.getByRole('region', { name: '任务会话视图' });
  const bar = timeline.locator('.collaboration-bar');
  const panel = timeline.getByRole('complementary', { name: '协作现场' });
  const traces = timeline.locator('.run-trace');
  const open = async () => {
    await page.keyboard.press('ControlOrMeta+K');
    const palette = page.getByRole('dialog', { name: '快速跳转' });
    await palette.getByRole('combobox').fill(task.title);
    await expect(palette.locator('.palette-title')).toHaveText(task.title);
    await page.keyboard.press('Enter');
    await page.getByRole('button', { name: `进入现场：${task.title}`, exact: true }).click();
    await expect(bar).toContainText('1 个智能体工作中');
  };
  expect((await request.post(`${barrier}/arm`)).ok()).toBe(true);
  try {
    await control('start');
    await expect.poll(async () => (await children())[0]?.status).toBe('running');
    const [first] = await children();
    await page.goto('/');
    await expect(page.getByRole('button', { name: '快捷键', exact: true })).toBeVisible();
    await open();
    await expect(traces).toHaveCount(1);
    const pause = control('pause');
    await expect.poll(async () => (await detail()).runs[0].stopIntent).toBe('pause');
    await request.post(`${barrier}/release`);
    await pause;
    await expect.poll(async () => (await detail()).task.status).toBe('paused');
    await expect(bar).toContainText('本轮已结束');
    await expect(bar).toContainText('1 项失败');
    await bar.getByRole('button', { name: '关闭协作条' }).click();
    await expect(bar).toHaveCount(0);
    await expect(traces).toHaveCount(1);

    expect((await request.post(`${barrier}/arm`)).ok()).toBe(true);
    // 仅让浏览器断网，独立 API 客户端在断线期间恢复任务，不能靠页面重载获取新运行。
    await page.context().setOffline(true);
    try {
      const disconnected = await request.post(`${fakeApiRoot}/api/__e2e/events/disconnect`);
      expect((await disconnected.json()).disconnected).toBeGreaterThan(0);
      await control('resume');
      await expect.poll(async () => (await children()).length).toBe(2);
      await expect(bar).toHaveCount(0);
    } finally {
      await Promise.all([
        page.waitForResponse(res => new URL(res.url()).pathname === '/api/events' && res.ok(), { timeout: 5000 }),
        page.context().setOffline(false),
      ]);
    }
    const [second] = await children();
    expect(second.parentSessionId).toBe(first.parentSessionId);
    expect(second.taskRunId).not.toBe(first.taskRunId);
    expect(second.taskRunId).toBe((await detail()).task.currentRunId);
    await expect(traces).toHaveCount(2);
    await expect(traces.first().locator('.run-trace-tool.linked.failed')).toHaveCount(1);
    await expect(traces.last().locator('.run-trace-tool.linked.running')).toHaveCount(1);
    await expect(bar).toContainText('1 个智能体工作中');
    await timeline.getByRole('button', { name: '返回工作区', exact: true }).click();
    await expect(timeline).toHaveCount(0);
    await open();
    await bar.getByRole('button').click();
    await expect(panel.locator('.lane')).toHaveCount(1);
    await expect(panel.locator('.lane .track .seg.running')).toHaveCount(1);
    await expect(traces).toHaveCount(2);
    for (const child of [first, second]) {
      await expect(timeline.locator(`.run-trace-tool.linked[data-tool-call-id="${child.parentToolCallId}"]`)).toHaveCount(1);
    }
    await page.screenshot({ path: testInfo.outputPath('task-resumed.png') });
  } finally {
    await request.post(`${barrier}/release`);
  }
  await expect(bar).toContainText('本轮已结束');
  await expect(bar).toContainText('1 项委派 · 1 项完成');
  await expect(panel.getByRole('region', { name: '本轮交付' })).toBeVisible();
  await expect(traces).toHaveCount(2);
  await expect(traces.last().locator('.run-trace-tool.linked.succeeded')).toHaveCount(1);
});

test('只读过程折叠后连续补页，滚动接近末尾再续读', async ({ page, request }, testInfo) => {
  const { panel, cards, view } = await startParallelDelegations(page, request);
  await expect(panel.locator('.collaboration-bar')).toContainText('2 项完成');
  await openAllTraces(panel);
  const offsets: number[] = [];
  await page.route('**/api/subagents/*/process?*', route => {
    const offset = Number(new URL(route.request().url()).searchParams.get('offset'));
    offsets.push(offset);
    const items = Array.from({ length: Math.min(100, 401 - offset) }, (_, index) => {
      const id = offset + index;
      if (id === 0) return { id: String(id), role: 'user', text: '核对来源' };
      if (id === 299) return { id: String(id), role: 'assistant', text: '中间结果\n\n'.repeat(80) };
      if (id === 399) return { id: String(id), role: 'assistant', text: '继续核对\n\n'.repeat(90) };
      if (id === 400) return { id: String(id), role: 'assistant', text: '全部核对完成' };
      return { id: String(id), role: 'thinking', text: `核对第 ${id} 项` };
    });
    return route.fulfill({ json: { items, total: 401, nextOffset: offset < 400 ? offset + 100 : null, available: true } });
  });
  await cards.first().click();
  await expect(view).toContainText('核对来源');
  const scroll = view.locator('.message-scroll > .scroll-area-viewport');
  await expect(view.locator('.chat-row.assistant')).toContainText('中间结果');
  await page.screenshot({ path: testInfo.outputPath('process.png') });
  expect(offsets).toEqual([0, 100, 200]);
  const position = await scroll.evaluate(el => { el.scrollTop = el.scrollHeight - el.clientHeight - 60; return el.scrollTop; });
  await expect(view.locator('.chat-row.assistant')).toContainText('继续核对');
  expect(offsets).toEqual([0, 100, 200, 300]);
  expect(await scroll.evaluate(el => el.scrollTop)).toBe(position);
  await page.setViewportSize({ width: 1440, height: 1700 });
  await expect(view.locator('.chat-row.assistant')).toContainText('全部核对完成');
  expect(offsets).toEqual([0, 100, 200, 300, 400]);
});

async function keepDelegationsRunning(page: Page, onStopped?: () => void) {
  let running = true;
  await page.route(/\/api\/subagents\?/, async route => {
    const response = await route.fetch();
    const body = await response.json();
    if (running) {
      for (const item of body.items) Object.assign(item, { stopConfirmed: false, status: 'running', endedAt: null });
    } else onStopped?.();
    await route.fulfill({ response, json: body });
  });
  return () => { running = false; };
}

test('运行中的过程收起后续读，异常分页暂停并保留已读内容，慢请求不被轮询打断', async ({ page, request }) => {
  await keepDelegationsRunning(page);
  const { panel, cards, view } = await startParallelDelegations(page, request);
  await openAllTraces(panel);
  const first = Array.from({ length: 100 }, (_, index) => index === 0
    ? { id: '0', role: 'user', text: '保留委派输入' }
    : { id: String(index), role: 'tool', toolCallId: String(index), toolName: 'read', phase: 'input', text: '{}' });
  let attempts = 0;
  await page.route('**/api/subagents/*/process?*', async route => {
    const offset = Number(new URL(route.request().url()).searchParams.get('offset'));
    if (!offset) {
      if (attempts) first[0]!.text = '保留委派输入，已刷新';
      return route.fulfill({ json: { items: first, total: 101, nextOffset: 100, available: true } });
    }
    attempts++;
    if (attempts === 1) return route.fulfill({ json: { items: [], total: 101, nextOffset: null, available: true } });
    if (attempts === 2) return route.fulfill({ json: { items: first.slice(1, 2), total: 101, nextOffset: 100, available: true } });
    if (attempts === 3) return route.fulfill({ status: 500, json: { error: { code: 'INVALID_REQUEST', message: '过程暂时不可读' } } });
    if (attempts === 4) await new Promise(resolve => setTimeout(resolve, 1800));
    const items = [{ id: '100', role: 'assistant', text: attempts === 4 ? '慢页读取完成' : '轮询刷新完成' }];
    return route.fulfill({ json: { items, total: 101, nextOffset: null, available: true } });
  });
  await cards.first().click();
  await expect(view.locator('.run-trace[open] .run-trace-tool')).toHaveCount(99);
  expect(attempts).toBe(0);
  await view.locator('.run-trace > summary').click();
  const retry = view.getByRole('button', { name: '重试读取过程' });
  for (const count of [1, 2, 3]) {
    await expect(view.getByRole('alert')).toBeVisible();
    if (count < 3) await expect(view.getByRole('alert')).toContainText('分页未正常推进');
    await expect(view).toContainText('保留委派输入');
    if (count === 1) {
      await expect(view).toContainText('已刷新');
      await expect(view.getByRole('alert')).toContainText('分页未正常推进');
    }
    expect(attempts).toBe(count);
    await retry.click();
  }
  await expect(view).toContainText('慢页读取完成');
  await expect(view).toContainText('轮询刷新完成');
  await expect(view.locator('.run-trace-tool')).toHaveCount(99);
});

test('运行中的过程首读失败、刷新不可读后恢复，结束时补读最终结果', async ({ page, request }) => {
  let stopped = false;
  const finish = await keepDelegationsRunning(page, () => { stopped = true; });
  const { panel, cards, view } = await startParallelDelegations(page, request);
  await openAllTraces(panel);
  let reads = 0;
  await page.route('**/api/subagents/*/process?*', route => {
    reads++;
    if (reads === 1) return route.abort();
    if (!stopped && (reads === 3 || reads > 4)) return route.fulfill({ json: { items: [], total: 0, nextOffset: null, available: false } });
    const items = [{ id: '0', role: 'assistant', text: stopped ? '最终结果' : reads === 2 ? '上次结果' : '自动恢复' }];
    return route.fulfill({ json: { items, total: 1, nextOffset: null, available: true } });
  });
  await cards.first().click();
  await expect(view.getByRole('alert')).toBeVisible();
  await expect(view).toContainText('上次结果');
  await expect(view.getByRole('alert')).toHaveText('过程暂时不可读；未重新启动执行。');
  await expect(view).toContainText('上次结果');
  await expect(view).toContainText('自动恢复');
  await expect(view.getByRole('alert')).toBeVisible();
  finish();
  await expect(panel.locator('.collaboration-bar')).toContainText('2 项完成', { timeout: 8000 });
  await expect(view).toContainText('最终结果');
  await expect(view.getByRole('alert')).toHaveCount(0);
});

test('运行中的过程仅在真实末尾跟随，跨页追加仍跟随', async ({ page, request }) => {
  await keepDelegationsRunning(page);
  const { panel, cards, view } = await startParallelDelegations(page, request);
  await openAllTraces(panel);
  let total = 200, refreshed = false, loaded = false;
  await page.route('**/api/subagents/*/process?*', route => {
    const offset = Number(new URL(route.request().url()).searchParams.get('offset'));
    if (!offset && loaded) refreshed = true;
    if (offset === 100) loaded = true;
    const items = Array.from({ length: Math.min(100, total - offset) }, (_, index) => {
      const id = offset + index;
      if (id === 99) return { id: String(id), role: 'assistant', text: '首页\n\n'.repeat(45) };
      if (id === 199) return { id: String(id), role: 'assistant', text: (refreshed ? '刷新结果' : '分页结果') + '\n\n正文'.repeat(100) };
      if (id === 200) return { id: String(id), role: 'assistant', text: '追加结果\n\n'.repeat(150) };
      return { id: String(id), role: 'thinking', text: ' ' };
    });
    return route.fulfill({ json: { items, total, nextOffset: offset + 100 < total ? offset + 100 : null, available: true } });
  });
  await cards.first().click();
  await expect(view).toContainText('继续滚动读取后续过程');
  const scroll = view.locator('.message-scroll > .scroll-area-viewport');
  const position = await scroll.evaluate(el => { el.scrollTop = el.scrollHeight; return el.scrollTop; });
  await expect(view.locator('.chat-row.assistant')).toContainText('刷新结果');
  expect(await scroll.evaluate(el => el.scrollTop)).toBe(position);
  await scroll.evaluate(el => { el.scrollTop = el.scrollHeight; });
  total = 201;
  await expect(view.locator('.chat-row.assistant')).toContainText('追加结果');
  await expect.poll(() => scroll.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThan(2);
});
