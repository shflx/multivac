import { expect, test, type Page } from '@playwright/test';
import { fakeApiRoot, openModelSettings, openPanel, resetE2eState, selectWorkspace } from './test-state.js';

async function openHome(page: Page) {
  await page.goto('/');
  // load 可能早于外壳快捷键注册，等首页草稿可编辑再按键。
  await expect(page.getByLabel('Multivac 草稿')).toBeEditable();
}

test.beforeEach(async ({ request }) => { await resetE2eState(request); });

test('快速跳转去重真实会话，键盘跨工作区导航、归档过滤和焦点返回', async ({ page, request }) => {
  const project = await (await request.post(`${fakeApiRoot}/api/projects`, { data: { name: '接口项目' } })).json();
  for (const data of [{ sessionId: 'jump-default', title: '默认接口' }, { sessionId: 'jump-project', title: 'API 导航', workspaceId: project.workspace.workspaceId }]) expect((await request.post(`${fakeApiRoot}/api/sessions`, { data })).ok()).toBe(true);
  await openHome(page);
  await expect(page.getByRole('button', { name: '快捷键', exact: true })).toBeVisible();
  await page.keyboard.press('ControlOrMeta+K');
  const palette = page.getByRole('dialog', { name: '快速跳转' });
  await expect(palette.getByRole('option').filter({ hasText: 'API 导航' })).toBeVisible();
  await page.keyboard.press('Escape');
  await openPanel(page, 'workspace');
  const composer = page.locator('.conversation-panel.active').getByLabel('Multivac 草稿');
  await composer.fill('跨项目保留的草稿');
  await page.keyboard.press('ControlOrMeta+K');
  await expect(palette.locator('.palette-title')).toHaveCount(2);
  await expect(palette.getByRole('combobox')).toBeFocused();
  await palette.getByRole('combobox').fill('api 项目');
  await expect(palette.locator('.palette-title')).toHaveCount(1);
  await page.screenshot({ path: 'test-results/quick-switcher.png' });
  await page.keyboard.press('Enter');
  await expect(page.locator('.conversation-panel.active h2')).toHaveText('API 导航');
  await page.keyboard.press('ControlOrMeta+K');
  await palette.getByRole('combobox').fill('默认接口');
  await page.keyboard.press('Enter');
  await expect(composer).toHaveValue('跨项目保留的草稿');
  await composer.focus();
  await page.keyboard.press('ControlOrMeta+K');
  await palette.getByRole('combobox').fill('不存在的内容');
  await expect(palette.locator('.palette-title')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(composer).toBeFocused();
  expect((await request.post(`${fakeApiRoot}/api/sessions/jump-project/archive`)).ok()).toBe(true);
  await page.keyboard.press('ControlOrMeta+K');
  await expect(palette.locator('.palette-title')).toHaveCount(1);
});

test('面板跳转沿注册页面导航，未保存修改先确认', async ({ page }) => {
  await openHome(page);
  await openModelSettings(page);
  await page.getByRole('button', { name: '编辑', exact: true }).click();
  await page.getByLabel('显示名称').fill('未保存的模型');
  await page.keyboard.press('ControlOrMeta+G');
  const palette = page.getByRole('dialog', { name: '面板跳转' });
  await palette.getByRole('combobox').fill('最近');
  await expect(palette.getByRole('option')).toHaveCount(1);
  await page.keyboard.press('Enter');
  const confirm = page.getByRole('dialog', { name: '放弃未保存的更改？' });
  await confirm.getByRole('button', { name: '继续编辑' }).click();
  await expect(page.getByLabel('显示名称')).toHaveValue('未保存的模型');
  await page.keyboard.press('ControlOrMeta+G');
  await palette.getByRole('combobox').fill('最近');
  await page.keyboard.press('Enter');
  await confirm.getByRole('button', { name: '放弃并离开' }).click();
  await expect(page.getByRole('heading', { name: '偏好', level: 1 })).toBeVisible();
});

test('侧栏收起时顶部展示最近十个真实会话，按活动排序并去重，键盘可直接跳转', async ({ page, request }, testInfo) => {
  const project = await (await request.post(`${fakeApiRoot}/api/projects`, { data: { name: '跳转项目' } })).json();
  for (let index = 0; index < 12; index += 1) {
    const response = await request.post(`${fakeApiRoot}/api/sessions`, { data: { sessionId: `recent-jump-${index}`, title: `最近跳转 ${index}`, ...(index % 2 ? { workspaceId: project.workspace.workspaceId } : {}) } });
    expect(response.ok()).toBeTruthy();
  }
  expect((await request.post(`${fakeApiRoot}/api/sessions/recent-jump-11/archive`)).ok()).toBeTruthy();
  // 侧栏“最近”的天数偏好不影响快速跳转的最近十项。
  expect((await request.patch(`${fakeApiRoot}/api/preferences`, { data: { recentDays: 0 } })).ok()).toBeTruthy();
  await openHome(page);
  await openPanel(page, 'workspace');
  await page.keyboard.press('ControlOrMeta+K');
  const palette = page.getByRole('dialog', { name: '快速跳转' });
  await palette.getByRole('combobox').fill('最近跳转 0');
  // “0”也匹配“10”，同级结果按活动时间排列。用键盘明确选中目标会话。
  const first = palette.getByRole('option').filter({ hasText: '最近跳转 0' });
  await expect(first).toBeVisible();
  await expect(palette.getByRole('option')).toHaveCount(2);
  if (await first.getAttribute('aria-selected') !== 'true') await page.keyboard.press('ArrowDown');
  await expect(first).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('Enter');
  const panel = page.locator('.conversation-panel[data-session-id="recent-jump-0"]');
  await expect(panel).toBeVisible();
  await expect(panel.getByLabel('Multivac 草稿')).toBeFocused();
  await panel.getByLabel('Multivac 草稿').fill('让较早创建的会话产生最新活动');
  await panel.getByLabel('发送消息').click();
  await expect(panel.locator('article.chat-row.assistant').last().getByText('Fake Multivac 已处理当前消息。', { exact: true })).toBeVisible();
  await panel.getByLabel('Multivac 草稿').fill('保留当前草稿');
  const rail = page.getByRole('complementary', { name: '工作区会话导航' });
  if (await rail.isVisible()) await page.keyboard.press('ControlOrMeta+B');
  await expect(rail).toBeHidden();
  await page.keyboard.press('ControlOrMeta+K');
  await expect(palette.locator('.palette-title')).toHaveCount(11);
  await expect(palette.locator('.palette-group').first()).toHaveText('最近会话');
  const titles = palette.locator('.palette-title').locator('strong');
  await expect(titles).toHaveText([
    '最近跳转 0', '最近跳转 10', '最近跳转 9', '最近跳转 8', '最近跳转 7',
    '最近跳转 6', '最近跳转 5', '最近跳转 4', '最近跳转 3', '最近跳转 2', '最近跳转 1',
  ]);
  await expect(palette.getByRole('option').filter({ hasText: '最近跳转 9' })).toContainText('跳转项目');
  await expect(palette).not.toContainText('最近跳转 11');
  await page.screenshot({ path: testInfo.outputPath('recent-ten.png') });
  await page.keyboard.press('ArrowDown'); await page.keyboard.press('Enter');
  await expect(page.locator('.conversation-panel.active h2')).toHaveText('最近跳转 10');
  await expect(rail).toBeHidden();
  await page.keyboard.press('ControlOrMeta+K');
  await palette.getByRole('combobox').fill('最近跳转 0');
  await expect(palette.locator('.palette-title')).toHaveCount(2);
  await expect(first).toHaveCount(1);
  if (await first.getAttribute('aria-selected') !== 'true') await page.keyboard.press('ArrowDown');
  await expect(first).toHaveAttribute('aria-selected', 'true');
  await expect(palette.locator('.palette-group')).toHaveCount(0);
  await page.keyboard.press('Enter');
  await expect(panel.getByLabel('Multivac 草稿')).toHaveValue('保留当前草稿');
});

test('较窄窗口从简短单行进展区分会话，不撑高行高也不直接展示回复原文', async ({ page, request }) => {
  await page.setViewportSize({ width: 780, height: 640 });
  const entries = [
    { title: '任务核对 1', hint: '排查模型配置同步失败' },
    { title: '任务核对 2', hint: '补充日常事项日期测试' },
    { title: '任务核对 3', hint: '核对配置与工作目录'.repeat(15) },
    { title: '任务核对 4', hint: 'ConfigurationSyncWithoutSeparators'.repeat(5) },
    { title: '任务核对 5', hint: `/workspace/${'modules/assistant/very-long-directory-name/'.repeat(5)}result.json` },
  ].map((entry, index) => ({ ...entry, sessionId: `progress-${index + 1}` }));
  for (const { sessionId, title } of entries) {
    expect((await request.post(`${fakeApiRoot}/api/sessions`, { data: { sessionId, title } })).ok()).toBe(true);
  }
  await openHome(page);
  const composer = page.getByLabel('Multivac 草稿');
  await composer.focus();
  await page.keyboard.press('ControlOrMeta+K');
  const palette = page.getByRole('dialog', { name: '快速跳转' });
  const input = palette.getByRole('combobox');
  const options = palette.getByRole('option').filter({ has: page.locator('.palette-title') });
  const row = (title: string) => options.filter({ has: page.locator('.palette-title strong').filter({ hasText: new RegExp(`^${title}$`) }) });
  await expect(options).toHaveCount(entries.length);
  await expect(palette.locator('.palette-progress')).toHaveCount(0);
  expect((await request.post(`${fakeApiRoot}/api/__e2e/assistant/prompt-completion/arm`)).ok()).toBe(true);
  const running = entries.map(({ sessionId, hint }) => request.post(`${fakeApiRoot}/api/sessions/${sessionId}/turns`, {
    data: { commandId: crypto.randomUUID(), assistantSessionId: sessionId, text: hint, contextRefs: [] },
  }));
  try {
    await expect(row(entries[0]!.title)).toContainText(entries[0]!.hint);
    await expect(row(entries[1]!.title)).toContainText(entries[1]!.hint);
    await input.fill('排查模型配置同步失败');
    await expect(options).toHaveCount(0);
    await input.fill('任务核对');
    await expect(options.locator('.palette-progress')).toHaveCount(entries.length);
    await expect(palette.getByRole('img', { name: '会话状态：处理中' })).toHaveCount(entries.length);
    await expect(palette.locator('.palette-progress-preview')).toHaveCount(0);

    const height = (await row(entries[0]!.title).boundingBox())!.height;
    // 所有条目保持紧凑单行：说明位于标题与右侧状态之间的空闲区域，超长时省略且不撑高行高。
    for (const entry of entries) {
      const active = row(entry.title);
      expect((await active.boundingBox())!.height).toBe(height);
      const titleBox = (await active.locator('.palette-title').boundingBox())!;
      const progressBox = (await active.locator('.palette-progress').boundingBox())!;
      const metaBox = (await active.locator('.palette-meta').boundingBox())!;
      expect(progressBox.x).toBeGreaterThanOrEqual(titleBox.x + titleBox.width);
      expect(metaBox.x).toBeGreaterThanOrEqual(progressBox.x + progressBox.width);
      expect(Math.abs(progressBox.y - titleBox.y)).toBeLessThan(8);
    }
    expect(await palette.locator('.palette-list').evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
    expect(await palette.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
    await page.keyboard.press('Escape');
    await expect(composer).toBeFocused();
    await page.keyboard.press('ControlOrMeta+K');
    await input.fill(entries[4]!.title);
    await page.keyboard.press('Enter');
    await expect(page.locator('.conversation-panel.active h2')).toHaveText(entries[4]!.title);
  } finally {
    await request.post(`${fakeApiRoot}/api/__e2e/assistant/prompt-completion/release`);
    await Promise.allSettled(running);
  }
  for (const response of await Promise.all(running)) expect(response.ok()).toBe(true);
  await page.keyboard.press('ControlOrMeta+K');
  // 结束且无摘要模型时保留简短目标，不直接替换成最新助手回复原文。
  await expect(row(entries[0]!.title).locator('.palette-progress')).toHaveText(entries[0]!.hint);
  await expect(row(entries[0]!.title).getByRole('img', { name: '会话状态：未查看' })).toBeVisible();
});

test('项目内保留匹配项默认选择，搜索栏与 ⌘↵ 可新建，空输入沿用命名对话框', async ({ page, request }) => {
  const project = await (await request.post(`${fakeApiRoot}/api/projects`, { data: { name: '接口项目' } })).json();
  const workspaceId = project.workspace.workspaceId;
  expect((await request.post(`${fakeApiRoot}/api/sessions`, { data: { sessionId: 'jump-existing', title: '接口原会话', workspaceId } })).ok()).toBe(true);
  await openHome(page);
  const palette = page.getByRole('dialog', { name: '快速跳转' });
  const input = palette.getByRole('combobox');
  await page.keyboard.press('ControlOrMeta+K');
  await input.fill('接口原会话');
  await expect(palette.getByRole('option', { selected: true })).toContainText('接口原会话');
  await input.press('Enter');
  await expect(page.locator('.conversation-panel.active h2')).toHaveText('接口原会话');
  await page.keyboard.press('ControlOrMeta+K');
  const createTrigger = palette.getByRole('button', { name: /新建会话.*接口项目/ });
  await expect(createTrigger).toBeVisible();
  await expect(palette.getByRole('option', { name: /新建会话/ })).toHaveCount(0);
  await createTrigger.click();
  const dialog = page.getByRole('dialog', { name: '新建会话' });
  await expect(dialog).toHaveAccessibleDescription(/接口项目/);
  await expect(dialog.getByRole('button', { name: '创建', exact: true })).toBeDisabled();
  await dialog.getByLabel('会话名称').fill('新的项目会话');
  await dialog.getByRole('button', { name: '创建', exact: true }).click();
  await expect(page.locator('.conversation-panel.active h2')).toHaveText('新的项目会话');
  await page.keyboard.press('ControlOrMeta+K');
  await input.fill('  接口  ');
  await expect(palette.getByRole('option', { selected: true })).toContainText('接口原会话');
  await input.press('ControlOrMeta+Enter');
  await expect(page.locator('.conversation-panel.active h2')).toHaveText('接口');
  const { sessions } = await (await request.get(`${fakeApiRoot}/api/sessions?workspace=all`)).json();
  expect(sessions).toMatchObject(['接口原会话', '新的项目会话', '接口'].map(title => ({ title, workspaceId })));
});

test('最近视图无匹配时在日常新建，失败保留搜索词且可重试', async ({ page, request }) => {
  const project = await (await request.post(`${fakeApiRoot}/api/projects`, { data: { name: '来源项目' } })).json();
  expect((await request.post(`${fakeApiRoot}/api/sessions`, { data: { sessionId: 'jump-recent', title: '最近的项目会话', workspaceId: project.workspace.workspaceId } })).ok()).toBe(true);
  await openHome(page);
  await openPanel(page, 'workspace');
  const recent = page.locator('.rail-group[data-workspace-id="recent"]');
  await selectWorkspace(page, '最近');
  await recent.getByRole('button', { name: '最近的项目会话', exact: true }).click();
  await expect(recent.locator('.rail-folder')).toHaveClass(/active/);
  await page.keyboard.press('ControlOrMeta+K');
  const palette = page.getByRole('dialog', { name: '快速跳转' });
  const input = palette.getByRole('combobox');
  await input.fill('长'.repeat(81));
  await expect(palette.getByRole('alert')).toContainText('80');
  await expect(palette.getByRole('option')).toHaveCount(0);
  await input.fill('无匹配的名称');
  await expect(palette.getByRole('option', { selected: true })).toContainText('日常');
  await page.route('**/api/sessions', route => route.fulfill({ status: 500, json: { message: '创建失败' } }), { times: 1 });
  await input.press('Enter');
  await expect(palette.getByRole('alert')).toBeVisible();
  await expect(input).toHaveValue('无匹配的名称');
  await input.press('Enter');
  await expect(page.locator('.conversation-panel.active h2')).toHaveText('无匹配的名称');
  const { sessions } = await (await request.get(`${fakeApiRoot}/api/sessions?workspace=all`)).json();
  expect(sessions).toMatchObject([{}, { title: '无匹配的名称', workspaceId: 'default' }]);
});

test('记住的工作区无法确认时不回退创建，仍可跳转已有会话', async ({ page, request }) => {
  expect((await request.post(`${fakeApiRoot}/api/sessions`, { data: { sessionId: 'jump-safe', title: '安全跳转' } })).ok()).toBe(true);
  await page.addInitScript(() => localStorage.setItem('multivac.workspace.current', 'missing-project'));
  await openHome(page);
  await page.keyboard.press('ControlOrMeta+K');
  const palette = page.getByRole('dialog', { name: '快速跳转' });
  await expect(palette.getByRole('alert')).toContainText('无法确定新建目标');
  await expect(palette.getByRole('option')).toHaveCount(1);
  await page.keyboard.press('Enter');
  await expect(page.locator('.conversation-panel.active h2')).toHaveText('安全跳转');
});
