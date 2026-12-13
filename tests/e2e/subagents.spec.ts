import { test, expect, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { fakeApiRoot, resetE2eState, openPanel, openCreationDialog, expandTaskDetail } from './test-state.js';

/** 任务会话仍在轨迹内展示委派行。 */
async function expandTraces(scope: Locator) {
  const closed = scope.locator('details.run-trace:not([open]) > summary');
  while (await closed.count()) await closed.first().click();
}

const edges = (locator: Locator) => locator.evaluate(el => {
  const { left, right, width } = el.getBoundingClientRect();
  return { left, right, width };
});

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
  const cards = panel.locator('.delegation-batch .delegation');
  await expect(cards).toHaveCount(2);
  const view = page.getByRole('dialog', { name: '子智能体会话' });
  return { panel, draft, delegate, cards, view, sessionId };
}

test('工作会话并行委派、委派卡片及只读会话视图，运行和用量归属可见', async ({ page, request }, testInfo) => {
  const { panel, draft, delegate, cards, view, sessionId } = await startParallelDelegations(page, request);
  await expect(cards.and(panel.getByRole('button', { name: /，已完成$/ }))).toHaveCount(2);
  await expect(panel.locator('.run-trace .delegation')).toHaveCount(0);
  await expect(panel.locator('.delegation-batch header')).toHaveText('2 项委派 · 2 项完成');
  const reply = panel.locator('.chat-row.assistant .chat-content').first();
  await expect(reply).toBeVisible();
  for (const width of [2080, 1024, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    const body = await edges(reply);
    const batch = await edges(panel.locator('.delegation-batch'));
    // 委派卡片组与正文左对齐，宽度上限为 560px。
    expect(Math.abs(batch.left - body.left)).toBeLessThan(1);
    expect(batch.right).toBeLessThanOrEqual(body.right + 1);
    expect(batch.width).toBeLessThanOrEqual(560 + 1);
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
  const execute = panel.getByRole('button', { name: /^查看子智能体过程：运行局部检查/ });
  await expect(cards.and(panel.getByRole('button', { name: /，已完成$/ }))).toHaveCount(3);
  await page.reload();
  await expect(page.getByLabel('Multivac 草稿')).toBeEditable();
  await openPanel(page, 'workspace');
  await expect(cards).toHaveCount(3);
  await expect(panel.locator('.delegation-batch header')).toHaveCount(1);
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
  await inspector.getByRole('button', { name: `打开任务会话：${task.title}`, exact: true }).click();
  const timeline = page.getByRole('region', { name: '任务会话视图' });
  await expect(timeline.locator('.run-trace-tool.linked')).toHaveCount(2);
  await expandTraces(timeline);
  await timeline.locator('.run-trace-tool.linked').first().click();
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
