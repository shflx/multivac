import { expect, test, type Page } from '@playwright/test';
import sharp from 'sharp';
import type { DailyDraft } from '@multivac/contracts';
import { ensureWorkspaceRail, expectTurnSettled, fakeApiRoot, openPanel, resetE2eState, workspaceRail } from './test-state.js';

async function switchWorkspace(page: Page, name: string) {
  await ensureWorkspaceRail(page);
  await workspaceRail(page).getByRole('button', { name: new RegExp(`^${name}`) }).click();
}

test.beforeEach(async ({ request }) => resetE2eState(request));

test('项目工作会话可以从 + 和 # 引用多个开发事项，刷新后恢复草稿与历史', async ({ page, request }) => {
  const projectResponse = await request.post(`${fakeApiRoot}/api/projects`, { data: { name: '事项引用项目' } });
  expect(projectResponse.status()).toBe(201);
  const { project: { projectId }, workspace: { workspaceId } } = await projectResponse.json();
  const sessionId = crypto.randomUUID();
  expect((await request.post(`${fakeApiRoot}/api/sessions`, { data: { sessionId, workspaceId, title: '事项引用工作会话' } })).status()).toBe(201);
  const work = `${fakeApiRoot}/api/sessions/${sessionId}`;
  const item: DailyDraft = { kind: 'bug', title: '修复搜索框焦点', projectId, date: '2026-05-01', time: null, deadline: null, important: true, source: { label: '原话', quote: '搜索时焦点不要跳走。' } };
  const png = await sharp({ create: { width: 24, height: 16, channels: 3, background: '#f97316' } }).png().toBuffer();
  const uploaded = await request.post(`${fakeApiRoot}/api/daily/images`, { data: { name: '焦点截图.png', data: png.toString('base64') } });
  expect(uploaded.ok()).toBe(true);
  const dailyImage = await uploaded.json();
  const daily = (data: unknown) => request.post(`${fakeApiRoot}/api/daily`, { data });
  const create = await daily({ commandId: crypto.randomUUID(), kind: 'create', items: [{ ...item, images: [dailyImage] },
    { ...item, title: '完善窄屏标签' }, { ...item, title: '其他项目不应显示', projectId: 'another' },
    { ...item, title: '普通事项不应显示', kind: 'item' }, { ...item, title: '已完成不应显示' },
  ] });
  expect(create.ok()).toBe(true);
  const { items } = await create.json();
  expect((await daily({ commandId: crypto.randomUUID(), kind: 'complete', id: items[4].id, revision: 1, completed: true })).ok()).toBe(true);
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
  const list = panel.getByRole('listbox', { name: '开发事项' });
  const tags = panel.locator('.assistant-composer').getByRole('group', { name: '引用的开发事项' });
  await expect(draft).toBeEditable();
  await panel.getByRole('button', { name: '添加材料' }).click();
  await expect(panel.getByRole('menuitem', { name: /添加图片/ })).toBeVisible();
  await panel.getByRole('menuitem', { name: /关联开发事项/ }).click();
  await expect(list.getByRole('option')).toHaveCount(2);
  await panel.getByRole('textbox', { name: '搜索开发事项' }).fill('焦点');
  await list.getByRole('option', { name: '修复搜索框焦点' }).click();
  await draft.press('#');
  await expect(list.getByRole('option', { name: '完善窄屏标签' })).toBeVisible();
  await page.keyboard.insertText('不存在');
  await expect(list).toBeHidden();
  await expect(draft).toHaveValue('#不存在');
  const prefix = '复述本轮开发事项 ';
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
  const sent = panel.locator('.chat-row.user').getByRole('group', { name: '引用的开发事项' });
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
  const original = (await (await request.get(`${fakeApiRoot}/api/daily?view=bugs`)).json()).items.find((entry: { id: string }) => entry.id === items[0].id);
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
});

test('不属于项目的工作会话没有开发事项入口，# 仍是普通字符', async ({ page, request }) => {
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
  await expect(panel.getByRole('listbox', { name: '开发事项' })).toHaveCount(0);
});
