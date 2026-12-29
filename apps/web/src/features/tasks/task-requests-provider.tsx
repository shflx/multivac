import { createContext, useContext, useEffect, useState, useSyncExternalStore, type ReactNode } from 'react';
import { Type } from 'typebox';
import { Check } from 'typebox/value';
import { mobileStorage, mobileWritable } from '../../data/mobile-runtime.js';
import { compareInboxItems, DesktopClockSchema, FocusWriteResultSchema, InboxItemSchema, InboxStateSchema, InboxViewPageSchema, type FocusControl, type InboxItem, type InboxViewPage, type PullMeta, type InboxDecision, HumanRequestSchema, HumanRequestListSchema, type HumanRequestList, type HumanRequest, type DecideHumanRequest } from '@multivac/contracts';
import { AssistantApiError, fetchJson } from '../../data/assistant-api.js';
import { newCommandId } from '../../data/command-id.js';
import type { ClockSample } from '../focus-cycle/focus-clock.js';
import { FocusTimeStore } from '../focus-cycle/focus-time-store.js';
import { useWorkbenchEvents } from '../workbench/workbench-sync-provider.js';

const PendingChecks = Type.Array(Type.Object({ id: Type.String(), revision: Type.Integer() }, { additionalProperties: false }));
const ResponseSchema = Type.Object({ request: HumanRequestSchema }, { additionalProperties: false });
/** 本页面首次读到之后新出现的实时待处理条目；seq 每次有新增时递增，一次刷新内的多条合并为一次。 */
export interface InboxArrival { seq: number; items: readonly InboxItem[] }
/** 一次拉取新纳入列表的条数，只用于读屏播报。 */
export interface PullNotice { seq: number; added: number }
/** 面板发起的循环操作；版本由 store 按发起时所见状态补上。 */
export type FocusAction = FocusControl extends infer Control ? Control extends FocusControl ? Omit<Control, 'revision'> : never : never;

interface RequestState {
  /** 完整请求事实，供任务详情、会话内请求卡和直接链接使用；Inbox 列表与数字只取 visiblePending。 */
  items: readonly InboxItem[];
  visiblePending: readonly InboxItem[];
  pendingCount: number; unseenCount: number;
  inboxError: string; loaded: boolean; arrival: InboxArrival;
  pullMeta: PullMeta | null; pulling: boolean; pullError: string; pullNotice: PullNotice;
  clock: ClockSample | null; cycleError: string;
  error: string; requests: readonly HumanRequest[]; drafts: Readonly<Record<string, string>>; pending: ReadonlySet<string>;
  uncertainDecisions: ReadonlySet<string>; errors: Readonly<Record<string, string>>;
}
const EMPTY: RequestState = {
  items: [], visiblePending: [], pendingCount: 0, unseenCount: 0, inboxError: '', loaded: false, arrival: { seq: 0, items: [] },
  pullMeta: null, pulling: false, pullError: '', pullNotice: { seq: 0, added: 0 }, clock: null, cycleError: '',
  error: '', requests: [], drafts: {}, pending: new Set(), uncertainDecisions: new Set(), errors: {},
};

type Via = InboxViewPage['visible'][number]['via'];
interface Projection { items: InboxItem[]; visible: Map<string, Via>; pull: PullMeta }
/** 分页期间内容变化时最多连读的轮数，避免持续变化时一直占用分页链。 */
const PROJECTION_ATTEMPTS = 3;
const isConflict = (error: unknown) => error instanceof AssistantApiError && error.status === 409;
const messageOf = (error: unknown, fallback: string) => error instanceof Error ? error.message : fallback;
const postJson = (body: unknown): RequestInit => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

export class TaskRequestsStore {
  /** 流动时间独立发布，每秒推进时不惊动请求与 Inbox 的订阅者。 */
  readonly focusTime = new FocusTimeStore();
  private state: RequestState = EMPTY;
  private readonly listeners = new Set<() => void>();
  private read = 0;
  private inboxRefresh: Promise<void> | null = null;
  private inboxRefreshAgain = false;
  private readonly mobile = mobileStorage();
  private readonly checks = new Map<string, number>();
  private dirty = new Set<string>();
  private draftBases = new Map<string, number>();
  private timers = new Map<string, ReturnType<typeof setTimeout>>();
  private saving = new Map<string, Promise<void>>();
  private commands = new Map<string, { fingerprint: string; commandId: string }>();
  /** 服务端给出的展示资格；新到的待处理条目没有资格时不进列表。 */
  private visible = new Map<string, Via>();
  /** 本页面见过的可见条目；首次读取只作为基线，重连或刷新补回的旧条目不算新增。 */
  private knownVisible: Set<string> | null = null;
  /** 所见过的最新循环版本；更旧的迟到响应一律丢弃。 */
  private revision = 0;
  private cycleRead = 0;
  /** 尚未结束的循环操作；结果为新版本，失败为 null，后续排队操作随之作废。 */
  private controlling: Promise<number | null> | null = null;
  private command(id: string, input: unknown): string {
    const fingerprint = JSON.stringify(input);
    const previous = this.commands.get(id);
    if (previous?.fingerprint === fingerprint) return previous.commandId;
    const commandId = newCommandId();
    this.commands.set(id, { fingerprint, commandId });
    return commandId;
  }
  private mergeInbox(base: RequestState, item: InboxItem): RequestState {
    const existing = base.items.find((value) => value.id === item.id);
    const state = existing && existing.state.revision > item.state.revision ? existing.state : item.state;
    const current = existing && (existing.revision > item.revision || (existing.status !== 'pending' && item.status === 'pending')) ? existing : item;
    const merged = { ...current, state };
    const next = merged.human ? this.mergeRequest(base, merged.human) : base;
    return { ...next, items: [...next.items.filter((value) => value.id !== item.id), merged],
      drafts: this.dirty.has(item.id) ? next.drafts : { ...next.drafts, [item.id]: state.draft } };
  }
  applyInbox = (item: InboxItem) => { this.replace(this.mergeInbox(this.state, item)); };

  private persistChecks() {
    this.mobile?.setItem('inbox-checks', JSON.stringify([...this.checks].map(([id, revision]) => ({ id, revision }))));
  }

  readDetail = async (id: string) => {
    const revision = this.checks.get(id);
    const { item } = await fetchJson(`/api/inbox/${encodeURIComponent(id)}`, undefined, Type.Object({ item: InboxItemSchema }));
    if (item.id !== id || (revision !== undefined && item.revision < revision)) throw new Error('事项仍待核对。');
    this.applyInbox(item);
    if (revision === undefined || this.checks.get(id) !== revision || this.state.pending.has(id)) return;
    this.checks.delete(id);
    this.persistChecks();
    const uncertainDecisions = new Set(this.state.uncertainDecisions);
    uncertainDecisions.delete(id);
    this.replace({ ...this.state, uncertainDecisions, errors: { ...this.state.errors,
      [id]: item.status === 'pending' ? '核对后仍待处理，请重新决定。' : '',
    } });
  };

  recoverMobile = async (selected: string | null) => {
    await this.refreshInbox();
    const ids = new Set(this.checks.keys());
    if (selected) ids.add(selected);
    await Promise.all([...ids].map(async id => {
      try { await this.readDetail(id); }
      catch (error) {
        // 事项已不存在时无从对账，不能因此一直禁止其他操作。
        if (!(error instanceof AssistantApiError && error.status === 404)) throw error;
        this.checks.delete(id);
        this.persistChecks();
        this.replace({ ...this.state, uncertainDecisions: new Set([...this.state.uncertainDecisions].filter(value => value !== id)) });
      }
    }));
    for (const id of this.dirty) {
      const item = this.state.items.find(value => value.id === id);
      if (item?.status === 'pending' && item.state.revision !== this.draftBases.get(id)) {
        this.replace({ ...this.state, errors: { ...this.state.errors, [id]: '其他页面已更新草稿，请核对后再保存。' } });
      }
    }
  };
  // 轮询不是变更通知，不在慢请求后追加整轮分页。
  pollInbox = () => {
    if (this.mobile && (!mobileWritable() || this.inboxRefresh)) return;
    void this.refreshInbox().catch(() => undefined);
  };
  refreshInbox = (): Promise<void> => {
    this.inboxRefreshAgain = true;
    if (this.inboxRefresh) return this.inboxRefresh;
    // 事件、决定和轮询共用一条分页链；期间的变化合并成下一轮补读。
    this.inboxRefresh = this.refreshInboxUntilCurrent().finally(() => { this.inboxRefresh = null; });
    return this.inboxRefresh;
  };
  private async refreshInboxUntilCurrent(): Promise<void> {
    do {
      this.inboxRefreshAgain = false;
      try { await this.readInbox(); }
      catch (error) { if (!this.inboxRefreshAgain) throw error; }
    } while (this.inboxRefreshAgain);
  }
  private async readInbox(): Promise<void> {
    try {
      const { items, visible, pull } = await this.readProjection();
      this.visible = visible;
      this.revision = pull.revision;
      // 待处理投影中消失的旧卡立即失效，不能在补读回执期间继续决定。
      const ids = this.mobile && new Set(items.map(item => item.id));
      const removed = ids ? this.state.items.filter(item => item.status === 'pending' && !ids.has(item.id)) : [];
      const base = removed.length ? { ...this.state,
        items: this.state.items.filter(item => !removed.includes(item)),
        requests: this.state.requests.filter(request => !removed.some(item => item.human?.requestId === request.requestId)),
      } : this.state;
      const merged = items.reduce((state, item) => this.mergeInbox(state, item), base);
      this.replace({ ...merged, loaded: true, inboxError: '', pullMeta: pull, pullError: pull.hasUnpulled ? this.state.pullError : '',
        ...this.detectNew(merged.items) });
      if (mobileWritable()) {
        for (const item of removed) void this.readDetail(item.id).catch(() => undefined);
      }
      if (this.readsClock && this.state.clock && this.state.clock.cycle.revision < pull.revision) void this.refreshCycle();
    } catch (error) {
      this.replace({ ...this.state, inboxError: messageOf(error, 'Inbox 未读取。') });
      throw error;
    }
  }
  private async readProjection(): Promise<Projection> {
    for (let attempt = 0; attempt < PROJECTION_ATTEMPTS; attempt++) {
      const projection = await this.readPages();
      if (projection) return projection;
    }
    throw new Error('Inbox 内容正在变化，请重新读取。');
  }
  /** 分页先暂存；各页不是同一时刻的内容，或早于已知版本时返回 null 重读，不发布拼接结果。 */
  private async readPages(): Promise<Projection | null> {
    const items = new Map<string, InboxItem>();
    const visible = new Map<string, Via>();
    const status = this.mobile ? 'pending' : 'all';
    const init = this.mobile ? { signal: AbortSignal.timeout(15_000) } : undefined;
    let first: InboxViewPage | null = null;
    let offset: number | null = 0;
    do {
      const page: InboxViewPage = await fetchJson(`/api/inbox?view=cycle&status=${status}&limit=100&offset=${offset}`, init, InboxViewPageSchema);
      first ??= page;
      if (page.total !== first.total || page.pendingCount !== first.pendingCount || page.unseenCount !== first.unseenCount
        || page.pull.revision !== first.pull.revision) return null;
      for (const item of page.items) items.set(item.id, item);
      for (const { id, via } of page.visible) visible.set(id, via);
      offset = page.nextOffset;
    } while (offset !== null);
    if (items.size !== first.total || visible.size !== first.pendingCount || first.pull.revision < this.revision) return null;
    return { items: [...items.values()], visible, pull: first.pull };
  }
  /** 按来源分流首次可见的条目：实时到达触发提示，拉取纳入的只播报条数。 */
  private detectNew(items: readonly InboxItem[]): Pick<RequestState, 'arrival' | 'pullNotice'> {
    const known = this.knownVisible;
    const fresh = known ? items.filter((item) => item.status === 'pending' && this.visible.has(item.id) && !known.has(item.id)) : [];
    this.knownVisible = new Set([...(known ?? []), ...this.visible.keys()]);
    const live = fresh.filter((item) => this.visible.get(item.id) === 'live');
    const added = fresh.length - live.length;
    const { arrival, pullNotice } = this.state;
    return {
      arrival: live.length ? { seq: arrival.seq + 1, items: live } : arrival,
      pullNotice: added ? { seq: pullNotice.seq + 1, added } : pullNotice,
    };
  }

  /** 拉取积压事项；成功返回 true。结果未知时只重读，不自动重发。 */
  pull = async (): Promise<boolean> => {
    const { pullMeta, pulling } = this.state;
    if (!pullMeta?.hasUnpulled || pulling) return false;
    this.replace({ ...this.state, pulling: true, pullError: '' });
    try {
      const result = await fetchJson('/api/inbox/pull', postJson({ revision: pullMeta.revision }), FocusWriteResultSchema);
      this.noteRevision(result.revision);
      await this.refreshInbox().catch(() => undefined);
      return true;
    } catch (error) {
      await this.refreshInbox().catch(() => undefined);
      if (!isConflict(error) && this.state.pullMeta?.hasUnpulled) this.replace({ ...this.state, pullError: messageOf(error, '拉取失败，请重试。') });
      return false;
    } finally {
      this.replace({ ...this.state, pulling: false });
    }
  };

  /** 记录已提交的循环版本，使此前发出的读取结果不再生效。 */
  noteRevision = (revision: number) => {
    this.revision = Math.max(this.revision, revision);
    this.focusTime.noteRevision(revision);
  };
  refreshCycle = async (): Promise<void> => {
    if (!this.readsClock) return;
    const read = ++this.cycleRead;
    const started = performance.now();
    try {
      const clock = await fetchJson('/api/focus-cycle', undefined, DesktopClockSchema);
      if (read !== this.cycleRead || clock.cycle.revision < this.revision) return;
      this.noteRevision(clock.cycle.revision);
      this.replace({ ...this.state, clock: { ...clock, sampledAt: (started + performance.now()) / 2 }, cycleError: '' });
      if (this.state.pullMeta && this.state.pullMeta.revision < clock.cycle.revision) void this.refreshInbox().catch(() => undefined);
    } catch (error) {
      if (read === this.cycleRead) this.replace({ ...this.state, cycleError: messageOf(error, '专注循环未读取。') });
    }
  };
  /** 依次提交循环操作：排队的操作基于前一次成功结果，任一失败则停止并读取最新状态。 */
  control = (action: FocusAction): Promise<void> => {
    const base = this.state.clock?.cycle.revision;
    if (!base) return Promise.resolve();
    const previous = this.controlling;
    let failure = '';
    const run = (async () => {
      const revision = previous ? await previous : base;
      if (revision === null) return null;
      try {
        const result = await fetchJson('/api/focus-cycle', postJson({ ...action, revision }), FocusWriteResultSchema);
        this.noteRevision(result.revision);
        return result.revision;
      } catch (error) {
        if (!isConflict(error)) failure = messageOf(error, '操作结果未知，请核对。');
        return null;
      }
    })();
    this.controlling = run;
    return (async () => {
      await run;
      await this.refreshCycle();
      void this.refreshInbox().catch(() => undefined);
      if (this.controlling === run) this.controlling = null;
      if (failure) this.replace({ ...this.state, cycleError: failure });
    })();
  };
  /** 专注与休息时导航不主动提示；首次读到时钟前也不抢先亮出。 */
  quiet = (): boolean => {
    const { clock, cycleError } = this.state;
    if (!clock) return this.readsClock && !cycleError;
    return clock.cycle.phase === 'focus' || clock.cycle.phase === 'rest';
  };
  private stateWrite = async (id: string, input: { seen?: true; draft?: string }) => {
    const item = this.state.items.find((value) => value.id === id);
    if (!item) return;
    const result = await fetchJson(`/api/inbox/${encodeURIComponent(id)}/state`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ revision: input.draft !== undefined ? this.draftBases.get(id) ?? item.state.revision : item.state.revision, ...input }) }, Type.Object({ state: InboxStateSchema }));
    if (input.draft !== undefined || this.draftBases.get(id) === item.state.revision) this.draftBases.set(id, result.state.revision);
    const fresh = this.state.items.find((value) => value.id === id) ?? item;
    this.applyInbox({ ...fresh, state: result.state });
  };
  saveDraft = (id: string): Promise<void> => {
    clearTimeout(this.timers.get(id)); this.timers.delete(id);
    if (!mobileWritable() || !this.dirty.has(id) || !this.state.items.some((item) => item.id === id)) return Promise.resolve();
    if (this.saving.has(id)) return this.saving.get(id)!;
    const save = async () => {
      try {
        while (this.dirty.has(id)) {
          const draft = this.state.drafts[id] ?? '';
          await this.stateWrite(id, { draft });
          if (this.state.drafts[id] === draft) { this.dirty.delete(id); this.backup(); }
        }
        this.replace({ ...this.state, errors: { ...this.state.errors, [id]: '' } });
      } catch (error) {
        this.replace({ ...this.state, errors: { ...this.state.errors, [id]: error instanceof Error ? error.message : '草稿未保存，请重试。' } });
        await this.refreshInbox().catch(() => undefined);
      } finally { this.saving.delete(id); }
    };
    const result = save(); this.saving.set(id, result); return result;
  };
  retryDraft = async (id: string) => {
    await this.refreshInbox();
    this.draftBases.set(id, this.state.items.find((item) => item.id === id)?.state.revision ?? 0);
    await this.saveDraft(id);
  };
  seen = async (id: string) => {
    if (!mobileWritable() || this.state.items.find((item) => item.id === id)?.state.seen) return;
    await this.saveDraft(id);
    if (this.dirty.has(id)) return;
    try { await this.stateWrite(id, { seen: true }); await this.refreshInbox(); }
    catch { /* 查看写入失败仍保留未查看点，下次打开详情重试。 */ }
  };
  decideItem = async (item: InboxItem, decision: InboxDecision['decision'], mobile = false) => {
    if (!mobileWritable() || item.status !== 'pending') return;
    if (this.mobile) {
      const current = this.state.items.find(value => value.id === item.id);
      if (!current || current.status !== 'pending' || current.revision !== item.revision || this.checks.has(item.id)) return;
      mobile = true;
    }
    if (item.human && !item.authorization && !this.inboxOnly && !mobile) {
      if (decision === 'acknowledge' || decision === 'always-tool' || decision === 'always-service') return;
      await this.decide(item.human, decision); return;
    }
    if (this.state.pending.has(item.id) || mobile && this.state.uncertainDecisions.has(item.id)) return;
    if (this.mobile) {
      this.checks.set(item.id, item.revision);
      this.persistChecks();
    }
    const input = { revision: item.revision, decision, answer: item.mcp || decision === 'acknowledge' ? '' : this.state.drafts[item.id] ?? '' };
    this.replace({ ...this.state, pending: new Set([...this.state.pending, item.id]), errors: { ...this.state.errors, [item.id]: '' } });
    try {
      const result = await fetchJson(`/api/inbox/${encodeURIComponent(item.id)}/decision`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...input, commandId: this.command(item.id, input) }) }, Type.Object({ item: InboxItemSchema }));
      this.applyInbox(result.item);
    } catch (error) {
      const uncertain = !!this.mobile || mobile && (!(error instanceof AssistantApiError) || error.status < 400 || error.status >= 500);
      this.replace({ ...this.state,
        uncertainDecisions: uncertain ? new Set([...this.state.uncertainDecisions, item.id]) : this.state.uncertainDecisions,
        errors: { ...this.state.errors, [item.id]: uncertain ? '结果待核对' : error instanceof Error ? error.message : '决定结果未知，请核对。' },
      });
    } finally {
      this.replace({ ...this.state, pending: new Set([...this.state.pending].filter((id) => id !== item.id)) });
      if (this.mobile) {
        try { await this.readDetail(item.id); }
        catch {
          this.replace({ ...this.state, uncertainDecisions: new Set([...this.state.uncertainDecisions, item.id]),
            errors: { ...this.state.errors, [item.id]: '结果待核对' } });
        }
      }
      void this.refreshInbox().catch(() => undefined);
    }
  };
  /** inboxOnly：只经 Inbox 接口读取与决定，用于读不到任务请求列表的远程入口；决定仍由服务端委托原业务服务。readsClock：仅本机桌面读取循环时钟。 */
  constructor(private readonly inboxOnly = false, readonly readsClock = false) {
    try {
      if (this.mobile) {
        const checks: unknown = JSON.parse(this.mobile.getItem('inbox-checks') ?? '[]');
        if (Check(PendingChecks, checks)) for (const { id, revision } of checks) this.checks.set(id, revision);
        this.state = { ...this.state, uncertainDecisions: new Set(this.checks.keys()) };
      }
      const storage = this.mobile ?? (typeof sessionStorage === 'undefined' ? null : sessionStorage);
      const saved: unknown = JSON.parse(storage?.getItem('inbox-drafts') ?? 'null');
      if (saved && typeof saved === 'object') for (const [id, entry] of Object.entries(saved)) {
        if (entry && typeof entry === 'object' && typeof entry.draft === 'string' && entry.draft.length <= 4000 && Number.isInteger(entry.revision)) { this.dirty.add(id); this.draftBases.set(id, entry.revision); this.state = { ...this.state, drafts: { ...this.state.drafts, [id]: entry.draft } }; }
      }
    } catch { /* 本地恢复不可用时仍从服务端恢复已保存草稿。 */ }
  }
  private backup() {
    try { (this.mobile ?? sessionStorage).setItem('inbox-drafts', JSON.stringify(Object.fromEntries([...this.dirty].map((id) => [id, { draft: this.state.drafts[id], revision: this.draftBases.get(id) ?? 0 }])))); }
    catch { /* 服务端保存失败会在请求卡明确提示。 */ }
  }
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  snapshot = () => this.state;
  private replace(state: RequestState) {
    this.state = state.items === this.state.items ? state : { ...state, ...this.project(state.items) };
    for (const listener of this.listeners) listener();
  }
  /** 列表与数字同源：服务端给出展示资格，条目离开待处理时立即移出并扣数。 */
  private project(items: readonly InboxItem[]): Pick<RequestState, 'visiblePending' | 'pendingCount' | 'unseenCount'> {
    const visiblePending = items.filter((item) => item.status === 'pending' && this.visible.has(item.id)).sort(compareInboxItems);
    return { visiblePending, pendingCount: visiblePending.length, unseenCount: visiblePending.filter((item) => !item.state.seen).length };
  }
  private mergeRequest(base: RequestState, request: HumanRequest): RequestState {
    const existing = base.requests.find((item) => item.requestId === request.requestId);
    if (existing && (existing.revision > request.revision || (existing.status !== 'pending' && request.status === 'pending'))) return base;
    const merged = existing?.stopConfirmed && !request.stopConfirmed ? { ...request, stopConfirmed: true } : request;
    // 请求事件和决定回执直接更新当前条目，历史分页不能阻塞已确认结果。
    const items = base.items.map((item) => item.human?.requestId === merged.requestId
      && item.revision <= merged.revision && (item.status === 'pending' || merged.status !== 'pending')
      ? { ...item, human: merged, revision: merged.revision, status: merged.status, updatedAt: merged.updatedAt } : item);
    return { ...base, items, requests: [...base.requests.filter((item) => item.requestId !== request.requestId), merged] };
  }
  apply = (request: HumanRequest) => { this.replace(this.mergeRequest(this.state, request)); };
  refresh = async () => {
    const read = ++this.read;
    try {
      const requests: HumanRequest[] = [];
      let offset: number | null = 0;
      do {
        const result: HumanRequestList = await fetchJson(`/api/task-requests?limit=100&offset=${offset}`, undefined, HumanRequestListSchema);
        if (read !== this.read) return;
        requests.push(...result.requests);
        offset = result.nextOffset;
      } while (offset !== null);
      for (const request of requests) this.apply(request);
      this.replace({ ...this.state, error: '' });
    } catch (error) {
      if (read === this.read) this.replace({ ...this.state, error: error instanceof Error ? error.message : '人工请求未读取，请重试。' });
      throw error;
    }
  };
  draft = (id: string, answer: string) => {
    if (!this.dirty.has(id)) this.draftBases.set(id, this.state.items.find((item) => item.id === id)?.state.revision ?? 0);
    this.dirty.add(id);
    this.replace({ ...this.state, drafts: { ...this.state.drafts, [id]: answer } });
    this.backup();
    if (!this.state.items.some((item) => item.id === id)) return;
    clearTimeout(this.timers.get(id));
    this.timers.set(id, setTimeout(() => { void this.saveDraft(id); }, 300));
  };
  decide = async (request: HumanRequest, decision: DecideHumanRequest['decision']) => {
    if (!mobileWritable() || this.state.pending.has(request.requestId)) return;
    this.replace({ ...this.state, pending: new Set([...this.state.pending, request.requestId]), errors: { ...this.state.errors, [request.requestId]: '' } });
    try {
      const result = await fetchJson(`/api/task-requests/${encodeURIComponent(request.requestId)}/decision`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ commandId: this.command(request.requestId, { revision: request.revision, decision, answer: this.state.drafts[request.requestId] ?? '' }), revision: request.revision, decision, answer: this.state.drafts[request.requestId] ?? '' }) }, ResponseSchema);
      this.apply(result.request);
    } catch (error) {
      this.replace({ ...this.state, errors: { ...this.state.errors, [request.requestId]: error instanceof Error ? error.message : '回应未提交。' } });
      void this.refresh().catch(() => undefined);
    } finally {
      this.replace({ ...this.state, pending: new Set([...this.state.pending].filter((id) => id !== request.requestId)) });
      void this.refreshInbox().catch(() => undefined);
    }
  };
}
const Context = createContext<TaskRequestsStore | null>(null);
const noSubscription = () => () => undefined;
/** 与服务端移动入口判断一致：移动设备不能读取或控制循环，也不显示图标。 */
function isMobileDevice(): boolean {
  const { userAgentData, userAgent } = navigator as Navigator & { userAgentData?: { mobile?: boolean } };
  return userAgentData?.mobile === true || /Android|iPhone|iPad|iPod|Mobile/iu.test(userAgent);
}
export function TaskRequestsProvider({ children }: { children: ReactNode }) {
  const [store] = useState(() => new TaskRequestsStore(false, !isMobileDevice()));
  useEffect(() => {
    void store.refresh().catch(() => undefined);
    void store.refreshInbox().catch(() => undefined);
    void store.refreshCycle();
    // 后台标签页的定时器会被限流，回到前台时重新采样时钟。
    const onVisible = () => { if (document.visibilityState === 'visible') void store.refreshCycle(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [store]);
  useWorkbenchEvents((event) => {
    if (event.type === 'request.changed') store.apply(event.request);
    if (event.type === 'focus-cycle.changed') store.noteRevision(event.revision);
    // 断线期间的变化没有事件，重连后一律核对。
    if (event.type === 'workbench.connected') store.focusTime.invalidate();
    if (event.type === 'focus-cycle.changed' || event.type === 'workbench.connected') void store.refreshCycle();
    if (['focus-cycle.changed', 'inbox.changed', 'request.changed', 'workbench.connected', 'task.changed'].includes(event.type)) void store.refreshInbox().catch(() => undefined);
    if (event.type === 'workbench.connected' || event.type === 'task.changed') void store.refresh().catch(() => undefined);
  });
  return <Context.Provider value={store}>{children}</Context.Provider>;
}
/** 远程入口没有工作台事件流：可见时定时对账 Inbox，切回前台立即读取一次。 */
const REMOTE_INBOX_POLL_MS = 5000;
export function RemoteTaskRequestsProvider({ children }: { children: ReactNode }) {
  const [store] = useState(() => new TaskRequestsStore(true));
  useEffect(() => {
    const refresh = () => { if (document.visibilityState === 'visible') store.pollInbox(); };
    refresh();
    const timer = window.setInterval(refresh, REMOTE_INBOX_POLL_MS);
    document.addEventListener('visibilitychange', refresh);
    return () => { window.clearInterval(timer); document.removeEventListener('visibilitychange', refresh); };
  }, [store]);
  return <Context.Provider value={store}>{children}</Context.Provider>;
}
export function useTaskRequests() {
  const store = useContext(Context);
  const state = useSyncExternalStore(store?.subscribe ?? noSubscription, store?.snapshot ?? (() => EMPTY));
  return { ...state, store };
}
/** 导航与运行指示是否静默；只在结果变化时重绘，不随倒计时或草稿更新。 */
export function useFocusQuiet(): boolean {
  const store = useContext(Context);
  return useSyncExternalStore(store?.subscribe ?? noSubscription, store?.quiet ?? (() => false));
}
