import { expect, test, type Page } from '@playwright/test';
import sharp from 'sharp';
import type { DailyDraft } from '@multivac/contracts';
import { ensureWorkspaceRail, expectTurnRunning, expectTurnSettled, fakeApiRoot, openPanel, resetE2eState, workspaceRail } from './test-state.js';

async function switchWorkspace(page: Page, name: string) {
  await ensureWorkspaceRail(page);
  await workspaceRail(page).getByRole('button', { name: new RegExp(`^${name}`) }).click();
}

test.beforeEach(async ({ request }) => resetE2eState(request));

test('项目工作会话可以从 + 和 # 引用多个日常事项，刷新后恢复草稿与历史', async ({ page, request }) => {
  const projectResponse = await request.post(`${fakeApiRoot}/api/projects`, { data: { name: '事项引用项目' } });
  expect(projectResponse.status()).toBe(201);
  const { project: { projectId }, workspace: { workspaceId } } = await projectResponse.json();
  const sessionId = crypto.randomUUID();
  expect((await request.post(`${fakeApiRoot}/api/sessions`, { data: { sessionId, workspaceId, title: '事项引用工作会话' } })).status()).toBe(201);
  const other = await request.post(`${fakeApiRoot}/api/projects`, { data: { name: '另一个项目' } });
  expect(other.status()).toBe(201);
  const { project: { projectId: otherProjectId } } = await other.json();
  const work = `${fakeApiRoot}/api/sessions/${sessionId}`;
  const item: DailyDraft = { title: '修复搜索框焦点', projectId, date: '2026-05-01', time: null, deadline: null, important: true, source: { label: '原话', quote: '搜索时焦点不要跳走。' } };
  const png = await sharp({ create: { width: 24, height: 16, channels: 3, background: '#f97316' } }).png().toBuffer();
  const uploaded = await request.post(`${fakeApiRoot}/api/daily/images`, { data: { name: '焦点截图.png', data: png.toString('base64') } });
  expect(uploaded.ok()).toBe(true);
  const dailyImage = await uploaded.json();
  const daily = (data: unknown) => request.post(`${fakeApiRoot}/api/daily`, { data });
  const create = await daily({ commandId: crypto.randomUUID(), kind: 'create', items: [{ ...item, images: [dailyImage] },
    { ...item, title: '完善窄屏标签' }, { ...item, title: '其他项目不应显示', projectId: otherProjectId },
    { ...item, title: '已完成不应显示' },
  ] });
  expect(create.ok()).toBe(true);
  const { items } = await create.json();
  expect((await daily({ commandId: crypto.randomUUID(), kind: 'complete', id: items[3].id, revision: 1, completed: true })).ok()).toBe(true);
  const panel = page.locator(`.conversation-panel[data-session-id="${sessionId}"]`);
  const openWork = async () => {
    if (await panel.isVisible()) return;
    await openPanel(page, 'workspace');
    await switchWorkspace(page, '事项引用项目');
    if (!await panel.isVisible()) await workspaceRail(page).getByRole('button', { name: '事项引用工作会话', exact: true }).click();
  };
  await page.goto('/');
  await openWork();
  const draft = panel.getByRole('textbox', { name: 'Multivac 草稿' });
  const list = panel.getByRole('listbox', { name: '日常事项' });
  const tags = panel.locator('.assistant-composer').getByRole('group', { name: '引用的日常事项' });
  await expect(draft).toBeEditable();
  await panel.getByRole('button', { name: '添加材料' }).click();
  await expect(panel.getByRole('menuitem', { name: /添加图片/ })).toBeVisible();
  await panel.getByRole('menuitem', { name: /引用日常事项/ }).click();
  await expect(list.getByRole('option')).toHaveCount(2);
  await panel.getByRole('textbox', { name: '搜索日常事项' }).fill('焦点');
  await list.getByRole('option', { name: '修复搜索框焦点' }).click();
  await draft.press('#');
  await expect(list.getByRole('option', { name: '完善窄屏标签' })).toBeVisible();
  await page.keyboard.insertText('不存在');
  await expect(list).toBeHidden();
  await expect(draft).toHaveValue('#不存在');
  const prefix = '复述本轮日常事项 ';
  const suffix = '并给出建议';
  const inlineHash = async () => {
    await draft.fill(prefix + suffix);
    await draft.evaluate((element: HTMLTextAreaElement, offset) => element.setSelectionRange(offset, offset), prefix.length);
    await draft.press('#');
    await expect(draft).toHaveValue(`${prefix}#${suffix}`);
    await expect(draft).toHaveJSProperty('selectionStart', prefix.length + 1);
    await expect(list.getByRole('option', { name: '完善窄屏标签' })).toBeVisible();
  };
  await inlineHash();
  await draft.press('Escape');
  await expect(list).toBeHidden();
  await expect(draft).toHaveValue(`${prefix}#${suffix}`);
  await expect(draft).toHaveJSProperty('selectionStart', prefix.length + 1);
  await expect(draft).toHaveJSProperty('selectionEnd', prefix.length + 1);
  await inlineHash();
  await draft.press('Home');
  await expect(list).toBeHidden();
  await expect(draft).toHaveValue(`${prefix}#${suffix}`);
  await expect(draft).toHaveJSProperty('selectionStart', 0);
  await expect(tags.getByText('完善窄屏标签')).toHaveCount(0);
  await inlineHash();
  await page.keyboard.insertText('窄');
  await page.keyboard.insertText('屏');
  await expect(draft).toHaveValue(`${prefix}#窄屏${suffix}`);
  await expect(draft).toHaveJSProperty('selectionStart', prefix.length + '#窄屏'.length);
  await expect(list.getByRole('option')).toHaveCount(1);
  await draft.press('ArrowDown');
  await draft.press('Enter');
  await expect(tags.getByText('完善窄屏标签')).toBeVisible();
  await expect(draft).toHaveValue(prefix + suffix);
  await expect(draft).toHaveJSProperty('selectionStart', prefix.length);
  await expect(draft).toHaveJSProperty('selectionEnd', prefix.length);
  await expect.poll(async () => (await (await request.get(`${work}/page-state`)).json()).dailyItems?.length).toBe(2);
  await page.reload();
  await expect(page.locator('.assistant-composer:visible').first()).toBeVisible();
  await openWork();
  await expect(tags.getByText('修复搜索框焦点')).toBeVisible();
  await expect(tags.getByText('完善窄屏标签')).toBeVisible();
  await draft.press('Enter');
  await expectTurnSettled(panel);
  const sent = panel.locator('.chat-row.user').getByRole('group', { name: '引用的日常事项' });
  await expect(sent.getByText('修复搜索框焦点')).toBeVisible();
  await expect(sent.getByText('完善窄屏标签')).toBeVisible();
  await expect(panel.locator('.chat-row.assistant').last()).toContainText('修复搜索框焦点；完善窄屏标签（收到 1 张图片）');
  const historyImage = panel.locator('.chat-row.user .message-image img');
  await expect(historyImage).toHaveCount(1);
  const src = await historyImage.getAttribute('src');
  expect(src).toMatch(new RegExp(`/api/sessions/${sessionId}/images/[a-f0-9]{64}/content`));
  const content = await request.get(`${fakeApiRoot}${src}`);
  expect(content.ok()).toBe(true);
  expect(await content.body()).toEqual(png);
  await expect(tags).toBeHidden();
  await page.reload();
  await expect(page.locator('.assistant-composer:visible').first()).toBeVisible();
  await openWork();
  await expect(sent.getByText('完善窄屏标签')).toBeVisible();
  await expect(sent.getByText('修复搜索框焦点')).toBeVisible();
  await expect(historyImage).toHaveAttribute('src', src!);
  await expect.poll(() => historyImage.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(24);
  const original = (await (await request.get(`${fakeApiRoot}/api/daily?view=today&zone=UTC`)).json()).items.find((entry: { id: string }) => entry.id === items[0].id);
  expect(original).toEqual(items[0]);

  await page.setViewportSize({ width: 800, height: 850 });
  await draft.press('#');
  await expect(list.getByRole('option', { name: '修复搜索框焦点' })).toBeVisible();
  const bounds = (await list.boundingBox())!;
  expect(bounds.x).toBeGreaterThanOrEqual(0);
  expect(bounds.x + bounds.width).toBeLessThanOrEqual(800);
  await list.getByRole('option', { name: '修复搜索框焦点' }).click();
  await expect(tags.getByText('修复搜索框焦点')).toBeVisible();
  await draft.press('Backspace');
  await expect(tags).toBeHidden();

  await test.step('运行中立即插入被拒绝，草稿与手贴图刷新后仍在', async () => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await draft.fill('运行中调整场景：等待追加');
    await draft.press('Enter');
    await expectTurnRunning(panel);
    await expect(panel.locator('[data-tool-call-id^="steer-first-"]')).toBeVisible();

    const text = '保留拒绝的追加草稿';
    await draft.fill(text);
    await panel.getByRole('button', { name: '添加材料' }).click();
    await panel.getByRole('menuitem', { name: /引用日常事项/ }).click();
    await list.getByRole('option', { name: '修复搜索框焦点' }).click();
    const upload = page.waitForResponse(response => response.url() === `${work}/images` && response.request().method() === 'POST');
    await draft.evaluate((element, base64) => {
      const transfer = new DataTransfer();
      transfer.items.add(new File([Uint8Array.from(atob(base64), char => char.charCodeAt(0))], '手贴截图.png', { type: 'image/png' }));
      element.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: transfer }));
    }, png.toString('base64'));
    const imageResponse = await upload;
    expect(imageResponse.ok()).toBe(true);
    const { id: imageId } = await imageResponse.json();
    const tile = panel.getByRole('button', { name: '查看图片 手贴截图.png', exact: true });
    await expect(tile).toBeVisible();

    const message = '当前模型不支持图片输入或能力未确定，请核对模型配置；图片未发送。';
    // Fake 支持图片；在 HTTP 边界模拟真实拒绝，不把追加送到服务端创建回执。
    await page.route(`${work}/turns`, route => route.fulfill({ status: 400, json: { error: { code: 'INVALID_REQUEST', message } } }), { times: 1 });
    const rejection = page.waitForResponse(response => response.url() === `${work}/turns` && response.status() === 400);
    await draft.press('ControlOrMeta+Enter');
    const command = (await rejection).request().postDataJSON();
    expect(command).toMatchObject({ text, streamingBehavior: 'steer', imageIds: [imageId], contextRefs: [{ kind: 'daily-items', itemIds: [items[0].id] }] });
    await expect(panel.getByText(message, { exact: true })).toBeVisible();
    await expect(draft).toHaveValue(text);
    await expect(tags.getByText('修复搜索框焦点')).toBeVisible();
    await expect(tile).toBeVisible();

    await page.reload();
    await expect(page.locator('.assistant-composer:visible').first()).toBeVisible();
    await openWork();
    await expect(draft).toHaveValue(text);
    await expect(tags.getByText('修复搜索框焦点')).toBeVisible();
    await expect(tile).toBeVisible();
    await expect.poll(() => tile.locator('img').evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(24);
  });

  await test.step('立即插入在途只改正文，下一条不再发送已接受的事项和贴图', async () => {
    await expectTurnRunning(panel);
    const firstText = '立即插入带图的事项';
    const nextText = '在途编辑的下一句';
    const turns = `${work}/turns`;
    const release = Promise.withResolvers<void>();
    let accepted = false;
    // 真实交给 fake 执行器，只延后向页面交付成功回执。
    await page.route(turns, async route => {
      const response = await route.fetch();
      accepted = response.ok() && (await response.json()).terminalOutcome === 'accepted';
      await release.promise;
      await route.fulfill({ response });
    }, { times: 1 });
    await draft.fill(firstText);
    const steer = page.waitForResponse(response => response.url() === turns && response.request().postDataJSON()?.text === firstText);
    try {
      await draft.press('ControlOrMeta+Enter');
      await expect.poll(() => accepted).toBe(true);
      await draft.fill(nextText);
    } finally {
      release.resolve();
    }
    const first = await steer;
    expect(first.request().postDataJSON()).toMatchObject({
      streamingBehavior: 'steer',
      contextRefs: [{ kind: 'daily-items', itemIds: [items[0].id] }],
      imageIds: [expect.any(String)],
    });
    await expect(panel.locator('.chat-row.assistant').last()).toContainText(`已按调整处理：${firstText}`);
    await expect(panel.getByRole('button', { name: '取消当前处理', exact: true })).toHaveCount(0);
    await expect(draft).toHaveValue(nextText);
    const sending = page.waitForResponse(response => response.url() === turns && response.request().postDataJSON()?.text === nextText);
    await draft.press('Enter');
    const next = await sending;
    expect(next.ok()).toBe(true);
    expect(next.request().postDataJSON()).toMatchObject({ contextRefs: [], imageIds: [] });
    await expectTurnSettled(panel);
    const nextMessage = panel.locator('.chat-row.user').filter({ hasText: nextText });
    await expect(nextMessage).toHaveCount(1);
    await expect(nextMessage.getByRole('group', { name: '引用的日常事项' })).toHaveCount(0);
    await expect(nextMessage.locator('.message-image')).toHaveCount(0);
  });
});

test('不属于项目的工作会话没有日常事项入口，# 仍是普通字符', async ({ page, request }) => {
  const sessionId = crypto.randomUUID();
  expect((await request.post(`${fakeApiRoot}/api/sessions`, { data: { sessionId, title: '无项目会话' } })).status()).toBe(201);
  await page.goto('/');
  await openPanel(page, 'workspace');
  const panel = page.locator(`.conversation-panel[data-session-id="${sessionId}"]`);
  const draft = panel.getByRole('textbox', { name: 'Multivac 草稿' });
  await expect(panel.getByRole('button', { name: '添加图片', exact: true })).toBeVisible();
  await expect(panel.getByRole('button', { name: '添加材料' })).toHaveCount(0);
  await draft.press('#');
  await expect(draft).toHaveValue('#');
  await expect(panel.getByRole('listbox', { name: '日常事项' })).toHaveCount(0);
});
