import { test, expect, type Route } from '@playwright/test';
import type { SubagentListItem } from '@multivac/contracts';
import { fakeApiRoot, resetE2eState, openPanel, expandTaskDetail } from './test-state.js';
import { placeSubagentsInActivity } from '../../apps/web/src/features/tasks/task-activity-timeline.js';
import type { PresentedTaskEvent } from '../../apps/web/src/features/tasks/task-event-presentation.js';

const minute = 60_000;
const base = Date.parse('2026-03-02T08:00:00.000Z');
const at = (minutes: number) => new Date(base + minutes * minute).toISOString();

const item = (id: string, createdAt: string, extra: Partial<SubagentListItem> = {}): SubagentListItem => ({
  id, sessionId: `s-${id}`, parentSessionId: 'parent', parentCommandId: 'cmd', parentToolCallId: `tool-${id}`,
  taskId: null, taskRunId: null,
  agent: { agentId: 'test', name: '检查', description: '', delegable: true, modelProfileId: null, thinkingLevel: null,
    instructions: '', fixed: false, revision: 1, createdAt: at(0), updatedAt: at(0) }, executor: null, mode: 'read', goal: `目标 ${id}`, deliverable: '结论', reason: '检查',
  writeScope: [], status: 'succeeded', summary: '', summaryTruncated: false, outputBytes: 0, elapsedMs: 3000, toolCalls: 1,
  totalTokens: null, currentStep: null, changedFiles: [], commitHashes: [], maxMillis: 60_000, maxOutputBytes: 1000,
  stopConfirmed: true, createdAt, startedAt: createdAt, endedAt: createdAt, parentTitle: '任务会话', ...extra,
});
const presented = (id: number, minutes: number | string): PresentedTaskEvent => ({ id, text: `e${id}`, occurredAt: typeof minutes === 'string' ? minutes : at(minutes), tone: 'plain', count: 1 });
const order = (timeline: ReturnType<typeof placeSubagentsInActivity>) => timeline.entries.map(entry => entry.kind === 'event' ? entry.event.text : entry.group.items.map(member => member.id).join('+'));

test.describe('委派按创建时间插入进展', () => {
  test('按时间插入；同一批次合并，以最早一项为委派时间；同一时刻进展在上', () => {
    const events = [presented(3, 30), presented(2, 10), presented(1, 0)];
    const result = placeSubagentsInActivity(events, [item('late', at(40)), item('b', at(21), { batchId: 'batch' }), item('a', at(20), { batchId: 'batch' }), item('tie', at(10)), item('early', at(5))], null);
    expect(order(result)).toEqual(['late', 'e3', 'b+a', 'e2', 'tie', 'early', 'e1']);
    expect(result.entries.find(entry => entry.kind === 'subagents' && entry.group.items.length === 2)).toMatchObject({ at: at(20) });
  });

  test('历史无批次、命令回退值、不同父命令或会话都不能合组', () => {
    const result = placeSubagentsInActivity([], [
      item('old1', at(1)), item('old2', at(2)),
      item('fallback1', at(3), { batchId: 'cmd' }), item('fallback2', at(4), { batchId: 'cmd' }),
      item('one', at(5), { batchId: 'batch' }), item('two', at(6), { batchId: 'batch', parentCommandId: 'other' }),
      item('three', at(7), { batchId: 'batch', parentSessionId: 'other' }),
    ], null);
    expect(order(result)).toEqual(['three', 'two', 'one', 'fallback2', 'fallback1', 'old2', 'old1']);
  });

  test('更早进展尚未读取时，早于已读取范围的委派暂不显示', () => {
    const events = [presented(3, 30), presented(2, 10)];
    const subagents = [item('mid', at(20)), item('edge', at(8)), item('old', at(1))];
    expect(order(placeSubagentsInActivity(events, subagents, at(8)))).toEqual(['e3', 'mid', 'e2', 'edge']);
    // 已读取范围的最早记录被过滤（例如执行过程记录）时，仍以它为界。
    expect(order(placeSubagentsInActivity(events, subagents, at(0)))).toEqual(['e3', 'mid', 'e2', 'edge', 'old']);
    // 已读取范围不可判断时退回到可比较的最早进展；连进展也没有则全部暂缓。
    expect(order(placeSubagentsInActivity(events, subagents, ''))).toEqual(['e3', 'mid', 'e2']);
    expect(order(placeSubagentsInActivity([], subagents, ''))).toEqual([]);
  });

  test('时间无法解析的委派单独列出，时间无法解析的进展保持原位', () => {
    const result = placeSubagentsInActivity([presented(3, 30), presented(2, 'bad'), presented(1, 0)], [item('unknown', 'not-a-time'), item('mid', at(20))], null);
    expect(order(result)).toEqual(['e3', 'e2', 'mid', 'e1']);
    expect(result.untimed.map(group => group.items[0]!.id)).toEqual(['unknown']);
  });
});

test('任务完整详情把委派排入进展时间轴，状态、失败与只读过程可见，实时更新', async ({ page, request }, testInfo) => {
  await resetE2eState(request);
  const agent = (await (await request.post(`${fakeApiRoot}/api/agents`, { data: { commandId: crypto.randomUUID(), name: '时间轴检查', description: '适合独立分析，不适合外发', delegable: true, instructions: '' } })).json()).agent;
  const { task } = await (await request.post(`${fakeApiRoot}/api/tasks`, { data: { commandId: crypto.randomUUID(), title: '委派时间轴验证', goal: '核对委派位置' } })).json();
  const detail = await (await request.get(`${fakeApiRoot}/api/tasks/${task.taskId}`)).json();
  const template = detail.events.at(-1);
  const event = (eventId: number, kind: string, summary: string, minutes: number) => ({ ...template, eventId, kind, summary, occurredAt: at(minutes) });
  // 进展分两页：同名记录分布在委派两侧，翻页后读到创建事件和时间缺失的旧记录。
  const newer = [event(905, 'updated', '任务属性已更新：title。', 31), event(904, 'updated', '任务属性已更新：title。', 30), event(903, 'updated', '任务属性已更新：title。', 15), event(902, 'start', '已受理任务启动请求。', 10)];
  const older = [event(901, 'created', '创建了任务。', 0), { ...event(900, 'updated', '旧记录', 0), occurredAt: 'bad' }];

  const subagent = (id: string, createdAt: string, extra: Partial<SubagentListItem> = {}) => item(id, createdAt, { taskId: task.taskId, agent, ...extra });
  let concurrentRunning = true;
  const subagents = () => [
    subagent('failed', at(40), { status: 'failed', summary: '接口超时' }),
    subagent('parallel-1', at(20), { batchId: 'batch', ...(concurrentRunning ? { status: 'running', stopConfirmed: false, currentStep: '读取接口', endedAt: null } : {}) }),
    subagent('parallel-2', at(21), { batchId: 'batch' }),
    subagent('early', at(5)),
    subagent('untimed', 'unknown'),
  ];
  let subagentReads = 0;
  await page.route(/\/api\/subagents\?/, async (route: Route) => {
    // 首页也会读取全局协调者的委派，只拦截目标任务，避免改写其它会话的历史。
    if (new URL(route.request().url()).searchParams.get('taskId') !== task.taskId) return route.fallback();
    subagentReads++;
    const items = subagents();
    await route.fulfill({ json: { items, total: items.length, nextOffset: null } });
  });
  await page.route(/\/api\/subagents\/[^/?]+\/process/, route => route.fulfill({ json: { items: [
    { id: 'u', role: 'user', text: '目标：核对接口' }, { id: 'a', role: 'assistant', text: '接口超时，未得出结论。' },
  ], total: 2, nextOffset: null, available: true } }));
  await page.route(new RegExp(`/api/tasks/${task.taskId}(\\?before=\\d+)?$`), async (route: Route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    const response = await route.fetch();
    const body = await response.json();
    const before = new URL(route.request().url()).searchParams.has('before');
    await route.fulfill({ response, json: { ...body, events: before ? older : newer, nextEventBefore: before ? null : 902 } });
  });

  await page.goto('/'); await expect(page.getByRole('button', { name: '快捷键', exact: true })).toBeVisible();
  await openPanel(page, 'management'); await page.getByRole('complementary', { name: '管理导航' }).getByRole('button', { name: '任务', exact: true }).click();
  await page.getByRole('button', { name: `查看任务：${task.title}`, exact: true }).click();
  const inspector = page.getByRole('complementary', { name: '任务详情' });
  // 速览只看最近进展，不读取委派。
  await expect(inspector.locator('.task-events li').first()).toContainText('修改了标题');
  await expect(inspector.locator('.task-event-count')).toHaveText('×3');
  await expect(inspector.locator('.subagent-group')).toHaveCount(0);
  expect(subagentReads).toBe(0);

  await expandTaskDetail(page);
  const rows = inspector.locator('.task-events > li:not(.task-events-more)');
  // 翻页读到最早进展后，委派按创建时间各归其位；并发的两项合并为一个节点。
  await expect(rows).toHaveCount(8);
  expect(subagentReads).toBeGreaterThan(0);
  await expect(rows.nth(0)).toContainText('目标 failed');
  await expect(rows.nth(0)).toHaveClass(/danger/);
  await expect(rows.nth(0)).toContainText('失败');
  await expect(rows.nth(1)).toContainText('修改了标题');
  await expect(rows.nth(2)).toContainText('2 项 · 1 项处理中');
  await expect(rows.nth(2)).toHaveClass(/running/);
  await expect(rows.nth(2).locator('time')).toHaveAttribute('datetime', at(20));
  await expect(rows.nth(1).locator('.task-event-count')).toHaveText('×2');
  await expect(rows.nth(3)).toContainText('修改了标题');
  await expect(rows.nth(4)).toContainText('启动任务');
  await expect(rows.nth(5)).toContainText('目标 early');
  await expect(rows.nth(6)).toContainText('创建了任务');
  await expect(rows.nth(7)).toContainText('时间未知');
  await expect(inspector).not.toContainText('NaN');
  // 没有可用时间的委派不排入进展，单独列出；下方不再重复列出委派。
  const untimed = inspector.getByRole('region', { name: '未记录时间的委派' });
  await expect(untimed.locator('.subagent-open')).toHaveCount(1);
  await expect(inspector.locator('.subagent-open')).toHaveCount(5);
  await page.screenshot({ path: testInfo.outputPath('task-subagent-timeline-wide.png') });

  // 失败委派打开对应的只读过程。
  await rows.nth(0).getByRole('button', { name: '查看子智能体过程：目标 failed' }).click();
  const view = page.getByRole('dialog', { name: '子智能体会话' });
  await expect(view).toContainText('执行失败：接口超时');
  await expect(view).toContainText('子智能体会话只读');
  await view.getByRole('button', { name: '关闭子智能体会话' }).click();
  await expect(view).toHaveCount(0);

  // 委派结束后经定期补读更新状态，节点位置不变。
  concurrentRunning = false;
  await expect(rows.nth(2)).not.toHaveClass(/running/, { timeout: 8000 });
  await expect(rows.nth(2)).toContainText('子智能体 · 2 项');
  await expect(rows.nth(2)).not.toContainText('处理中');

  // 管理页只在 760px 以上可用，按最窄桌面窗口检查卡片。
  await page.setViewportSize({ width: 761, height: 760 });
  await expect(rows.nth(2)).toBeVisible();
  await rows.nth(2).scrollIntoViewIfNeeded();
  await expect(rows.nth(2).locator('.subagent-group')).toBeInViewport({ ratio: 0.95 });
  const fits = await inspector.locator('.task-events > li, .subagent-open').evaluateAll(items => items.every(item => item.scrollWidth <= item.clientWidth + 1));
  expect(fits).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('task-subagent-timeline-narrow.png') });
  await page.setViewportSize({ width: 390, height: 760 });
  await expect(page.getByRole('heading', { name: '管理请在桌面使用' })).toBeVisible();
});

test('任务时间轴把第二层列在所属第一层之下，上级未读到时保留并可打开', async ({ page, request }, testInfo) => {
  await resetE2eState(request);
  const { task } = await (await request.post(`${fakeApiRoot}/api/tasks`, { data: { commandId: crypto.randomUUID(), title: '两层委派验证', goal: '核对层级' } })).json();
  const nested = item('nested', at(30), { taskId: task.taskId, depth: 2, parentSessionId: 's-upper', parentCommandId: 'send-upper', rootSessionId: 'parent', rootCommandId: 'cmd', batchId: 'cmd:nested' });
  const top = [item('sibling', at(6), { taskId: task.taskId, batchId: 'batch' }), item('upper', at(5), { taskId: task.taskId, batchId: 'batch' })];
  let upperLoaded = false;
  await page.route(/\/api\/subagents\?/, route => {
    const items = upperLoaded ? [nested, ...top] : [nested];
    return route.fulfill({ json: { items, total: items.length, nextOffset: null } });
  });
  await page.route(/\/api\/subagents\/[^/?]+\/process/, route => route.fulfill({ json: { items: [], total: 0, nextOffset: null, available: true } }));
  await page.goto('/'); await openPanel(page, 'management');
  await page.getByRole('complementary', { name: '管理导航' }).getByRole('button', { name: '任务', exact: true }).click();
  await page.getByRole('button', { name: `查看任务：${task.title}`, exact: true }).click();
  await expandTaskDetail(page);
  const inspector = page.getByRole('complementary', { name: '任务详情' });
  const open = inspector.locator('.subagent-open');
  await expect(open).toHaveCount(1);
  await expect(open).toHaveAccessibleName('查看子智能体过程：目标 nested，第二层，上级记录未读取');

  // 补读到上级后归位：同一委派节点，第二层紧跟所属第一层。
  upperLoaded = true;
  await expect(open).toHaveCount(3, { timeout: 8000 });
  await expect(inspector.locator('.subagent-group')).toHaveCount(1);
  await expect(inspector.locator('.subagent-group')).toContainText('3 项（含第二层 1 项）');
  await expect(inspector.locator('.subagent-item').nth(2)).toHaveClass(/nested/);
  await expect(open.nth(2)).toHaveAccessibleName('查看子智能体过程：目标 nested，第二层，由 检查「目标 upper」委派');
  await page.screenshot({ path: testInfo.outputPath('task-two-level.png') });
  // 过程记录为空时，第一层仍能打开自己的第二层。
  await open.nth(1).click();
  const upperView = page.getByRole('dialog', { name: '子智能体会话', exact: true });
  const summary = upperView.locator('.run-trace:not([open]) > summary');
  if (await summary.count()) await summary.click();
  await upperView.locator('.run-trace-tool.linked').click();
  const child = page.getByRole('dialog', { name: '第二层子智能体会话' });
  await expect(child).toBeVisible();
  await child.getByRole('button', { name: '返回第一层子智能体会话' }).click();
  await expect(upperView.locator('.run-trace-tool.linked')).toBeFocused();
  await upperView.getByRole('button', { name: '关闭子智能体会话' }).click();
  await page.setViewportSize({ width: 761, height: 760 });
  expect(await open.evaluateAll(items => items.every(element => element.scrollWidth <= element.clientWidth + 1))).toBe(true);
});

test('任务完整详情首批进展全部被过滤时自动读取更早进展', async ({ page, request }) => {
  await resetE2eState(request);
  const { task } = await (await request.post(`${fakeApiRoot}/api/tasks`, { data: { commandId: crypto.randomUUID(), title: '过滤进展验证', goal: '读取进展' } })).json();
  await page.route(`**/api/tasks/${task.taskId}`, async route => {
    const response = await route.fetch();
    const detail = await response.json();
    const nextEventBefore = detail.events[0].eventId + 1;
    const events = Array.from({ length: 100 }, (_, index) => ({ ...detail.events[0], eventId: nextEventBefore + 99 - index, kind: 'assistant.tool.ended' }));
    await route.fulfill({ response, json: { ...detail, events, nextEventBefore } });
  });
  await page.goto('/');
  await openPanel(page, 'management');
  await page.getByRole('complementary', { name: '管理导航' }).getByRole('button', { name: '任务', exact: true }).click();
  await page.getByRole('button', { name: `查看任务：${task.title}`, exact: true }).click();
  await expandTaskDetail(page);
  await expect(page.locator('.task-events li').first()).toContainText('创建');
});
