import { expect, test, type Locator, type Page } from '@playwright/test';
import { fakeApiRoot, openCreationDialog, openPanel, resetE2eState } from './test-state.js';

async function usePromptPermission(page: Page) {
  await page.addInitScript(() => {
    const query = navigator.permissions.query.bind(navigator.permissions);
    navigator.permissions.query = descriptor => descriptor.name === ('microphone' as PermissionName)
      ? Promise.resolve(Object.assign(new EventTarget(), { state: 'prompt', name: 'microphone', onchange: null }) as PermissionStatus)
      : query(descriptor);
  });
}

async function useSyntheticMic(page: Page) {
  await usePromptPermission(page);
  await page.addInitScript(() => {
    const tracks: MediaStreamTrack[] = [];
    Object.assign(window, { speechFixtureTracks: tracks });
    Object.defineProperty(MediaDevices.prototype, 'getUserMedia', { configurable: true, value: async () => {
      const context = new AudioContext();
      const destination = context.createMediaStreamDestination();
      const tone = context.createOscillator();
      tone.connect(destination);
      tone.start();
      for (const track of destination.stream.getTracks()) {
        tracks.push(track);
        const stop = track.stop.bind(track);
        track.stop = () => { stop(); if (context.state !== 'closed') void context.close(); };
      }
      await context.resume();
      return destination.stream;
    } });
  });
}

const activeTracks = (page: Page) => page.evaluate(() =>
  (window as unknown as { speechFixtureTracks: MediaStreamTrack[] }).speechFixtureTracks.filter(track => track.readyState === 'live').length);

async function expectFirstSecond(stop: Locator) {
  // 0:01 只显示一秒，默认重试间隔会逐步增长到一秒，可能刚好错过这次显示。
  await expect.poll(() => stop.textContent(), { intervals: [100] }).toBe('0:01');
}

function checkWav(body: Buffer) {
  expect(body.toString('ascii', 0, 4)).toBe('RIFF');
  expect(body.toString('ascii', 8, 12)).toBe('WAVE');
  expect(body.readUInt16LE(22)).toBe(1);
  expect(body.readUInt32LE(24)).toBe(16_000);
  expect(body.readUInt16LE(34)).toBe(16);
  expect(body.readUInt32LE(40)).toBe(body.length - 44);
  expect(body.subarray(44).some(byte => byte !== 0)).toBe(true);
}

test.beforeEach(async ({ request }) => { await resetE2eState(request); });

test('真实 AudioWorklet 上传 WAV，文字插入全局草稿，取消保护工作会话草稿', async ({ page }) => {
  await useSyntheticMic(page);
  await page.route('**/api/speech/status', route => route.fulfill({ json: { available: true, maxSeconds: 180, maxBytes: 6 * 1024 * 1024 } }));
  let sent = 0;
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  let turns = 0;
  page.on('request', request => { if (request.method() === 'POST' && /\/turns$/u.test(new URL(request.url()).pathname)) turns++; });
  await page.route('**/api/speech/transcriptions', async route => {
    const body = route.request().postDataBuffer()!;
    checkWav(body);
    expect(route.request().headers()['content-type']).toBe('audio/wav');
    if (++sent === 2) await pending;
    await route.fulfill({ json: { text: '你好 Hello' } }).catch(error => { if (sent !== 2) throw error; });
  });
  await page.goto('/');
  const draft = page.getByLabel('Multivac 草稿');
  await draft.fill('前后');
  await draft.evaluate((input: HTMLTextAreaElement) => input.setSelectionRange(1, 1));
  await page.getByRole('button', { name: '开始录音', exact: true }).click();
  const stop = page.getByRole('button', { name: '停止录音并转写' });
  await expectFirstSecond(stop);
  await stop.click();
  await expect(draft).toHaveValue('前你好 Hello后');
  expect(await activeTracks(page)).toBe(0);
  expect(turns).toBe(0);

  await openPanel(page, 'workspace');
  await openCreationDialog(page);
  const dialog = page.getByRole('dialog', { name: '新建会话' });
  await dialog.getByLabel('会话名称').fill('语音输入工作会话');
  await dialog.getByRole('button', { name: '创建', exact: true }).click();
  const work = page.locator('.conversation-panel').filter({ has: page.getByRole('heading', { name: '语音输入工作会话' }) });
  await work.getByLabel('Multivac 草稿').fill('保留草稿');
  await work.getByRole('button', { name: '开始录音', exact: true }).click();
  const stopWork = work.getByRole('button', { name: '停止录音并转写' });
  await expectFirstSecond(stopWork);
  await stopWork.click();
  await expect.poll(() => sent).toBe(2);
  expect(await activeTracks(page)).toBe(0);
  await work.getByRole('button', { name: '取消转写' }).click();
  release();
  await expect(work.getByRole('button', { name: '开始录音', exact: true })).toBeEnabled();
  const workDraft = work.getByLabel('Multivac 草稿');
  await expect(workDraft).toHaveValue('保留草稿');
  await workDraft.evaluate((input: HTMLTextAreaElement) => input.setSelectionRange(2, 2));
  await work.getByRole('button', { name: '开始录音', exact: true }).click();
  await expectFirstSecond(stopWork);
  await stopWork.click();
  await expect(workDraft).toHaveValue('保留你好 Hello草稿');
  expect(turns).toBe(0);
});

test('达到录音时限自动转写，并释放麦克风', async ({ page }) => {
  const long = process.env.MULTIVAC_E2E_SPEECH_LONG === '1';
  test.setTimeout(long ? 200_000 : 30_000);
  await useSyntheticMic(page);
  await page.route('**/api/speech/status', route => route.fulfill({ json: { available: true, maxSeconds: long ? 180 : 1, maxBytes: 6 * 1024 * 1024 } }));
  await page.route('**/api/speech/transcriptions', async route => {
    const wav = route.request().postDataBuffer()!;
    checkWav(wav);
    const duration = (wav.length - 44) / 32_000;
    expect(duration).toBeGreaterThan(long ? 150 : 0.75);
    expect(duration).toBeLessThanOrEqual(long ? 180 : 1);
    await route.fulfill({ json: { text: '录音已完成' } });
  });
  await page.goto('/');
  await page.getByLabel('Multivac 草稿').fill('');
  await page.getByRole('button', { name: '开始录音', exact: true }).click();
  await expect(page.getByLabel('Multivac 草稿')).toHaveValue('录音已完成', { timeout: long ? 190_000 : 5_000 });
  expect(await activeTracks(page)).toBe(0);
});

test('麦克风权限被拒绝时禁用按钮并提示', async ({ page }) => {
  await usePromptPermission(page);
  await page.addInitScript(() => {
    Object.defineProperty(MediaDevices.prototype, 'getUserMedia', { value: async () => { throw new DOMException('fixture', 'NotAllowedError'); } });
  });
  await page.route('**/api/speech/status', route => route.fulfill({ json: { available: true, maxSeconds: 180, maxBytes: 6 * 1024 * 1024 } }));
  await page.goto('/');
  await page.getByRole('button', { name: '开始录音', exact: true }).click();
  await expect(page.getByRole('button', { name: /请在浏览器设置中允许访问麦克风/u })).toBeDisabled();
});

test('转写失败时显示服务端说明并保留草稿', async ({ page }) => {
  await useSyntheticMic(page);
  await page.route('**/api/speech/status', route => route.fulfill({ json: { available: true, maxSeconds: 180, maxBytes: 6 * 1024 * 1024 } }));
  await page.route('**/api/speech/transcriptions', route => route.fulfill({
    status: 502, json: { error: { code: 'SPEECH_PROVIDER_ERROR', message: '语音转写失败，请稍后再试。' } },
  }));
  await page.goto('/');
  const draft = page.getByLabel('Multivac 草稿');
  await draft.fill('原稿');
  await page.getByRole('button', { name: '开始录音', exact: true }).click();
  const stop = page.getByRole('button', { name: '停止录音并转写' });
  await expectFirstSecond(stop);
  // 键盘操作时焦点跟随替换后的控件，回车即可停止录音。
  await expect(stop).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('alert')).toHaveText('语音转写失败，请稍后再试。');
  await expect(draft).toHaveValue('原稿');
});


test('语音设置保存后即时可用，界面只显示密钥状态', async ({ page, request }) => {
  await usePromptPermission(page);
  const url = `${fakeApiRoot}/api/speech-settings`;
  const current = await (await request.get(url)).json();
  expect((await request.put(url, { data: { revision: current.revision, provider: 'deepseek', enabled: false, clearKey: true } })).ok()).toBe(true);
  await page.goto('/');
  await expect(page.getByRole('button', { name: /语音输入未启用/u })).toBeDisabled();
  await openPanel(page, 'management');
  await page.getByRole('complementary', { name: '管理导航' }).getByRole('button', { name: '能力', exact: true }).click();
  await page.getByRole('navigation', { name: '能力类型' }).getByRole('button', { name: '内置', exact: true }).click();
  await page.getByRole('list', { name: '内置能力' }).getByRole('button', { name: /语音识别/ }).click();
  const card = page.getByRole('region', { name: '语音输入' });
  const key = card.getByLabel('语音 API Key');
  await key.fill('fixture-browser-speech-key');
  await card.getByRole('switch', { name: '启用语音输入' }).click();
  await card.getByRole('button', { name: '保存语音配置' }).click();
  await expect(card.getByText('已保存，新配置立即生效。')).toBeVisible();
  await expect(card.getByText('已配置。留空保留现有密钥。')).toBeVisible();
  await expect(key).toHaveValue('');
  expect((await (await request.get(`${fakeApiRoot}/api/speech/status`)).json()).available).toBe(true);
  await card.getByRole('button', { name: '移除密钥' }).click();
  await page.getByRole('dialog').getByRole('button', { name: '移除密钥', exact: true }).click();
  await expect(card.getByText('密钥已移除，语音已停用。')).toBeVisible();
  expect((await (await request.get(`${fakeApiRoot}/api/speech/status`)).json()).available).toBe(false);
});
