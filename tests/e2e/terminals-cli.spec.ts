import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ProjectTerminal } from '@multivac/contracts';
import { expect, test, type Page } from '@playwright/test';
import { fakeApiRoot, openPanel, resetE2eState, ensureWorkspaceRail, startTerminal } from './test-state.js';
/** 按终端行读取，避免定位文本片段引入 innerText 的额外换行。 */
const output = async (page: Page) => (await page.locator('.terminal-view .xterm-rows > div').allTextContents()).join('\n');
for (const cli of ['claude', 'codex'] as const) test(`真实已登录 ${cli}：交互输入、刷新与第二窗口接回`, async ({ page, request, context }) => {
  test.skip(process.env.MULTIVAC_TERMINAL_CLI_E2E !== '1' || process.platform !== 'darwin' || process.arch !== 'arm64');
  test.setTimeout(60000);
  await resetE2eState(request);
  const created = await request.post(`${fakeApiRoot}/api/projects`, { data: { name: `${cli} 实机验收` } }); expect(created.status()).toBe(201);
  const { project } = await created.json();
  await page.goto('/'); await openPanel(page, 'workspace'); await ensureWorkspaceRail(page);
  const group = page.locator(`[data-workspace-id="${project.projectId}"]`);
  await group.locator('.rail-folder-open').click(); await group.getByRole('button', { name: `在「${cli} 实机验收」新建会话或终端`, exact: true }).click();
  const responsePromise = page.waitForResponse(response => new URL(response.url()).pathname === '/api/terminals' && response.request().method() === 'POST');
  await page.getByRole('menuitem', { name: new RegExp(cli === 'claude' ? '^Claude Code' : '^Codex') }).click();
  await startTerminal(page);
  const response = await responsePromise; expect(response.status()).toBe(200); const { terminal } = await response.json();
  try {
    await expect(page.locator('.terminal-view')).toHaveAttribute('data-connection', 'connected');
    await expect.poll(async () => (await output(page)).length, { timeout: 20000 }).toBeGreaterThan(30);
    await page.screenshot({ path: `artifacts/terminals/${cli}-initial.png` });
    console.log(`${cli}: 已捕获真实 CLI 初始画面`);
    let text = await output(page);
    if (/trust this|trust the|Trust this|Yes, I trust|Yes, continue|是否信任|信任此/i.test(text)) {
      await page.locator('.terminal-view .xterm-helper-textarea').focus();
      if (/❯ No, exit/.test(text)) {
        await page.keyboard.press('ArrowDown');
        await expect.poll(() => output(page)).toMatch(/❯ Yes, I trust/);
      }
      await page.keyboard.press('Enter');
    }
    // 使用 CLI 自带 /help 验证真实交互，不发起模型工具工作。
    await expect.poll(() => output(page), { timeout: 20000 }).not.toMatch(/Quick safety check/);
    await page.locator('.terminal-view .xterm-helper-textarea').focus(); await page.keyboard.type('/help', { delay: 80 }); await page.keyboard.press('Enter');
    await expect.poll(() => output(page), { timeout: 20000 }).toMatch(cli === 'claude' ? /help|commands|shortcuts/i : /help|commands|shortcuts/i);
    await page.screenshot({ path: `artifacts/terminals/${cli}-interactive.png` });
    await page.reload(); await expect(page.locator('.terminal-view')).toHaveAttribute('data-connection', 'connected');
    await expect.poll(async () => (await output(page)).length).toBeGreaterThan(30);
    await page.screenshot({ path: `artifacts/terminals/${cli}-refreshed.png` });
    const second = await context.newPage(); await second.goto('/'); await openPanel(second, 'workspace'); await ensureWorkspaceRail(second);
    await second.locator(`.rail-item[data-terminal-id="${terminal.terminalId}"] .rail-session-open`).click();
    await expect(second.locator('.terminal-view')).toHaveAttribute('data-owner', 'false');
    await expect.poll(async () => (await output(second)).length).toBeGreaterThan(30);
    await second.screenshot({ path: `artifacts/terminals/${cli}-second-window.png` });
    await second.locator('.terminal-view .xterm-helper-textarea').focus();
    await expect(second.locator('.terminal-view')).toHaveAttribute('data-owner', 'true');
    await expect(page.locator('.terminal-view')).toHaveAttribute('data-owner', 'false'); await second.close();
  } finally {
    const stopped = await request.post(`${fakeApiRoot}/api/terminals/${terminal.terminalId}/end`, { headers: { origin: fakeApiRoot }, data: { instanceId: terminal.instanceId } }); expect([200, 409]).toContain(stopped.status());
    const actual = await request.post(`${fakeApiRoot}/api/terminals/${terminal.terminalId}/get`, { headers: { origin: fakeApiRoot }, data: {} });
    expect((await actual.json()).terminal.status).toBe('exited');
  }
});

test('真实双 CLI 活动在侧栏和快速跳转同步，且不会跨实例保留', async ({ page, request }) => {
  test.skip(process.env.MULTIVAC_TERMINAL_CLI_E2E !== '1' || process.platform !== 'darwin' || process.arch !== 'arm64');
  test.setTimeout(180_000);
  await resetE2eState(request);
  const directory = await mkdtemp(join(await realpath(tmpdir()), 'multivac-cli-'));
  await mkdir(`${directory}/.claude`, { recursive: true });
  await writeFile(`${directory}/.claude/settings.local.json`, JSON.stringify({ permissions: { ask: ['Bash'] } }));
  const projectResponse = await request.post(`${fakeApiRoot}/api/projects`, { data: { directory, name: '双 CLI 活动验证' } });
  expect(projectResponse.ok()).toBe(true);
  const { project } = await projectResponse.json();
  const post = (path: string, data: unknown) => request.post(`${fakeApiRoot}/api/terminals${path}`, { headers: { origin: fakeApiRoot }, data });
  const size = { cols: 100, rows: 30 };
  const instances = new Map<string, ProjectTerminal>();
  const side = (t: ProjectTerminal) => page.locator(`.rail-item[data-terminal-id="${t.terminalId}"]`).first();
  const view = (t: ProjectTerminal) => page.locator(`.terminal-view[data-terminal-id="${t.terminalId}"]`);
  const pick = async (t: ProjectTerminal) => {
    await side(t).locator('.rail-session-open').click();
    await expect(view(t)).toHaveAttribute('data-connection', 'connected');
    await view(t).locator('.xterm-helper-textarea').focus();
  };
  const input = async (text: string) => {
    await page.keyboard.type(text, { delay: 20 });
    await expect.poll(() => output(page)).toContain(text.slice(-12));
    await page.keyboard.press('Enter');
  };
  const pairState = async (t: ProjectTerminal, label: '处理中' | '等待你操作' | null) => {
    if (label) {
      await expect(side(t).locator('.terminal-activity')).toHaveAttribute('aria-label', label, { timeout: 50_000 });
      await expect(side(t).locator('.terminal-activity')).toHaveText('');
    } else {
      await expect(side(t).locator('.terminal-activity')).toHaveCount(0, { timeout: 50_000 });
    }
    await page.keyboard.press('ControlOrMeta+K');
    const palette = page.getByRole('dialog', { name: '快速跳转' });
    await palette.getByRole('combobox').fill(t.title);
    if (label) {
      await expect(palette.getByRole('option').locator('.terminal-activity')).toHaveAttribute('aria-label', label);
      await expect(palette.getByRole('option').locator('.terminal-activity')).toHaveText('');
    } else {
      await expect(palette.getByRole('option').locator('.terminal-activity')).toHaveCount(0);
    }
    await page.keyboard.press('Escape');
  };
  const create = async (cli: 'claude' | 'codex', argv: string[]) => {
    const response = await post('', { workspaceId: project.projectId, title: `活动验证 ${cli}`, preset: { kind: cli, argv }, size });
    expect(response.ok()).toBe(true);
    const { terminal } = await response.json() as { terminal: ProjectTerminal };
    instances.set(terminal.terminalId, terminal);
    return terminal;
  };
  try {
    const claude = await create('claude', ['--permission-mode', 'default']);
    const codex = await create('codex', []);
    await page.goto('/'); await expect(page.getByRole('button', { name: '快捷键' })).toBeVisible(); await openPanel(page, 'workspace'); await ensureWorkspaceRail(page);
    await pick(codex);
    let skippedUpdate = false;
    await expect.poll(async () => {
      if (!skippedUpdate && /Update available/.test(await output(page))) {
        skippedUpdate = true;
        await page.keyboard.press('ArrowDown');
        await page.keyboard.press('Enter');
      }
      const listed = await (await post('/list', { workspaceId: project.projectId })).json() as { terminals: ProjectTerminal[] };
      return listed.terminals.find(item => item.terminalId === codex.terminalId)?.agentActivity;
    }, { timeout: 25_000 }).toBe('idle');
    await pairState(codex, null);
    await pick(claude);
    await expect.poll(() => output(page), { timeout: 20_000 }).toMatch(/Claude Code|trust this|trust the|Yes, I trust/i);
    if (/trust this|trust the|Yes, I trust/i.test(await output(page))) {
      if (/❯ No, exit/.test(await output(page))) await page.keyboard.press('ArrowDown');
      await page.keyboard.press('Enter');
    }
    await pairState(claude, null);
    await pick(claude);
    await input('Use Bash to run only `sleep 3` and then reply OK. Do not modify files.');
    await pairState(claude, '处理中');
    await pairState(claude, '等待你操作');
    await pick(codex);
    await input('Explain how a compiler works in ten short numbered steps.');
    await pairState(codex, '处理中');
    await pick(codex); await page.keyboard.press('Control+c');
    await pick(claude); await page.keyboard.press('Enter');
    await pairState(claude, null);
    await pairState(codex, null);
    await pick(codex); await input('/new');
    await pairState(codex, null);
    await pick(claude); await input('/clear');
    await pairState(claude, null);
    for (const t of [claude, codex]) {
      expect((await post(`/${t.terminalId}/end`, { instanceId: t.instanceId })).ok()).toBe(true);
      await expect(side(t).locator('.terminal-activity')).toHaveCount(0);
      const reopened = await post(`/${t.terminalId}/reopen`, { instanceId: t.instanceId, size });
      expect(reopened.ok()).toBe(true);
      const { terminal } = await reopened.json() as { terminal: ProjectTerminal };
      instances.set(t.terminalId, terminal);
      expect(terminal.instanceId).not.toBe(t.instanceId);
      expect(terminal.agentActivity).toBe('unknown');
    }
  } finally {
    for (const t of instances.values()) await post(`/${t.terminalId}/end`, { instanceId: t.instanceId });
    await rm(directory, { recursive: true, force: true });
  }
});
