import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import type { FocusTimeStatistics } from '@multivac/contracts';
import { formatMinutes } from '../src/features/focus-cycle/focus-clock.js';
import { dayMinutes, FocusTimeStore, projectToday, type FocusDay } from '../src/features/focus-cycle/focus-time-store.js';
import { clockText, dayTicks, dayTitle } from '../src/features/usage/focus-time-format.js';

const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
const START = Date.parse('2026-07-30T00:00:00Z');
const NOON = START + 12 * HOUR;
type Segment = FocusDay['segments'][number];
const segment = (phase: Segment['phase'], from: number, to: number): Segment => ({ phase, startedAt: START + from, endedAt: START + to });

/** 以 serverNow 所在的 UTC 日为今天。 */
function statistics(change: Partial<FocusTimeStatistics> = {}, today: Segment[] = []): FocusTimeStatistics {
  const serverNow = change.serverNow ?? NOON, midnight = Math.floor(serverNow / DAY) * DAY;
  const daily = Array.from({ length: 30 }, (_, index) => {
    const from = midnight - (29 - index) * DAY;
    return { date: new Date(from).toISOString().slice(0, 10), from, until: from + DAY, segments: index === 29 ? today : [] };
  });
  return { revision: 1, serverNow, trackingStartedAt: 0, timeZone: 'UTC', daily, running: null, ...change };
}

test('推算延续当前时段，到点和日界封顶，不改动原快照', () => {
  const data = statistics({ running: { phase: 'focus', endsAt: NOON + 10 * MINUTE } }, [segment('focus', 11 * HOUR, 12 * HOUR)]);
  const flow = (now: number) => dayMinutes(projectToday(data, now)).flow;
  assert.deepEqual([NOON - 1, NOON, NOON + 3 * MINUTE, NOON + HOUR].map(flow), [60, 60, 63, 70]);
  assert.equal(projectToday(data, NOON + MINUTE).segments.length, 1);
  assert.equal(data.daily.at(-1)!.segments[0]!.endedAt, NOON);

  // 阶段刚开始、尚无已走时段时新起一段；倒计时跨零点只计到日末。
  const late = statistics({ serverNow: START + DAY - 5 * MINUTE, running: { phase: 'harvest', endsAt: START + DAY + HOUR } });
  assert.deepEqual(projectToday(late, START + DAY + MINUTE).segments, [segment('harvest', DAY - 5 * MINUTE, DAY)]);
});

test('同日同阶段先累加再舍到分钟，分项相加等于总数，休息单列', () => {
  const minutes = (...segments: Segment[]) => dayMinutes({ date: '', from: START, until: START + DAY, segments });
  assert.deepEqual(minutes(segment('focus', 0, 35_000), segment('focus', MINUTE, 95_000)), { focus: 1, harvest: 0, rest: 0, flow: 1 });
  assert.equal(minutes(segment('focus', 0, 35_000), segment('harvest', MINUTE, 95_000)).flow, 0);
  assert.deepEqual(minutes(segment('rest', 0, HOUR)), { focus: 0, harvest: 0, rest: 60, flow: 0 });
  assert.deepEqual([0, 59, 60, 320].map(formatMinutes), ['0 分', '59 分', '1 小时', '5 小时 20 分']);
});

test('刻度和时段按当地钟点；切换日跳过不存在的钟点，重复钟点附 UTC 偏移', () => {
  const labels = (from: string, until: string, zone: string) => dayTicks(Date.parse(from), Date.parse(until), zone);
  const spring = labels('2026-03-08T05:00:00Z', '2026-03-09T04:00:00Z', 'America/New_York');
  assert.deepEqual(spring.map(({ label }) => label), ['00:00', '03:00', '06:00', '09:00', '12:00', '15:00', '18:00', '21:00', '24:00']);
  assert.equal(spring[1]!.at - spring[0]!.at, 2 * HOUR);
  const from = Date.parse('2026-11-01T04:00:00Z'), autumn = { from, until: from + 25 * HOUR };
  assert.equal(clockText(from + HOUR, autumn, 'America/New_York'), '01:00 UTC-4');
  assert.equal(clockText(from + 2 * HOUR, autumn, 'America/New_York'), '01:00 UTC-5');
  assert.equal(clockText(from + 4 * HOUR, autumn, 'America/New_York'), '03:00');
  assert.equal(clockText(autumn.until, autumn, 'America/New_York'), '24:00');
  assert.equal(dayTitle('2026-12-28', true), '12月28日 周一 · 今天');
});

/** 受控的单调钟、墙钟、时区与服务端响应；tick 触发每秒检查。 */
function harness(t: TestContext) {
  const env = { clock: 0, wallShift: 0, zone: 'UTC', urls: [] as string[], pending: [] as { reply: (value: unknown, status?: number) => Promise<void>; fail: () => Promise<void> }[], tick: () => {}, cleared: 0 };
  const flush = () => new Promise<void>(resolve => setImmediate(resolve));
  const document = Object.assign(new EventTarget(), { visibilityState: 'visible' }), window = new EventTarget();
  for (const [name, value] of Object.entries({ window, document })) {
    Object.defineProperty(globalThis, name, { value, configurable: true });
    t.after(() => Reflect.deleteProperty(globalThis, name));
  }
  t.mock.method(performance, 'now', () => env.clock);
  t.mock.method(Date, 'now', () => NOON + env.clock + env.wallShift);
  const resolved = Intl.DateTimeFormat.prototype.resolvedOptions;
  t.mock.method(Intl.DateTimeFormat.prototype, 'resolvedOptions', function (this: Intl.DateTimeFormat) { return { ...resolved.call(this), timeZone: env.zone }; });
  t.mock.method(globalThis, 'setInterval', (run: () => void) => { env.tick = run; return 1; });
  t.mock.method(globalThis, 'clearInterval', () => { env.cleared++; });
  t.mock.method(globalThis, 'fetch', (url: string) => new Promise<Response>((resolve, reject) => {
    env.urls.push(url);
    env.pending.push({
      reply: (value, status = 200) => { resolve(new Response(JSON.stringify(value), { status })); return flush(); },
      fail: () => { reject(new TypeError('网络中断')); return flush(); },
    });
  }));
  const store = new FocusTimeStore();
  const minutes = () => { const view = store.snapshot(); return 'data' in view ? dayMinutes(view.data.daily.at(-1)!).flow : null; };
  return { env, store, window, document, minutes, next: () => env.pending.shift()!, status: () => store.snapshot().status };
}
const running = (revision = 1, change: Partial<FocusTimeStatistics> = {}) => statistics({ revision, running: { phase: 'focus', endsAt: NOON + 40 * MINUTE }, ...change });

test('多个订阅合并读取，倒计时只在本地推进；全部离开后停止并保留缓存', async (t) => {
  const { env, store, minutes, next, status } = harness(t);
  store.noteRevision(1);
  assert.equal(env.urls.length, 0, '没有订阅时不读取');
  const leave = [store.subscribe(() => {}), store.subscribe(() => {})];
  assert.deepEqual(env.urls, ['/api/focus-cycle/statistics?timeZone=UTC']);
  assert.equal(status(), 'loading');
  await next().reply(running());
  for (let minute = 1; minute <= 50; minute++) { env.clock = minute * MINUTE; env.tick(); }
  assert.equal(minutes(), 40, '到点封顶');
  assert.equal(env.urls.length, 1);

  leave.forEach(stop => stop());
  assert.equal(env.cleared, 1);
  store.subscribe(() => {});
  assert.equal(minutes(), 40);
  assert.equal(env.urls.length, 2, '重新进入时核对一次');
});

test('循环变化后停止推算；变化前发出的响应丢弃并补读一次', async (t) => {
  const { env, store, minutes, next, window } = harness(t);
  store.subscribe(() => {});
  await next().reply(running());
  env.clock = 2 * MINUTE;
  window.dispatchEvent(new Event('focus'));
  store.noteRevision(2);
  store.noteRevision(2);
  env.clock = 9 * MINUTE; env.tick();
  assert.equal(minutes(), 2, '新数据未到时停在变化时刻');
  assert.equal(env.pending.length, 1);
  await next().reply(running(1));
  assert.equal(minutes(), 2);
  assert.equal(env.pending.length, 1);
  await next().reply(statistics({ revision: 2, serverNow: NOON + 9 * MINUTE }, [segment('focus', 12 * HOUR, 12 * HOUR + 3 * MINUTE)]));
  assert.equal(minutes(), 3);
  assert.equal(env.urls.length, 3);

  // 重连可能漏掉事件：在途请求结束后仍再核对一次。
  store.invalidate(); store.invalidate();
  await next().reply(running(2));
  assert.equal(env.pending.length, 1);
});

test('首次失败可重试；更新失败保留并冻结旧数据；被拒绝时不展示缓存', async (t) => {
  const { env, store, minutes, next, status } = harness(t);
  store.subscribe(() => {});
  await next().fail();
  assert.equal(status(), 'error');
  store.refresh();
  assert.equal(status(), 'loading');
  await next().reply(running());

  env.clock = 5 * MINUTE;
  store.refresh();
  await next().fail();
  env.clock = 8 * MINUTE; env.tick();
  assert.deepEqual([status(), minutes()], ['stale', 5]);
  store.refresh();
  await next().reply(running(1, { serverNow: NOON + 8 * MINUTE }));
  assert.equal(status(), 'ready');

  store.refresh();
  await next().reply({ error: { code: 'FORBIDDEN', message: '仅限本机' } }, 403);
  assert.equal(status(), 'denied');
});

test('跨日、换时区后旧数据立即失效，读取失败也不把昨天当作今天', async (t) => {
  const { env, store, next, status } = harness(t);
  store.subscribe(() => {});
  await next().reply(statistics());
  env.clock = 12 * HOUR; env.tick();
  assert.equal(status(), 'loading');
  await next().fail();
  assert.equal(status(), 'error');

  store.refresh();
  await next().reply(statistics({ serverNow: START + DAY }));
  assert.equal(status(), 'ready');
  env.zone = 'Asia/Shanghai'; env.tick();
  assert.equal(status(), 'loading');
  assert.match(env.urls.at(-1)!, /Asia%2FShanghai/);
});

test('休眠使墙钟与单调钟错位时重新采样，隐藏期间不读取', async (t) => {
  const { env, store, next, document } = harness(t);
  store.subscribe(() => {});
  await next().reply(running());
  document.visibilityState = 'hidden';
  env.wallShift = 10 * MINUTE; env.tick();
  assert.equal(env.pending.length, 0);
  document.visibilityState = 'visible'; env.tick(); env.tick();
  assert.equal(env.pending.length, 1);
});
