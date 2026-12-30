import { expect, test, type Page } from '@playwright/test';
import { nativeDesktop, openPanel, resetE2eState, ensureWorkspaceRail, startTerminal } from './test-state.js';

/** 在导航前开始采样，避免等到 connected 才观察时漏掉回放帧。 */
async function returnFrames(page: Page, id: string, navigate: () => Promise<void>) {
  const samples = await page.evaluateHandle(id => {
    const frames: string[] = [];
    function tick() {
      const rows = document.querySelector(`.terminal-view[data-terminal-id="${id}"] .xterm-rows`);
      const first = rows?.firstElementChild?.textContent?.trim();
      if (first && rows?.checkVisibility({ opacityProperty: true, visibilityProperty: true })) frames.push(first);
      if (frames.length < 20) requestAnimationFrame(tick);
    }
    requestAnimationFrame(tick);
    return frames;
  }, id);
  await navigate();
  await page.waitForFunction(frames => frames.length === 20, samples);
  return [...new Set(await samples.jsonValue())];
}

const agy = process.env.MULTIVAC_AGY_FIXTURE_E2E === '1';

test('终端返回首帧不显示快照回放，保留底部跟随和主动上翻位置', async ({ page, request }) => {
  test.skip(!nativeDesktop);
  test.skip(agy && process.platform === 'win32', 'Windows 直接使用 Git Bash，无法通过 SHELL 保证只启动 agy 替身。');
  await resetE2eState(request);
  await page.goto('/'); await openPanel(page, 'workspace'); await ensureWorkspaceRail(page);
  const daily = page.locator('[data-workspace-id="default"]');
  const views = page.locator('.terminal-view');
  for (const count of [1, 2]) {
    await daily.getByRole('button', { name: '在「默认工作区」新建会话或终端' }).click();
    await page.getByRole('menuitem', { name: agy ? /^Antigravity/ : /^空白终端/ }).click();
    await startTerminal(page);
    await expect(views).toHaveCount(count);
    await expect(views.last()).toHaveAttribute('data-connection', 'connected');
    if (agy) await expect(views.last()).toContainText('AGY-E2E-READY');
  }
  const view = views.first();
  // 终端输入区中的 Ctrl+G 属于前台应用，先将键盘焦点移回外壳。
  const returnHome = async () => {
    await page.getByRole('button', { name: '快捷键', exact: true }).focus();
    await openPanel(page, 'home');
  };
  const id = (await view.getAttribute('data-terminal-id'))!;
  const first = view.locator('.xterm-rows > div').first();
  const command = async (text: string) => {
    await view.locator('textarea').focus(); await page.keyboard.insertText(text); await page.keyboard.press('Enter');
  };
  await command(agy ? 'history' : `awk 'BEGIN{for(i=1;i<=900;i++) printf "ROW-%04d %040d\\n",i,i}'`);
  await expect(view).toContainText('ROW-0900');
  await command(agy ? 'background' : `sleep 2; printf 'BKG-%s\\n' 1 2 3 4 5`);
  await expect(view).toContainText(agy ? 'background' : 'sleep 2');
  await returnHome();
  await page.waitForTimeout(2300);
  const changes = await returnFrames(page, id, () => openPanel(page, 'workspace'));
  await expect(view).toContainText('BKG-5');
  const bottom = (await first.textContent())!.trim();
  expect.soft(changes).toEqual([bottom]);
  for (const history of [false, true]) {
    if (history) {
      await command(agy ? 'later' : `sleep 2; printf 'LATER-%s\\n' 1 2 3 4 5`);
      await expect(view).toContainText(agy ? 'later' : 'LATER-');
      const beforeWheel = (await first.textContent())!.trim();
      await view.locator('.terminal-host').hover(); await page.mouse.wheel(0, -1500);
      await expect(first).not.toHaveText(beforeWheel);
    }
    const expected = (await first.textContent())!.trim();
    await returnHome();
    if (history) await page.waitForTimeout(2300);
    expect.soft(await returnFrames(page, id, () => openPanel(page, 'workspace'))).toEqual([expected]);
    await views.last().locator('.terminal-header h2').dblclick();
    await expect(views).toHaveCount(1);
    expect.soft(await returnFrames(page, id, () => views.locator('.terminal-header h2').dblclick())).toEqual([expected]);
  }
  await command(agy ? 'input' : `printf 'INPUT-%s\\n' OK`);
  await expect(view).toContainText('INPUT-OK');
  await expect(view).toContainText('LATER-5');
});

test('快照写入中断后显示已收到的画面，重连后恢复显示', async ({ page, request }) => {
  test.skip(!nativeDesktop || agy);
  await resetE2eState(request);
  await page.goto('/'); await openPanel(page, 'workspace'); await ensureWorkspaceRail(page);
  const daily = page.locator('[data-workspace-id="default"]');
  await daily.getByRole('button', { name: '在「默认工作区」新建会话或终端' }).click();
  await page.getByRole('menuitem', { name: /^空白终端/ }).click();
  await startTerminal(page);
  const view = page.locator('.terminal-view');
  await expect(view).toHaveAttribute('data-connection', 'connected');
  await view.locator('textarea').focus();
  await page.keyboard.insertText(`printf 'PARTIAL-%s\\n' OK`);
  await page.keyboard.press('Enter');
  await expect(view).toContainText('PARTIAL-OK');
  let interrupted = false;
  let disconnect: () => Promise<void>;
  await page.routeWebSocket('**/api/terminals/*/stream', ws => {
    const server = ws.connectToServer();
    if (interrupted) return;
    interrupted = true;
    disconnect = () => ws.close();
    server.onMessage(frame => {
      if (typeof frame === 'string' && JSON.parse(frame).type === 'snapshot-end') return;
      ws.send(frame);
    });
  });
  await page.reload();
  await expect(view).toContainText('PARTIAL-OK');
  const host = view.locator('.terminal-host');
  await expect(host).toHaveCSS('opacity', '0');
  // 在页面内记录断线瞬间的画面。分两次跨进程读取时，第二次可能已经进入重连快照。
  const atDisconnect = await view.evaluateHandle(element => {
    const sample: { opacity?: string } = {};
    const observer = new MutationObserver(() => {
      if (element.getAttribute('data-connection') !== 'disconnected') return;
      observer.disconnect();
      sample.opacity = getComputedStyle(element.querySelector('.terminal-host')!).opacity;
    });
    observer.observe(element, { attributeFilter: ['data-connection'] });
    return sample;
  });
  await disconnect!();
  await expect.poll(() => atDisconnect.jsonValue()).toEqual({ opacity: '1' });
  await atDisconnect.dispose();
  await expect(view).toHaveAttribute('data-connection', 'connected');
  await expect(host).toHaveCSS('opacity', '1');
  await expect(view).toContainText('PARTIAL-OK');
});
