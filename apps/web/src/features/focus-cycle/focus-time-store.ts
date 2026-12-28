import { FocusTimeStatisticsSchema, type FocusTimeStatistics } from '@multivac/contracts';
import { AssistantApiError, fetchJson } from '../../data/assistant-api.js';

export type FocusDay = FocusTimeStatistics['daily'][number];
export interface DayMinutes { focus: number; harvest: number; rest: number; flow: number }

/** data 的今天已推算到 now；stale 停在失效那一刻，不再推进。 */
export type FocusTimeView =
  | { status: 'loading' } | { status: 'error' } | { status: 'denied' }
  | { status: 'ready' | 'stale'; data: FocusTimeStatistics; now: number };

interface Sample {
  data: FocusTimeStatistics;
  /** 请求往返中点的单调时刻，与循环时钟的采样方式一致。 */
  sampledAt: number;
  sampledWall: number;
  /** 已知内容变化但新数据未到时，推算停在这一单调时刻。 */
  frozenAt: number | null;
  failed: boolean;
}

const MINUTE = 60_000;
const TICK_MS = 1_000;
const CLOCK_DRIFT_MS = 2_000;
const localTimeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
const wallOffset = () => Date.now() - performance.now();

/** 从原快照补上当前倒计时已走的部分，到点和日界封顶；不累加上一次推算。 */
export function projectToday({ daily, running, serverNow }: FocusTimeStatistics, now: number): FocusDay {
  const today = daily.at(-1)!;
  const endedAt = running ? Math.min(now, running.endsAt, today.until) : serverNow;
  if (!running || endedAt <= serverNow) return today;
  const last = today.segments.at(-1);
  const segments = last?.phase === running.phase && last.endedAt === serverNow
    ? [...today.segments.slice(0, -1), { ...last, endedAt }]
    : [...today.segments, { phase: running.phase, startedAt: serverNow, endedAt }];
  return { ...today, segments };
}

/** 分项先各自舍到分钟再相加，页面上的分项之和始终等于总数。 */
export function dayMinutes({ segments }: FocusDay): DayMinutes {
  const total = { focus: 0, harvest: 0, rest: 0 };
  for (const { phase, startedAt, endedAt } of segments) total[phase] += endedAt - startedAt;
  const [focus, harvest, rest] = [total.focus, total.harvest, total.rest].map((value) => Math.floor(value / MINUTE)) as [number, number, number];
  return { focus, harvest, rest, flow: focus + harvest };
}

/** 本窗口唯一的流动时间缓存，面板和统计页共用；只在有订阅时读取，倒计时在本地推进。 */
export class FocusTimeStore {
  private view: FocusTimeView = { status: 'loading' };
  private sample: Sample | null = null;
  private readonly listeners = new Set<() => void>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private request: AbortController | null = null;
  private readAgain = false;
  private minRevision = 0;
  private timeZone = '';
  private offset = 0;

  snapshot = (): FocusTimeView => this.view;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    if (this.listeners.size === 1) this.start();
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size === 0) this.stop();
    };
  };

  /** 循环已变化到该版本：更旧的响应不再采用。 */
  noteRevision = (revision: number): void => {
    if (revision <= this.minRevision) return;
    this.minRevision = revision;
    if (this.sample && this.sample.data.revision < revision) this.sample.frozenAt ??= performance.now();
    this.refresh();
  };

  /** 可能漏掉了变化：停止推算并核对，在途请求结束后再读一次。 */
  invalidate = (): void => {
    if (this.sample) this.sample.frozenAt ??= performance.now();
    this.readAgain = this.request !== null;
    this.refresh();
  };

  /** 重新采样；已有请求时合并。 */
  refresh = (): void => {
    if (this.listeners.size === 0 || this.request) return;
    if (this.view.status === 'error' || this.view.status === 'denied') this.publish({ status: 'loading' });
    void this.read();
  };

  private start(): void {
    this.timer = setInterval(this.tick, TICK_MS);
    window.addEventListener('focus', this.resume);
    window.addEventListener('online', this.resume);
    document.addEventListener('visibilitychange', this.resume);
    this.tick();
    this.refresh();
  }

  private stop(): void {
    clearInterval(this.timer);
    window.removeEventListener('focus', this.resume);
    window.removeEventListener('online', this.resume);
    document.removeEventListener('visibilitychange', this.resume);
    this.cancel();
  }

  private cancel(): void {
    this.request?.abort();
    this.request = null;
    this.readAgain = false;
  }

  private resume = (): void => {
    if (document.visibilityState !== 'visible') return;
    this.tick();
    this.refresh();
  };

  private tick = (): void => {
    if (document.visibilityState !== 'visible') return;
    if (this.sample && (this.sample.data.timeZone !== localTimeZone() || this.dayEnded(this.sample))) {
      // 日界已变：旧数据的“今天”不再是今天。
      this.sample = null;
      this.cancel();
      this.publish({ status: 'loading' });
      this.refresh();
      return;
    }
    // 单调时钟可能在电脑睡眠时停走，与墙钟明显错位时重新采样。
    if (Math.abs(wallOffset() - this.offset) > CLOCK_DRIFT_MS) { this.offset = wallOffset(); this.refresh(); }
    if (this.sample) this.publishSample(this.sample);
  };

  private dayEnded({ data, sampledAt, sampledWall }: Sample): boolean {
    const elapsed = Math.max(performance.now() - sampledAt, Date.now() - sampledWall);
    return data.serverNow + elapsed >= data.daily.at(-1)!.until;
  }

  private async read(): Promise<void> {
    const request = new AbortController();
    this.request = request;
    this.readAgain = false;
    this.timeZone = localTimeZone();
    const revision = this.minRevision;
    const started = performance.now();
    let failure: unknown = null;
    try {
      const data = await fetchJson(`/api/focus-cycle/statistics?timeZone=${encodeURIComponent(this.timeZone)}`, { signal: request.signal }, FocusTimeStatisticsSchema);
      if (this.request !== request) return;
      if (data.revision < this.minRevision || this.timeZone !== localTimeZone()) throw new Error('流动时间已变化');
      this.minRevision = data.revision;
      this.offset = wallOffset();
      const sampledAt = (started + performance.now()) / 2;
      this.sample = { data, sampledAt, sampledWall: sampledAt + this.offset, frozenAt: null, failed: false };
    } catch (error) {
      if (this.request !== request) return;
      failure = error;
    }

    this.request = null;
    // 期间又有变化时由补读给出结果，不先报失败。
    if (this.readAgain || (failure && this.minRevision > revision)) {
      if (this.sample) this.publishSample(this.sample);
      void this.read();
    } else if (failure) this.fail(failure);
    else if (this.sample) this.publishSample(this.sample);
  }

  private fail(error: unknown): void {
    if (error instanceof AssistantApiError && error.status === 403) {
      this.sample = null;
      this.publish({ status: 'denied' });
    } else if (this.sample && this.sample.data.timeZone === localTimeZone() && !this.dayEnded(this.sample)) {
      this.sample.frozenAt ??= performance.now();
      this.sample.failed = true;
      this.publishSample(this.sample);
    } else {
      this.sample = null;
      this.publish({ status: 'error' });
    }
  }

  private publishSample({ data, sampledAt, frozenAt, failed }: Sample): void {
    const now = data.serverNow + (frozenAt ?? performance.now()) - sampledAt;
    const status = failed ? 'stale' : 'ready';
    if ('now' in this.view && this.view.now === now && this.view.status === status) return;
    this.publish({ status, now, data: { ...data, daily: [...data.daily.slice(0, -1), projectToday(data, now)] } });
  }

  private publish(view: FocusTimeView): void {
    this.view = view;
    for (const listener of this.listeners) listener();
  }
}
