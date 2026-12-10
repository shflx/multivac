import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { fakeApiRoot, openPanel, resetE2eState } from './test-state.js';

/**
 * 大屏下限宽内容的排布：管理页宽度达到阈值后，限宽正文在可用区域内居中，
 * 不再左对齐留下大块右侧空白；常见宽度（1440）保持原来的左对齐。
 */

interface Gaps { left: number; right: number; width: number }

/**
 * 量出内容相对所在区域的左右空白。
 * 自身是滚动区的详情栏用内容盒（扣除内边距），靠外边距居中的块用边框盒。
 */
async function gaps(content: Locator, area: Locator, contentBox: boolean): Promise<Gaps> {
  const areaBox = (await area.boundingBox())!;
  const box = await content.evaluate((element, useContentBox) => {
    const rect = element.getBoundingClientRect();
    if (!useContentBox) return { left: rect.left, right: rect.right };
    const style = getComputedStyle(element);
    return { left: rect.left + parseFloat(style.paddingLeft), right: rect.right - parseFloat(style.paddingRight) };
  }, contentBox);
  return { left: box.left - areaBox.x, right: areaBox.x + areaBox.width - box.right, width: box.right - box.left };
}

async function expectNoHorizontalOverflow(page: Page): Promise<void> {
  const { scrollWidth, clientWidth } = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  expect(scrollWidth).toBeLessThanOrEqual(clientWidth);
}

const agentReadableWidth = 800;

async function measureAgentDetail(page: Page): Promise<Gaps & { stacked: boolean }> {
  const nav = page.getByRole('complementary', { name: '管理导航' });
  await nav.getByRole('button', { name: '智能体', exact: true }).click();
  const layout = page.getByRole('main', { name: '智能体', exact: true }).locator('.projects-layout');
  await layout.getByRole('list', { name: '智能体列表' }).getByRole('button', { name: /^通用执行/ }).click();
  const detail = layout.getByRole('region', { name: '通用执行', exact: true });
  await expect(detail).toBeVisible();
  const [area, list, box] = await Promise.all([
    layout.boundingBox(),
    layout.locator('.project-list-pane').boundingBox(),
    detail.boundingBox(),
  ]);
  if (!area || !list || !box) throw new Error('未能测量智能体列表和详情布局');
  const stacked = box.y >= list.y + list.height;
  const areaLeft = stacked ? area.x : list.x + list.width;
  expect(await detail.evaluate((element) => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(0);
  await expectNoHorizontalOverflow(page);
  return { left: box.x - areaLeft, right: area.x + area.width - box.x - box.width, width: box.width, stacked };
}

/** 依次打开受影响的页面，返回各自限宽内容的左右空白。 */
async function measurePages(page: Page): Promise<Record<string, Gaps>> {
  const nav = page.getByRole('complementary', { name: '管理导航' });
  const open = (label: string) => nav.getByRole('button', { name: label, exact: true }).click();
  const result: Record<string, Gaps> = {};

  await open('偏好');
  const preferences = page.locator('.management-page[data-page="preferences"]');
  await expect(preferences.getByText('显示每日一句')).toBeVisible();
  result.preferences = await gaps(preferences.locator('.management-page-body'), preferences, false);
  await expectNoHorizontalOverflow(page);

  const agents = await measureAgentDetail(page);
  expect(agents.stacked).toBe(false);
  result.agents = agents;

  await open('能力');
  await page.getByRole('button', { name: '添加 MCP', exact: true }).first().click();
  const mcpImport = page.getByRole('region', { name: '导入 MCP 配置' });
  await expect(mcpImport).toBeVisible();
  result.mcp = await gaps(mcpImport, mcpImport, true);
  await expectNoHorizontalOverflow(page);

  await page.getByRole('navigation', { name: '能力类型' }).first().getByRole('button', { name: 'Skill', exact: true }).click();
  const skill = page.locator('.skills-detail-pane:visible');
  await expect(skill.getByText('笔记方法').first()).toBeVisible();
  result.skill = await gaps(skill, skill, true);
  await expectNoHorizontalOverflow(page);

  await page.getByRole('navigation', { name: '能力类型' }).first().getByRole('button', { name: '内置', exact: true }).click();
  const web = page.locator('.capabilities-page .web-settings-panel:visible');
  await expect(web).toBeVisible();
  result.web = await gaps(web, web, true);
  await expectNoHorizontalOverflow(page);

  return result;
}

let skillRoot = '';

test.beforeEach(async ({ request }, testInfo) => {
  await resetE2eState(request);
  // 造一个 Skill，让 Skill 页展示详情而不是空状态。
  skillRoot = realpathSync(mkdtempSync(join(tmpdir(), 'large-screen-skill-')));
  const source = join(skillRoot, 'compose-notes');
  mkdirSync(source);
  writeFileSync(join(source, 'SKILL.md'), '---\nname: compose-notes\ndescription: 整理笔记\n---\n先给出提纲。');
  const preview = await (await request.post(`${fakeApiRoot}/api/skills/preview`, { data: { source, displayName: '笔记方法', projectId: null } })).json();
  // 前一用例可能已登记同名 Skill，重复登记会被拒绝；这里只需保证它存在，不断言登记结果。
  await request.post(`${fakeApiRoot}/api/skills/confirm`, { data: { commandId: `large-screen-skill-${testInfo.testId}`, previewId: preview.previewId } });
});

test.afterEach(() => {
  if (skillRoot) rmSync(skillRoot, { recursive: true, force: true });
});

for (const viewport of [{ width: 2560, height: 1440 }, { width: 1920, height: 1080 }]) {
  test(`${viewport.width}×${viewport.height}：限宽内容居中，右侧不留大块空白`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await page.goto('/');
    await expect(page.getByRole('button', { name: '快捷键' })).toBeVisible();
    await openPanel(page, 'management');
    const measured = await measurePages(page);
    for (const [name, { left, right }] of Object.entries(measured)) {
      // 允许滚动条槽位等少量不对称。
      expect(Math.abs(left - right), `${name} 左右空白应基本相等（左 ${left}，右 ${right}）`).toBeLessThanOrEqual(24);
    }
    expect(measured.agents.width, '大屏居中不应缩窄智能体详情').toBe(agentReadableWidth);
  });
}

test('1440×900：限宽内容保持左对齐，不改变常见宽度的排版', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/');
  await expect(page.getByRole('button', { name: '快捷键' })).toBeVisible();
  await openPanel(page, 'management');
  const measured = await measurePages(page);
  for (const [name, { left, right }] of Object.entries(measured)) {
    expect(left, `${name} 应贴近左侧（左 ${left}，右 ${right}）`).toBeLessThanOrEqual(40);
  }
  expect(Math.abs(measured.agents.left), '智能体详情应紧贴列表右侧').toBeLessThanOrEqual(1);
  expect(measured.agents.width).toBe(agentReadableWidth);
});

test('800px：智能体详情单列且无横向溢出；760px：管理显示桌面使用提示', async ({ page }) => {
  await page.setViewportSize({ width: 800, height: 900 });
  await page.goto('/');
  await expect(page.getByRole('button', { name: '快捷键' })).toBeVisible();
  await openPanel(page, 'management');
  const { stacked, left, right } = await measureAgentDetail(page);
  expect(stacked).toBe(true);
  expect(Math.abs(left)).toBeLessThanOrEqual(1);
  expect(Math.abs(right)).toBeLessThanOrEqual(1);

  await page.setViewportSize({ width: 760, height: 900 });
  await expect(page.getByRole('heading', { name: '管理请在桌面使用', exact: true })).toBeVisible();
  await expect(page.getByRole('main', { name: '智能体', exact: true })).toBeHidden();
  await expectNoHorizontalOverflow(page);
});
