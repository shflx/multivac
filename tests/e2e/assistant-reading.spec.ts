import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { currentWorkspaceGroup, expectTurnSettled, fakeApiRoot, openCreationDialog, openPanel, resetE2eState, setWorkspaceMode } from './test-state.js';

const barrier = `${fakeApiRoot}/api/__e2e/assistant/prompt-completion`;
const longReply = '最终答复\n\n' + '阅读正文\n\n'.repeat(90);

async function start(page: Page, request: APIRequestContext, question: string, responseText = longReply) {
  expect((await request.post(`${barrier}/arm-streaming`, { data: { responseText } })).ok()).toBe(true);
  const draft = page.getByLabel('Multivac 草稿');
  await expect(draft).toBeEditable();
  await draft.fill(question);
  await draft.press('Enter');
  await expect(page.locator('article.chat-row').last()).toContainText('最终答复');
}

async function finish(page: Page, request: APIRequestContext) {
  expect((await request.post(`${barrier}/release`)).ok()).toBe(true);
  await expectTurnSettled(page);
  await expect(page.locator('article.chat-row').last()).toHaveAttribute('data-entry-id', /.+/);
}

function topOffset(row: Locator) {
  return row.evaluate(element => Math.abs(element.getBoundingClientRect().top -
    element.closest('.message-scroll > .scroll-area-viewport')!.getBoundingClientRect().top));
}

test.beforeEach(async ({ page, request }) => {
  await resetE2eState(request);
  await page.goto('/');
});

test.afterEach(async ({ request }, info) => {
  if (info.status !== 'passed') await request.post(`${barrier}/release`);
});

for (const [label, question, target] of [
  ['三行提问保留气泡', '第一行\n第二行\n第三行', '.user .chat-content > p'],
  ['四行提问从回复开始', '第一行\n第二行\n第三行\n第四行', '.assistant .markdown-body'],
  ['有工具时从最终答复开始', '多步工具场景', '.assistant .markdown-body'],
] as const) {
  test(`长回复：${label}，生成与完成均不越过阅读起点`, async ({ page, request }) => {
    const scroll = page.locator('.message-scroll > .scroll-area-viewport');
    const anchor = scroll.locator(`article.chat-row${target}`).last();
    const positions = await scroll.evaluateHandle(el => {
      const tops: number[] = [];
      el.addEventListener('scroll', () => tops.push(el.scrollTop));
      return tops;
    });
    await start(page, request, question);
    if (question.includes('工具')) await expect(scroll.locator('[data-tool-call-id="tool-multi-read"]')).toHaveCount(1);
    await expect.poll(() => topOffset(anchor)).toBeLessThanOrEqual(1);
    const top = await scroll.evaluate(el => el.scrollTop);
    await finish(page, request);
    await expect.poll(() => topOffset(anchor)).toBeLessThanOrEqual(3);
    expect(await scroll.evaluate(el => el.scrollTop)).toBe(top);
    expect(Math.max(...await positions.jsonValue())).toBeLessThanOrEqual(top + 1);
    await expect.poll(async () => (await (await request.get(`${fakeApiRoot}/api/assistant/page-state`)).json()).anchorEntryId)
      .toBe(await anchor.evaluate(el => el.closest('article')!.dataset.entryId));
    await page.goto('/multi-session-harness.html');
    await page.goto('/');
    await expect.poll(() => topOffset(anchor)).toBeLessThanOrEqual(3);
  });
}

test('短回复贴底，长回复可主动跳到末尾继续跟随，新一轮上翻后保留位置', async ({ page, request }) => {
  const scroll = page.locator('.message-scroll > .scroll-area-viewport');
  const jump = page.getByRole('button', { name: '跳到末尾' });
  const distance = () => scroll.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop);
  await start(page, request, '简短提问', '最终答复：已完成。');
  await finish(page, request);
  await expect.poll(distance).toBeLessThanOrEqual(1);
  await expect(jump).toBeHidden();

  await start(page, request, '查看末尾');
  await jump.click();
  await expect.poll(distance).toBeLessThanOrEqual(1);
  await expect(jump).toBeHidden();
  await finish(page, request);
  await expect.poll(distance).toBeLessThanOrEqual(1);

  await start(page, request, '阅读历史');
  await expect(jump).toBeVisible();
  const capped = await scroll.evaluate(el => el.scrollTop);
  await scroll.hover();
  await page.mouse.wheel(0, -500);
  await expect.poll(() => scroll.evaluate(el => el.scrollTop)).toBeLessThan(capped - 400);
  const top = await scroll.evaluate(el => el.scrollTop);
  await finish(page, request);
  expect(await scroll.evaluate(el => el.scrollTop)).toBe(top);
});

test('已激活会话生成长回复时按下正文，不滚动也暂停跟随', async ({ page, request }) => {
  await start(page, request, '按下正文阅读');
  const scroll = page.locator('.message-scroll > .scroll-area-viewport');
  await page.getByRole('button', { name: '跳到末尾' }).click();
  await expect.poll(() => scroll.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThanOrEqual(1);
  await scroll.locator('.markdown-body p').last().hover();
  const top = await scroll.evaluate(el => el.scrollTop);
  await page.mouse.down();
  await finish(page, request);
  await expect(scroll.locator('article.chat-row').last().locator('.markdown-body p')).toHaveCount(91);
  expect(await scroll.evaluate(el => el.scrollTop)).toBe(top);
  await page.mouse.up();
});

for (const mode of ['parallel', 'focus'] as const) {
  test(`工作区${mode === 'parallel' ? '并排' : '聚焦'}切回会话保留上翻位置和贴底状态`, async ({ page, request }) => {
    await expect(page.getByLabel('Multivac 草稿')).toBeEditable();
    await openPanel(page, 'workspace');
    for (const title of ['阅读甲', '阅读乙']) {
      await openCreationDialog(page);
      const dialog = page.getByRole('dialog', { name: '新建会话' });
      await dialog.getByLabel('会话名称').fill(title);
      await dialog.getByRole('button', { name: '创建' }).click();
      await expect(dialog).toHaveCount(0);
    }
    await setWorkspaceMode(page, mode);
    const panel = page.locator('.conversation-panel').filter({ hasText: '阅读乙' });
    const scroll = panel.locator('.message-scroll > .scroll-area-viewport');
    const distance = () => scroll.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop);
    const switchBack = async () => {
      for (const title of ['阅读甲', '阅读乙']) {
        const target = mode === 'parallel' ? page.getByRole('heading', { name: title })
          : currentWorkspaceGroup(page).getByRole('button', { name: title, exact: true });
        await target.click();
        await expect(page.locator('.conversation-panel.active h2')).toHaveText(title);
      }
      await expect(panel.getByLabel('Multivac 草稿')).toBeVisible();
      await scroll.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    };
    const sessionId = await panel.getAttribute('data-session-id');
    expect((await request.post(`${fakeApiRoot}/api/__e2e/assistant/events/body`, { data: {
      sessionId, messageId: 'assistant:reading', completed: true, delta: longReply,
    } })).ok()).toBe(true);
    await expect(scroll.locator('.markdown-body p')).toHaveCount(91);
    await expect.poll(distance).toBeLessThanOrEqual(1);
    await scroll.hover();
    await page.mouse.wheel(0, -600);
    await expect.poll(distance).toBeGreaterThan(590);
    const top = await scroll.evaluate(el => el.scrollTop);
    await switchBack();
    await expect.poll(() => scroll.evaluate(el => el.scrollTop)).toBeCloseTo(top, 0);
    await panel.getByRole('button', { name: '跳到末尾' }).click();
    await switchBack();
    await expect.poll(distance).toBeLessThanOrEqual(1);
  });
}

for (const gap of [25, 24]) {
  test(`向下滚到距底 ${gap}px 时${gap === 25 ? '显示按钮并保持阅读位置' : '隐藏按钮并恢复跟随'}`, async ({ page, request }) => {
    await start(page, request, '阈值阅读');
    await finish(page, request);
    const scroll = page.locator('.message-scroll > .scroll-area-viewport');
    const jump = page.getByRole('button', { name: '跳到末尾' });
    const distance = () => scroll.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop);
    await scroll.evaluate((el, gap) => { el.scrollTop = el.scrollHeight - el.clientHeight - gap; }, gap);
    await expect.poll(distance).toBe(gap);
    if (gap === 25) await expect(jump).toBeVisible();
    else await expect(jump).toBeHidden();
    await page.setViewportSize({ width: 1440, height: 800 });
    await expect.poll(distance).toBe(gap === 25 ? 125 : 0);
  });
}
