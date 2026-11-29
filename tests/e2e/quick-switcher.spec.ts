import { expect, test } from '@playwright/test';
import { fakeApiRoot, openModelSettings, openPanel, resetE2eState } from './test-state.js';

test.beforeEach(async ({ request }) => { await resetE2eState(request); });

test('快速跳转去重真实会话，键盘跨工作区导航、归档过滤和焦点返回', async ({ page, request }) => {
  const project = await (await request.post(`${fakeApiRoot}/api/projects`, { data: { name: '接口项目' } })).json();
  for (const data of [{ sessionId: 'jump-default', title: '默认接口' }, { sessionId: 'jump-project', title: 'API 导航', workspaceId: project.workspace.workspaceId }]) expect((await request.post(`${fakeApiRoot}/api/sessions`, { data })).ok()).toBe(true);
  await page.goto('/');
  await page.keyboard.press('ControlOrMeta+K');
  const palette = page.getByRole('dialog', { name: '快速跳转' });
  await expect(palette.getByRole('option').filter({ hasText: 'API 导航' })).toBeVisible();
  await page.keyboard.press('Escape');
  await openPanel(page, 'workspace');
  const composer = page.locator('.conversation-panel.active').getByLabel('Multivac 草稿');
  await composer.fill('跨项目保留的草稿');
  await page.keyboard.press('ControlOrMeta+K');
  await expect(palette.getByRole('option')).toHaveCount(2);
  await expect(palette.getByRole('combobox')).toBeFocused();
  await palette.getByRole('combobox').fill('api 项目');
  await expect(palette.getByRole('option')).toHaveCount(1);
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
  await expect(palette.getByRole('option')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(composer).toBeFocused();
  expect((await request.post(`${fakeApiRoot}/api/sessions/jump-project/archive`)).ok()).toBe(true);
  await page.keyboard.press('ControlOrMeta+K');
  await expect(palette.getByRole('option')).toHaveCount(1);
});

test('面板跳转沿注册页面导航，未保存修改先确认', async ({ page }) => {
  await page.goto('/');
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

test('侧栏收起时顶部展示最近五个真实会话，按活动排序并去重，键盘可直接跳转', async ({ page, request }, testInfo) => {
  const project = await (await request.post(`${fakeApiRoot}/api/projects`, { data: { name: '跳转项目' } })).json();
  for (let index = 0; index < 7; index += 1) {
    const response = await request.post(`${fakeApiRoot}/api/sessions`, { data: { sessionId: `recent-jump-${index}`, title: `最近跳转 ${index}`, ...(index % 2 ? { workspaceId: project.workspace.workspaceId } : {}) } });
    expect(response.ok()).toBeTruthy();
  }
  expect((await request.post(`${fakeApiRoot}/api/sessions/recent-jump-6/archive`)).ok()).toBeTruthy();
  // 侧栏“最近”的天数偏好不影响快速跳转的最近五项。
  expect((await request.patch(`${fakeApiRoot}/api/preferences`, { data: { recentDays: 0 } })).ok()).toBeTruthy();
  await page.goto('/'); await openPanel(page, 'workspace');
  await page.keyboard.press('ControlOrMeta+K');
  const palette = page.getByRole('dialog', { name: '快速跳转' });
  await palette.getByRole('combobox').fill('最近跳转 0');
  await expect(palette.getByRole('option').filter({ hasText: '最近跳转 0' })).toBeVisible();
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
  await expect(palette.getByRole('option')).toHaveCount(6);
  await expect(palette.locator('.palette-group').first()).toHaveText('最近会话');
  const titles = palette.getByRole('option').locator('strong');
  await expect(titles).toHaveText(['最近跳转 0', '最近跳转 5', '最近跳转 4', '最近跳转 3', '最近跳转 2', '最近跳转 1']);
  await expect(palette.getByRole('option').nth(1)).toContainText('跳转项目');
  await expect(palette).not.toContainText('最近跳转 6');
  await page.screenshot({ path: testInfo.outputPath('recent-five.png') });
  await page.keyboard.press('ArrowDown'); await page.keyboard.press('Enter');
  await expect(page.locator('.conversation-panel.active h2')).toHaveText('最近跳转 5');
  await expect(rail).toBeHidden();
  await page.keyboard.press('ControlOrMeta+K');
  await palette.getByRole('combobox').fill('最近跳转 0');
  await expect(palette.getByRole('option')).toHaveCount(1);
  await expect(palette.locator('.palette-group')).toHaveCount(0);
  await page.keyboard.press('Enter');
  await expect(panel.getByLabel('Multivac 草稿')).toHaveValue('保留当前草稿');
});

test('较窄窗口从真实进展区分会话，长提示可预览、滚动和键盘跳转', async ({ page, request }) => {
  await page.setViewportSize({ width: 780, height: 640 });
  const entries = [
    { title: '任务核对 1', hint: '排查模型配置同步失败' },
    { title: '任务核对 2', hint: '补充日常事项日期测试' },
    { title: '任务核对 3', hint: '核对配置与工作目录'.repeat(130) },
    { title: '任务核对 4', hint: 'ConfigurationSyncWithoutSeparators'.repeat(32) },
    { title: '任务核对 5', hint: `/workspace/${'modules/assistant/very-long-directory-name/'.repeat(25)}result.json` },
  ].map((entry, index) => ({ ...entry, sessionId: `progress-${index + 1}` }));
  for (const { sessionId, title } of entries) {
    expect((await request.post(`${fakeApiRoot}/api/sessions`, { data: { sessionId, title } })).ok()).toBe(true);
  }
  await page.goto('/');
  const composer = page.getByLabel('Multivac 草稿');
  await composer.focus();
  await page.keyboard.press('ControlOrMeta+K');
  const palette = page.getByRole('dialog', { name: '快速跳转' });
  const input = palette.getByRole('combobox');
  const options = palette.getByRole('option');
  const preview = palette.getByRole('region', { name: '完整进展提示' });
  const row = (title: string) => options.filter({ has: page.locator('.palette-title strong').filter({ hasText: new RegExp(`^${title}$`) }) });
  await expect(options).toHaveCount(entries.length);
  await expect(palette.locator('.palette-progress')).toHaveCount(0);
  expect((await request.post(`${fakeApiRoot}/api/__e2e/assistant/prompt-completion/arm`)).ok()).toBe(true);
  const running = entries.map(({ sessionId, hint }) => request.post(`${fakeApiRoot}/api/sessions/${sessionId}/turns`, {
    data: { commandId: `run-${sessionId}`, assistantSessionId: sessionId, text: hint, contextRefs: [] },
  }));
  try {
    await expect(row(entries[0]!.title)).toContainText(entries[0]!.hint);
    await expect(row(entries[1]!.title)).toContainText(entries[1]!.hint);
    await input.fill('排查模型配置同步失败');
    await expect(options).toHaveCount(0);
    await input.fill('任务核对');
    await expect(options.locator('.palette-progress')).toHaveCount(entries.length);
    await expect(palette.getByRole('img', { name: '会话状态：处理中' })).toHaveCount(entries.length);

    const height = (await row(entries[0]!.title).boundingBox())!.height;
    // 搜索结果按既有顺序排序。先用鼠标选中短提示，再逐项用方向键选中三种长提示。
    await row(entries[1]!.title).hover();
    await expect(row(entries[1]!.title)).toHaveAttribute('aria-selected', 'true');
    await expect(preview).toHaveCount(0);
    const longRows = await options.locator('strong').allTextContents();
    const selected = longRows.indexOf(entries[1]!.title);
    for (let offset = 1; offset < longRows.length; offset += 1) {
      await page.keyboard.press('ArrowDown');
      const entry = entries.find(item => item.title === longRows[(selected + offset) % longRows.length])!;
      const active = row(entry.title);
      await expect(active).toHaveAttribute('aria-selected', 'true');
      if (entry.hint.length < 100) continue;
      expect((await active.boundingBox())!.height).toBe(height);
      await expect(active.locator('strong')).toBeVisible();
      await expect(active.getByRole('img', { name: '会话状态：处理中' })).toBeVisible();
      expect(await active.locator('.palette-progress').evaluate(node => node.scrollWidth > node.clientWidth && getComputedStyle(node).textOverflow === 'ellipsis')).toBe(true);
      await expect(preview).toHaveText(entry.hint);
      expect(await preview.evaluate(node => node.scrollWidth <= node.clientWidth && node.scrollHeight > node.clientHeight)).toBe(true);
    }
    await page.keyboard.press('ArrowUp');
    const previous = entries.find(item => item.title === longRows[(selected + longRows.length - 2) % longRows.length])!;
    await expect(row(previous.title)).toHaveAttribute('aria-selected', 'true');
    expect(await palette.locator('.palette-list').evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
    expect(await palette.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
    await row(entries[4]!.title).hover();
    await expect(preview).toHaveText(entries[4]!.hint);
    await expect(input).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    await expect(preview).toBeFocused();
    await page.keyboard.press('PageDown');
    await expect.poll(() => preview.evaluate(node => node.scrollTop)).toBeGreaterThan(0);
    await page.keyboard.press('Escape');
    await expect(composer).toBeFocused();
    await page.keyboard.press('ControlOrMeta+K');
    await input.fill(entries[4]!.title);
    await expect(preview).toHaveText(entries[4]!.hint);
    await page.keyboard.press('Enter');
    await expect(page.locator('.conversation-panel.active h2')).toHaveText(entries[4]!.title);
  } finally {
    await request.post(`${fakeApiRoot}/api/__e2e/assistant/prompt-completion/release`);
    await Promise.allSettled(running);
  }
  for (const response of await Promise.all(running)) expect(response.ok()).toBe(true);
  await page.keyboard.press('ControlOrMeta+K');
  await expect(row(entries[0]!.title).locator('.palette-progress')).toHaveText('Fake Multivac 已处理当前消息。');
  await expect(row(entries[0]!.title).getByRole('img', { name: '会话状态：未查看' })).toBeVisible();
});
