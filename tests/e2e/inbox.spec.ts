import { expect, test, type Page } from '@playwright/test';
import type { InboxItem, WorkspaceSession } from '@multivac/contracts';
import { fakeApiRoot, openCreationDialog, openPanel, resetE2eState } from './test-state.js';
import { existsSync, writeFileSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

const conversation = (page: Page, title: string) =>
  page.locator('.conversation-panel').filter({ has: page.getByRole('heading', { name: title, exact: true }) });

async function createSession(page: Page, title: string): Promise<WorkspaceSession> {
  await page.goto('/');
  await openPanel(page, 'workspace');
  await openCreationDialog(page);
  const dialog = page.getByRole('dialog', { name: '创建新会话' });
  await dialog.getByLabel('会话名称').fill(title);
  const created = page.waitForResponse(response => response.url().endsWith('/api/sessions') && response.request().method() === 'POST');
  await dialog.getByRole('button', { name: '创建', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  return (await created).json();
}

async function sendFromSession(page: Page, title: string, text: string): Promise<void> {
  const draft = conversation(page, title).getByLabel('Multivac 草稿');
  await draft.fill(text);
  await draft.press('Enter');
}

test('Inbox 抽屉共享持久草稿、保留待处理计数，窄屏回应后返回列表', async ({ page, request }, testInfo) => {
  await resetE2eState(request);
  const taskResponse = await request.post(`${fakeApiRoot}/api/tasks`, { data: { commandId: 'inbox-create', title: '来源核对', goal: '核对资料' } });
  expect(taskResponse.ok()).toBeTruthy();
  const { task } = await taskResponse.json();
  const ask = await request.post(`${fakeApiRoot}/api/tasks/${task.taskId}/requests`, { data: { commandId: 'inbox-ask', question: '采用哪份资料？' } });
  expect(ask.ok()).toBeTruthy();
  const { request: human } = await ask.json();
  const fresh = await (await request.get(`${fakeApiRoot}/api/tasks/${task.taskId}`)).json();
  await request.post(`${fakeApiRoot}/api/tasks/${task.taskId}/control`, { data: { commandId: 'inbox-pause', revision: fresh.task.revision, action: 'pause' } });
  await page.goto('/');
  const trigger = page.getByRole('button', { name: 'Inbox，1 项待处理', exact: true });
  await expect(trigger).toBeVisible(); await trigger.click();
  const drawer = page.getByRole('dialog', { name: 'Inbox', exact: true });
  await expect(drawer).toBeVisible();
  await expect(drawer.getByRole('img', { name: '未查看', exact: true })).toHaveCount(1);
  await drawer.getByRole('button', { name: /^采用哪份资料？/u }).click();
  await expect.poll(async () => (await (await request.get(`${fakeApiRoot}/api/inbox/${human.requestId}`)).json()).item.state.seen).toBe(true);
  await expect(trigger).toHaveText(/1/);
  await drawer.getByRole('textbox', { name: '回应', exact: true }).fill('仅采用已授权项目资料');
  await expect.poll(async () => (await (await request.get(`${fakeApiRoot}/api/inbox/${human.requestId}`)).json()).item.state.draft).toBe('仅采用已授权项目资料');
  await page.screenshot({ path: testInfo.outputPath('inbox-desktop.png'), animations: 'disabled' });
  await drawer.getByRole('button', { name: '展开到管理', exact: true }).click();
  await expect(drawer).not.toBeVisible();
  const management = page.getByRole('main', { name: 'Inbox', exact: true });
  await expect(management.getByRole('textbox', { name: '回应', exact: true })).toHaveValue('仅采用已授权项目资料');
  await page.screenshot({ path: testInfo.outputPath('inbox-management.png'), animations: 'disabled' });
  await trigger.click();
  await page.keyboard.press('Escape'); await expect(drawer).not.toBeVisible(); await expect(trigger).toBeFocused();
  await page.reload(); await trigger.click();
  await drawer.getByRole('button', { name: /^采用哪份资料？/u }).click();
  await expect(drawer.getByRole('textbox', { name: '回应', exact: true })).toHaveValue('仅采用已授权项目资料');
  await page.setViewportSize({ width: 390, height: 844 });
  const mobileInbox = page.getByRole('region', { name: 'Inbox', exact: true });
  const mobileNavigation = page.getByRole('navigation', { name: '手机导航' });
  await expect(mobileInbox.getByRole('textbox', { name: '回应', exact: true })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('inbox-narrow.png'), animations: 'disabled' });
  await mobileInbox.getByRole('button', { name: '提交回应', exact: true }).click();
  await expect(mobileInbox.getByRole('status')).toContainText('回应已保存');
  await expect(mobileNavigation.getByRole('button', { name: 'Inbox', exact: true })).toBeVisible();
  await expect(mobileInbox).toContainText('全部处理完毕');
  const updated = await (await request.get(`${fakeApiRoot}/api/tasks/${task.taskId}`)).json();
  expect(updated.task.pauseSource).toBe('user'); expect(updated.task.currentRunId).toBe(null);
  await mobileNavigation.getByRole('button', { name: '对话', exact: true }).click();
  await mobileNavigation.getByRole('button', { name: 'Inbox', exact: true }).click();
  // 手机列表项先显示类型与时间，按标题文字定位。
  await expect(mobileInbox.locator('.inbox-item').filter({ hasText: '采用哪份资料？' })).toHaveCount(0);
});

test('Inbox 验收绑定工作会话完成说明并保留修改回执', async ({ page, request }) => {
  await resetE2eState(request);
  const title = '验收来源';
  await createSession(page, title);
  const { task } = await (await request.post(`${fakeApiRoot}/api/tasks`, { data: { commandId: 'review-create', title: '核对报告', goal: '核对证据', acceptance: true } })).json();
  const summary = '报告已完成，需要用户核对来源日期。';
  await sendFromSession(page, title, `内部工具：complete_task ${JSON.stringify({ taskId: task.taskId, revision: task.revision, summary })}`);
  await page.getByRole('button', { name: 'Inbox，1 项待处理', exact: true }).click();
  const drawer = page.getByRole('dialog', { name: 'Inbox', exact: true });
  await drawer.getByRole('button', { name: /成果验收/u }).click();
  await expect(drawer.getByRole('region', { name: '请求详情' }).getByText(summary, { exact: false })).toBeVisible();
  await expect(drawer.getByText('无附带文件成果，请根据上方说明直接确认验收。', { exact: true })).toBeVisible();
  await drawer.getByRole('button', { name: '提出修改', exact: true }).click();
  await expect(drawer.getByRole('button', { name: '提交修改意见', exact: true })).toBeDisabled();
  await drawer.getByRole('textbox', { name: '修改意见' }).fill('补充来源日期');
  await drawer.getByRole('button', { name: '提交修改意见', exact: true }).click();
  await expect(drawer).toContainText('回应已保存：补充来源日期');
  const detail = await (await request.get(`${fakeApiRoot}/api/tasks/${task.taskId}`)).json();
  expect(detail.task.status).toBe('paused'); expect(detail.task.pauseSource).toBe('user');
});

test('Inbox 恢复重做使用新会话并保留真实目录变更', async ({ page, request }) => {
  test.skip(process.platform !== 'darwin', '后台隔离仅在 macOS 验证');
  await resetE2eState(request);
  const { task } = await (await request.post(`${fakeApiRoot}/api/tasks`, { data: { commandId: 'recovery-create', title: '恢复现场', goal: '核对旧目录' } })).json();
  await request.post(`${fakeApiRoot}/api/tasks/${task.taskId}/control`, { data: { commandId: 'recovery-start', revision: 1, action: 'start' } });
  await expect.poll(async () => (await (await request.get(`${fakeApiRoot}/api/tasks/${task.taskId}`)).json()).runs[0]?.stopConfirmed).toBe(true);
  const before = await (await request.get(`${fakeApiRoot}/api/tasks/${task.taskId}`)).json();
  const original = before.runs[0]; const path = join(original.directory.path, 'preserved.txt');
  writeFileSync(path, '已有用户变更');
  expect((await request.post(`${fakeApiRoot}/api/__e2e/inbox/recovery`, { data: { taskId: task.taskId } })).ok()).toBeTruthy();
  await page.goto('/'); await page.getByRole('button', { name: 'Inbox，1 项待处理', exact: true }).click();
  const drawer = page.getByRole('dialog', { name: 'Inbox', exact: true }); await drawer.locator('.inbox-item').click();
  await expect(drawer.getByRole('button', { name: '确认恢复方式', exact: true })).toBeDisabled();
  await drawer.getByRole('radio', { name: /从安全起点重新执行/ }).check();
  await drawer.getByRole('button', { name: '确认恢复方式', exact: true }).click();
  await expect(drawer).toContainText('回应已保存');
  await expect.poll(async () => (await (await request.get(`${fakeApiRoot}/api/tasks/${task.taskId}`)).json()).runs.length).toBe(2);
  const after = await (await request.get(`${fakeApiRoot}/api/tasks/${task.taskId}`)).json();
  expect(after.runs[0].sessionId).not.toBe(original.sessionId); expect(readFileSync(path, 'utf8')).toBe('已有用户变更');
});

test('Inbox 外发展示固定提交，拒绝后保留本地成果且不发布', async ({ page, request }) => {
  await resetE2eState(request);
  const title = '发布来源';
  const { workingDirectory: { path: cwd } } = await createSession(page, title);
  const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-q'); writeFileSync(join(cwd, 'publish.txt'), '固定发布成果'); git('add', '.'); git('-c', 'user.name=测试', '-c', 'user.email=test@example.invalid', 'commit', '-qm', '待发布成果');
  git('remote', 'add', 'origin', 'https://example.invalid/inbox.git');
  const commit = git('rev-parse', 'HEAD');
  await sendFromSession(page, title, '内部工具：propose_git_publish {"remote":"origin","branch":"inbox-test"}');
  await page.getByRole('button', { name: 'Inbox，1 项待处理', exact: true }).click();
  const drawer = page.getByRole('dialog', { name: 'Inbox', exact: true });
  await drawer.getByRole('button', { name: /外发授权/u }).click();
  await expect(drawer).toContainText(commit); await expect(drawer).toContainText('https://example.invalid/inbox.git');
  await drawer.getByRole('button', { name: '拒绝发布', exact: true }).click();
  await expect(drawer).toContainText('用户拒绝，未执行发布');
  expect(readFileSync(join(cwd, 'publish.txt'), 'utf8')).toBe('固定发布成果');
});

test('普通会话授权在多窗口 Inbox 同步，来源跳转不另建请求', async ({ page, context, request }) => {
  await resetE2eState(request);
  const title = 'Inbox 来源会话';
  await createSession(page, title);
  await sendFromSession(page, title, '越界写入场景');
  const source = conversation(page, title);
  await openPanel(page, 'home');
  await expect(source).not.toBeVisible();
  await expect.poll(async () => (await (await request.get(`${fakeApiRoot}/api/inbox`)).json()).pendingCount).toBe(1);
  const { items } = await (await request.get(`${fakeApiRoot}/api/inbox`)).json() as { items: InboxItem[] };
  const item = items[0]!;
  const authorization = item.authorization!;
  expect(item.taskId).toBe(null);
  expect(existsSync(authorization.targetPath)).toBe(false);
  const other = await context.newPage();
  try {
    await other.goto('/');
    const drawer = page.getByRole('dialog', { name: 'Inbox', exact: true });
    const otherDrawer = other.getByRole('dialog', { name: 'Inbox', exact: true });
    for (const window of [page, other]) {
      await window.getByRole('button', { name: 'Inbox，1 项待处理', exact: true }).click();
      await window.getByRole('dialog', { name: 'Inbox', exact: true }).getByRole('button', { name: /工具授权/u }).click();
    }

    // 请求仍待处理时验证来源入口，再从另一窗口批准。
    await drawer.getByRole('button', { name: '返回来源会话', exact: true }).click();
    await expect(drawer).not.toBeVisible();
    const card = source.getByRole('region', { name: /^工具授权：/u }).and(source.locator(`[data-request-id="${authorization.requestId}"]`));
    await expect(card).toBeVisible();
    await expect(otherDrawer.getByRole('radio', { name: /^仅这一次/u })).toBeChecked();
    await otherDrawer.getByRole('button', { name: '允许并继续', exact: true }).click();

    await expect.poll(async () => (await (await request.get(`${fakeApiRoot}/api/inbox/${item.id}`)).json()).item.authorization.status).toBe('approved');
    await expect(card).toContainText('已批准（仅这一次）');
    await expect(source.locator(`.run-trace-tool[data-tool-call-id="${authorization.toolCallId}"]`)).toHaveClass(/\bsucceeded\b/u);
    expect(readFileSync(authorization.targetPath, 'utf8')).toBe('Fake 越界写入');
    await expect(page.getByRole('button', { name: 'Inbox，0 项待处理', exact: true })).toBeVisible();
    await expect(otherDrawer).toContainText('全部处理完毕');
    await expect(otherDrawer.getByRole('button', { name: '允许并继续', exact: true })).toHaveCount(0);
  } finally { await other.close(); }
});


test('Inbox 长正文独立滚动，展开保留草稿，处理后自动顺延', async ({ page, request }, testInfo) => {
  await resetE2eState(request);
  const firstTitle = '核对资料引用范围';
  const nextTitle = '核对另一项资料';
  const evidence = Array.from({ length: 16 }, (_, index) => `资料 ${index + 1}：${'需要核对来源与引用限制。'.repeat(5)}`);
  for (const [index, question] of [[firstTitle, ...evidence].join('\n\n'), nextTitle].entries()) {
    const { task } = await (await request.post(`${fakeApiRoot}/api/tasks`, { data: { commandId: `layout-task-${index}`, title: `布局来源 ${index}`, goal: '核对资料范围' } })).json();
    const response = await request.post(`${fakeApiRoot}/api/tasks/${task.taskId}/requests`, { data: { commandId: `layout-ask-${index}`, question } });
    expect(response.ok()).toBeTruthy();
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  await page.getByRole('button', { name: 'Inbox 2', exact: true }).click();
  const mobile = page.getByRole('region', { name: 'Inbox', exact: true });
  await mobile.locator('.inbox-item').filter({ hasText: firstTitle }).click();
  const detail = mobile.getByRole('region', { name: '请求详情' });
  const submit = detail.getByRole('button', { name: '提交回应', exact: true });
  await expect(submit).toBeDisabled();
  await detail.getByRole('textbox', { name: '回应', exact: true }).fill('仅采用已授权资料摘要');
  await expect(submit).toBeEnabled();
  const before = await submit.boundingBox();
  const scroll = detail.locator('.inbox-detail-scroll');
  await detail.getByText(firstTitle, { exact: true }).click();
  await scroll.press('End');
  await expect.poll(() => scroll.evaluate(element => element.scrollTop)).toBeGreaterThan(0);
  expect(await submit.boundingBox()).toEqual(before);
  await expect(detail.getByText(evidence.at(-1)!, { exact: true })).toBeInViewport();
  await page.screenshot({ path: testInfo.outputPath('inbox-long-evidence-narrow.png'), animations: 'disabled' });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.getByRole('dialog', { name: 'Inbox', exact: true }).getByRole('button', { name: '展开到管理', exact: true }).click();
  const management = page.getByRole('main', { name: 'Inbox', exact: true });
  const managementDetail = management.getByRole('region', { name: '请求详情' });
  const reply = managementDetail.getByRole('textbox', { name: '回应', exact: true });
  await expect(reply).toHaveValue('仅采用已授权资料摘要');
  await page.screenshot({ path: testInfo.outputPath('inbox-long-evidence-management.png'), animations: 'disabled' });
  await managementDetail.getByRole('button', { name: '提交回应', exact: true }).click();
  await expect(managementDetail.getByRole('status')).toHaveText('回应已保存：仅采用已授权资料摘要');
  await expect(managementDetail.getByText(nextTitle, { exact: true })).toBeVisible();
  await expect(reply).toBeEmpty();
  await expect(page.getByRole('button', { name: 'Inbox，1 项待处理', exact: true })).toBeVisible();
});

test('Inbox 重新进入管理页只显示剩余待处理事项，全部处理后显示空状态', async ({ page, request }) => {
  await resetE2eState(request);
  const questions = ['重新进入前已处理的问题', '重新进入后剩余的问题'];
  for (const [index, question] of questions.entries()) {
    const created = await request.post(`${fakeApiRoot}/api/tasks`, { data: { commandId: `reenter-task-${index}`, title: `重新进入来源 ${index}`, goal: '核对资料' } });
    expect(created.ok()).toBeTruthy();
    const { task } = await created.json();
    expect((await request.post(`${fakeApiRoot}/api/tasks/${task.taskId}/requests`, { data: { commandId: `reenter-ask-${index}`, question } })).ok()).toBeTruthy();
  }
  await page.goto('/');
  await page.getByRole('button', { name: 'Inbox，2 项待处理', exact: true }).click();
  const drawer = page.getByRole('dialog', { name: 'Inbox', exact: true });
  await drawer.getByRole('button', { name: /^重新进入前已处理的问题/u }).click();
  await drawer.getByRole('textbox', { name: '回应', exact: true }).fill('第一项已回应');
  await drawer.getByRole('button', { name: '提交回应', exact: true }).click();
  const drawerDetail = drawer.getByRole('region', { name: '请求详情' });
  await expect(drawerDetail.getByRole('status')).toHaveText('回应已保存：第一项已回应');
  await expect(drawerDetail.getByText(questions[1], { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Inbox，1 项待处理', exact: true })).toBeVisible();
  // 桌面抽屉自动顺延，展开与重新进入管理页都只显示剩余待处理项。
  await drawer.getByRole('button', { name: '展开到管理', exact: true }).click();
  const management = page.getByRole('main', { name: 'Inbox', exact: true });
  const detail = management.getByRole('region', { name: '请求详情' });
  await expect(detail.getByText(questions[1], { exact: true })).toBeVisible();
  const navigation = page.getByRole('complementary', { name: '管理导航' });
  const enterInbox = () => navigation.getByRole('button', { name: /^Inbox/ }).click();
  await navigation.getByRole('button', { name: '任务', exact: true }).click();
  await enterInbox();
  const list = management.getByRole('region', { name: '待处理事项' });
  await expect(list.getByRole('button')).toHaveCount(1);
  await expect(detail.getByText(questions[1], { exact: true })).toBeVisible();
  await detail.getByRole('textbox', { name: '回应', exact: true }).fill('第二项已回应');
  await detail.getByRole('button', { name: '提交回应', exact: true }).click();
  await expect(detail.getByRole('status')).toHaveText('回应已保存：第二项已回应');
  await navigation.getByRole('button', { name: '任务', exact: true }).click();
  await enterInbox();
  await expect(detail.getByRole('heading', { name: '全部处理完毕', exact: true })).toBeVisible();
  await expect(list.getByRole('button')).toHaveCount(0);
  await expect(detail.getByText(questions[1], { exact: true })).toHaveCount(0);
});

test('Inbox 一次验收整体、后台成果和工作会话完成说明', async ({ page, request }) => {
  await resetE2eState(request);
  const sessionId = 'group-review-work';
  const create = async (title: string, fields: Record<string, unknown> = {}) => {
    const response = await request.post(`${fakeApiRoot}/api/tasks`, { data: { commandId: crypto.randomUUID(), title, goal: title, ...fields } });
    expect(response.ok()).toBeTruthy();
    return (await response.json()).task;
  };
  const detail = async (id: string) => (await (await request.get(`${fakeApiRoot}/api/tasks/${id}`)).json());
  const complete = async (id: string, summary: string) => {
    const { task } = await detail(id);
    const result = await request.post(`${fakeApiRoot}/api/sessions/${sessionId}/turns`, { data: {
      commandId: crypto.randomUUID(), assistantSessionId: sessionId, contextRefs: [],
      text: `内部工具：complete_task ${JSON.stringify({ taskId: id, revision: task.revision, summary })}`,
    } });
    expect(result.ok()).toBeTruthy();
    await expect.poll(async () => (await detail(id)).task.status).toBe('review');
  };
  expect((await request.post(`${fakeApiRoot}/api/sessions`, { data: { sessionId, title: '验收来源会话' } })).ok()).toBeTruthy();
  const root = await create('汇总验收', { acceptance: false });
  const artifact = await create('后台数据', { parentTaskId: root.taskId, acceptanceCriteria: '有效 JSON' });
  const report = await create('来源判断', { parentTaskId: root.taskId });
  const start = await request.post(`${fakeApiRoot}/api/tasks/${artifact.taskId}/control`, { data: { commandId: 'group-start', revision: artifact.revision, action: 'start' } });
  expect(start.ok()).toBeTruthy();
  await expect.poll(async () => (await detail(artifact.taskId)).runs[0]?.status).toBe('settled');
  const { task: settled } = await detail(artifact.taskId);
  const saved = await request.post(`${fakeApiRoot}/api/tasks/${artifact.taskId}/artifacts`, { data: {
    commandId: 'group-data', revision: settled.revision, runId: settled.currentRunId, title: '固定数据成果', text: '{"quality":42}',
  } });
  expect(saved.ok()).toBeTruthy();
  await complete(report.taskId, '已核对三份来源，资料取舍需要人工判断。');
  await complete(root.taskId, '整体结果已整合，交付汇总报告。');
  const { items } = await (await request.get(`${fakeApiRoot}/api/inbox`)).json();
  expect(items).toHaveLength(1);
  expect(items[0].taskId).toBe(root.taskId);
  expect((await request.get(`${fakeApiRoot}/api/inbox/${items[0].id}/artifact?child=${root.taskId}`)).status()).toBe(404);

  await page.goto('/');
  await page.getByRole('button', { name: 'Inbox，1 项待处理', exact: true }).click();
  const drawer = page.getByRole('dialog', { name: 'Inbox', exact: true });
  await drawer.locator('.inbox-item').click();
  await expect(drawer.locator('.inbox-request-title').getByText('整体结果已整合，交付汇总报告。', { exact: false })).toBeVisible();
  await drawer.locator('summary', { hasText: '后台数据' }).click();
  await expect(drawer.locator('summary', { hasText: '后台数据' })).toContainText('服务端自检通过');
  await expect(drawer.locator('.task-artifact-checks li.success', { hasText: '有效 JSON' })).toBeVisible();
  await expect(drawer.getByText('{"quality":42}', { exact: true })).toBeVisible();
  await drawer.locator('summary', { hasText: '来源判断' }).click();
  await expect(drawer.locator('summary', { hasText: '来源判断' })).toContainText('需要人工判断');
  await expect(drawer.getByText('已核对三份来源，资料取舍需要人工判断。', { exact: true })).toBeVisible();
  await drawer.getByRole('button', { name: '接受成果', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Inbox，0 项待处理', exact: true })).toBeVisible();
  for (const task of [root, artifact, report]) expect((await detail(task.taskId)).task.status).toBe('done');
});
