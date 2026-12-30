import { test, expect, type Page, type APIRequestContext } from '@playwright/test';
import { fakeApiRoot, resetE2eState, openPanel } from './test-state.js';

/** 保持会话流连通，但丢掉工作台变更：模拟没有触发重连补读的一次漏通知。 */
async function dropWorkbenchChanges(page: Page) {
  await page.addInitScript(() => {
    const originalFetch = window.fetch;
    let connected = false;
    Object.defineProperty(window, '__runsWorkbenchConnected', { get: () => connected });
    window.fetch = async (...args) => {
      const response = await originalFetch(...args);
      const input = args[0];
      const url = new URL(input instanceof Request ? input.url : String(input), location.href);
      if (url.pathname !== '/api/events' || !response.body) return response;
      const decoder = new TextDecoder();
      const encoder = new TextEncoder();
      let pending = '';
      return new Response(response.body.pipeThrough(new TransformStream({
        transform(chunk, controller) {
          pending += decoder.decode(chunk, { stream: true });
          let boundary: number;
          while ((boundary = pending.indexOf('\n\n')) >= 0) {
            const frame = pending.slice(0, boundary + 2);
            pending = pending.slice(boundary + 2);
            if (frame.includes('"type":"workbench.connected"')) connected = true;
            if (!frame.includes('event: workbench-event') || frame.includes('"type":"workbench.connected"')) {
              controller.enqueue(encoder.encode(frame));
            }
          }
        },
      })), { status: response.status, headers: response.headers });
    };
  });
}

/** 模拟 fetch 连 abort 都不响应；放行新查询与释放旧查询可以分别控制。 */
async function holdStatusReads(page: Page) {
  await page.addInitScript(() => {
    const originalFetch = window.fetch;
    const held = new Set<string>();
    const pending = new Map<string, (() => void)[]>();
    Reflect.set(window, '__holdStatusReads', (path: string) => held.add(path));
    Reflect.set(window, '__allowStatusReads', (path: string) => held.delete(path));
    Reflect.set(window, '__pendingStatusReads', (path: string) => pending.get(path)?.length ?? 0);
    Reflect.set(window, '__releaseStatusReads', (path: string) => {
      held.delete(path);
      const reads = pending.get(path) ?? [];
      pending.delete(path);
      for (const read of reads) read();
    });
    window.fetch = (...args) => {
      const input = args[0];
      const path = new URL(input instanceof Request ? input.url : String(input), location.href).pathname;
      if (!held.has(path)) return originalFetch(...args);
      return new Promise<Response>((resolve, reject) => {
        const reads = pending.get(path) ?? [];
        reads.push(() => { void originalFetch(...args).then(resolve, reject); });
        pending.set(path, reads);
      });
    };
  });
}

async function startTask(request: APIRequestContext) {
  const created = await request.post(`${fakeApiRoot}/api/tasks`, {
    data: { commandId: 'refresh-task', title: '漏通知时仍显示的任务', goal: '核对运行事实' },
  });
  expect(created.ok()).toBeTruthy();
  const task = (await created.json()).task;
  expect((await request.post(`${fakeApiRoot}/api/tasks/${task.taskId}/control`, {
    data: { commandId: 'refresh-start', revision: task.revision, action: 'start' },
  })).ok()).toBeTruthy();
  await expect.poll(async () => (await (await request.get(`${fakeApiRoot}/api/tasks/${task.taskId}`)).json()).task.status).toBe('running');
  expect((await (await request.get(`${fakeApiRoot}/api/runs?activeOnly=true`)).json()).total).toBe(1);
  return task;
}

test('漏掉工作台推送时定期核对顶栏和任务页，暂停后移出活跃列表', async ({ page, request }) => {
  await resetE2eState(request);
  await request.post(`${fakeApiRoot}/api/__e2e/assistant/prompt-completion/arm`);
  await dropWorkbenchChanges(page);
  await page.clock.install();
  await page.goto('/');
  await openPanel(page, 'management');
  await page.getByRole('complementary', { name: '管理导航' }).getByRole('button', { name: '任务', exact: true }).click();
  const section = page.getByRole('region', { name: '执行中', exact: true });
  await expect(page.getByRole('status', { name: /^空闲：/ })).toBeVisible();
  await expect(section).toHaveCount(0);
  await expect(page.getByText('还没有任务', { exact: true })).toBeVisible();
  await expect.poll(() => page.evaluate(() => Reflect.get(window, '__runsWorkbenchConnected'))).toBe(true);
  await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now()) + 1000));
  const task = await startTask(request);
  try {
    await expect(section.locator('.task-run-row')).toHaveCount(0);
    await page.clock.fastForward(5500);
    await expect(section.getByRole('button', { name: `查看任务：${task.title}`, exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: /^运行中：.*1 个执行中/ })).toBeVisible();
    await page.evaluate(() => Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true }));
    const current = (await (await request.get(`${fakeApiRoot}/api/tasks/${task.taskId}`)).json()).task;
    const pause = request.post(`${fakeApiRoot}/api/tasks/${task.taskId}/control`, {
      data: { commandId: 'refresh-pause', revision: current.revision, action: 'pause' },
    });
    await expect.poll(async () => (await (await request.get(`${fakeApiRoot}/api/tasks/${task.taskId}`)).json()).runs[0].stopIntent).toBe('pause');
    await request.post(`${fakeApiRoot}/api/__e2e/assistant/prompt-completion/release`);
    expect((await pause).ok()).toBeTruthy();
    await expect.poll(async () => (await (await request.get(`${fakeApiRoot}/api/tasks/${task.taskId}`)).json()).task.status).toBe('paused');
    let reads = 0;
    page.on('request', (request) => { if (/\/api\/(runs|processes)\?/.test(request.url())) reads += 1; });
    await page.clock.fastForward(5500);
    expect(reads).toBe(0);
    await expect(section.locator('.task-run-row')).toHaveCount(1);
    await page.evaluate(() => Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true }));
    await page.clock.fastForward(5500);
    await expect(section.locator('.task-run-row')).toHaveCount(0);
    await expect(page.getByRole('status', { name: /^空闲：/ })).toBeVisible();
  } finally {
    await request.post(`${fakeApiRoot}/api/__e2e/assistant/prompt-completion/release`);
  }
});

test('漏掉推送后进入任务页立即补读任务和进程，回到前台恢复顶栏', async ({ page, request }) => {
  await resetE2eState(request);
  await request.post(`${fakeApiRoot}/api/__e2e/assistant/prompt-completion/arm`);
  await dropWorkbenchChanges(page);
  await page.clock.install();
  await page.goto('/');
  await expect(page.getByRole('status', { name: /^空闲：/ })).toBeVisible();
  await openPanel(page, 'management');
  await page.getByRole('complementary', { name: '管理导航' }).getByRole('button', { name: 'Inbox', exact: true }).click();
  await expect.poll(() => page.evaluate(() => Reflect.get(window, '__runsWorkbenchConnected'))).toBe(true);
  await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now()) + 1000));
  const task = await startTask(request);
  try {
    const process = await request.post(`${fakeApiRoot}/api/__e2e/managed-process`, { data: { taskId: task.taskId, required: false } });
    expect(process.ok()).toBeTruthy();
    await expect(page.getByRole('status', { name: /^空闲：/ })).toBeVisible();
    await page.getByRole('complementary', { name: '管理导航' }).getByRole('button', { name: '任务', exact: true }).click({ force: true });
    await expect(page.getByRole('region', { name: '执行中', exact: true }).getByRole('button', { name: `查看任务：${task.title}`, exact: true })).toBeVisible();
    await expect(page.getByRole('region', { name: '运行中进程', exact: true }).getByText('真实测试后台进程', { exact: true })).toBeVisible();
    await request.post(`${fakeApiRoot}/api/__e2e/assistant/prompt-completion/release`);
    await expect.poll(async () => (await (await request.get(`${fakeApiRoot}/api/tasks/${task.taskId}`)).json()).task.status).toBe('waiting');
    // 不推进定时器：前台恢复必须立即核对，而不是等下一个轮询周期。
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect(page.getByRole('region', { name: '执行中', exact: true }).locator('.task-run-row')).toHaveCount(0);
    await expect(page.getByRole('button', { name: /^运行中：1 个进程$/ })).toBeVisible();
  } finally {
    await request.post(`${fakeApiRoot}/api/__e2e/assistant/prompt-completion/release`);
  }
});

test('首次读取不显示空状态，后台轮询保留已确认的空状态', async ({ page, request }) => {
  await resetE2eState(request);
  let held = true;
  let release!: () => void;
  let gate = new Promise<void>(resolve => { release = resolve; });
  let waiting = 0;
  await page.route('**/api/runs?**', async route => {
    if (held) {
      waiting++;
      try { await gate; } finally { waiting--; }
    }
    await route.continue();
  });
  await page.clock.install();
  await page.goto('/');
  await openPanel(page, 'management');
  await page.getByRole('complementary', { name: '管理导航' }).getByRole('button', { name: '任务', exact: true }).click();
  const section = page.getByRole('region', { name: '执行中', exact: true });
  const empty = page.getByText('还没有任务', { exact: true });
  try {
    // 未收到首次响应时不能把未知状态展示为空列表。
    await expect(section).toHaveAttribute('aria-busy', 'true');
    await expect(section.getByRole('status')).toContainText('正在读取运行状态…');
    await expect(empty).toHaveCount(0);
    await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now()) + 1000));
    held = false;
    release();
    await expect(section).toHaveCount(0);
    await expect(empty).toBeVisible();
    for (let cycle = 0; cycle < 2; cycle++) {
      gate = new Promise<void>(resolve => { release = resolve; });
      held = true;
      await page.clock.fastForward(5500);
      // 保持轮询请求在途，核对空状态不会因刷新而消失。
      await expect.poll(() => waiting).toBeGreaterThan(0);
      await expect(section).toHaveCount(0);
      await expect(empty).toBeVisible();
      held = false;
      release();
      await expect(section).toHaveCount(0);
      await expect(empty).toBeVisible();
    }
  } finally {
    held = false;
    release();
  }
});

test('旧空快照后查询永久挂起：超时不再显示空闲，轮询可自动恢复', async ({ page, request }) => {
  await resetE2eState(request);
  await request.post(`${fakeApiRoot}/api/__e2e/assistant/prompt-completion/arm`);
  await dropWorkbenchChanges(page);
  await holdStatusReads(page);
  await page.clock.install();
  await page.goto('/');
  await expect(page.getByRole('status', { name: /^空闲：/ })).toBeVisible();
  await expect.poll(() => page.evaluate(() => Reflect.get(window, '__runsWorkbenchConnected'))).toBe(true);
  await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now()) + 1000));
  await page.evaluate(() => Reflect.get(window, '__holdStatusReads')('/api/runs'));
  try {
    await startTask(request);
    await page.clock.fastForward(5500);
    await expect.poll(() => page.evaluate(() => Reflect.get(window, '__pendingStatusReads')('/api/runs'))).toBe(1);
    await page.clock.fastForward(11_000);
    const indicator = page.getByRole('button', { name: /^状态待核对：/ });
    await expect(indicator).toBeVisible();
    await page.clock.fastForward(5500);
    await expect.poll(() => page.evaluate(() => Reflect.get(window, '__pendingStatusReads')('/api/runs'))).toBeGreaterThan(1);
    // 重试在途仍然保留错误提示；同源独立读取先于状态恢复完成。
    await expect(indicator).toBeVisible();
    const independent = await page.evaluate(async () => {
      const response = await fetch('/api/task-groups');
      return { status: response.status, groups: (await response.json()).groups };
    });
    expect(independent).toEqual({ status: 200, groups: expect.any(Array) });
    expect(await page.evaluate(() => Reflect.get(window, '__pendingStatusReads')('/api/runs'))).toBeGreaterThan(1);
    await expect(indicator).toBeVisible();
    await page.evaluate(() => Reflect.get(window, '__releaseStatusReads')('/api/runs'));
    await expect(page.getByRole('button', { name: /^运行中：.*1 个执行中/ })).toBeVisible();
  } finally {
    await page.evaluate(() => Reflect.get(window, '__releaseStatusReads')('/api/runs'));
    await request.post(`${fakeApiRoot}/api/__e2e/assistant/prompt-completion/release`);
  }
});

test('回到前台不等待挂起查询结束，立即补读并恢复顶栏', async ({ page, request }) => {
  await resetE2eState(request);
  await request.post(`${fakeApiRoot}/api/__e2e/assistant/prompt-completion/arm`);
  await dropWorkbenchChanges(page);
  await holdStatusReads(page);
  await page.clock.install();
  await page.goto('/');
  await expect(page.getByRole('status', { name: /^空闲：/ })).toBeVisible();
  await expect.poll(() => page.evaluate(() => Reflect.get(window, '__runsWorkbenchConnected'))).toBe(true);
  await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now()) + 1000));
  await page.evaluate(() => Reflect.get(window, '__holdStatusReads')('/api/runs'));
  try {
    await startTask(request);
    await page.clock.fastForward(5500);
    await expect.poll(() => page.evaluate(() => Reflect.get(window, '__pendingStatusReads')('/api/runs'))).toBe(1);
    await page.evaluate(() => {
      Reflect.get(window, '__allowStatusReads')('/api/runs');
      window.dispatchEvent(new Event('focus'));
    });
    // 不推进超时或轮询时钟，旧查询仍未释放。
    await expect(page.getByRole('button', { name: /^运行中：.*1 个执行中/ })).toBeVisible();
    expect(await page.evaluate(() => Reflect.get(window, '__pendingStatusReads')('/api/runs'))).toBe(1);
  } finally {
    await page.evaluate(() => Reflect.get(window, '__releaseStatusReads')('/api/runs'));
    await request.post(`${fakeApiRoot}/api/__e2e/assistant/prompt-completion/release`);
  }
});

test('进程查询超时也标记待核对，浮层不把旧空快照显示为当前没有进程', async ({ page, request }) => {
  await resetE2eState(request);
  await dropWorkbenchChanges(page);
  await holdStatusReads(page);
  await page.clock.install();
  await page.goto('/');
  await expect(page.getByRole('status', { name: /^空闲：/ })).toBeVisible();
  await expect.poll(() => page.evaluate(() => Reflect.get(window, '__runsWorkbenchConnected'))).toBe(true);
  await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now()) + 1000));
  await page.evaluate(() => Reflect.get(window, '__holdStatusReads')('/api/processes'));
  try {
    await page.clock.fastForward(5500);
    await expect.poll(() => page.evaluate(() => Reflect.get(window, '__pendingStatusReads')('/api/processes'))).toBe(1);
    await page.clock.fastForward(11_000);
    const indicator = page.getByRole('button', { name: /^状态待核对：/ });
    await expect(indicator).toBeVisible();
    await indicator.click();
    const popover = page.getByRole('dialog', { name: '运行状态', exact: true });
    await expect(popover.getByRole('alert')).toContainText('进程状态读取超时');
    await expect(popover.getByText('没有运行中的任务会话或进程。', { exact: true })).toHaveCount(0);
    await page.evaluate(() => Reflect.get(window, '__releaseStatusReads')('/api/processes'));
    await expect(page.getByRole('status', { name: /^空闲：/ })).toBeVisible();
  } finally {
    await page.evaluate(() => Reflect.get(window, '__releaseStatusReads')('/api/processes'));
  }
});
