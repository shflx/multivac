import { createContext, useContext, useEffect, useState, useSyncExternalStore, type ReactNode } from 'react';
import { Type } from 'typebox';
import { InboxItemSchema, InboxListSchema, InboxStateSchema, type InboxItem, type InboxList, type InboxDecision, HumanRequestSchema, HumanRequestListSchema, type HumanRequestList, type HumanRequest, type DecideHumanRequest, type McpEffect } from '@multivac/contracts';
import { AssistantApiError, fetchJson } from '../../data/assistant-api.js';
import { newCommandId } from '../../data/command-id.js';
import { useWorkbenchEvents } from '../workbench/workbench-sync-provider.js';

const ResponseSchema = Type.Object({ request: HumanRequestSchema }, { additionalProperties: false });
interface RequestState { items: readonly InboxItem[]; inboxError: string; loaded: boolean; pendingCount: number; unseenCount: number; error: string; requests: readonly HumanRequest[]; drafts: Readonly<Record<string, string>>; pending: ReadonlySet<string>; uncertainDecisions: ReadonlySet<string>; errors: Readonly<Record<string, string>>; arrival: InboxArrival }
/** 本页面首次读到之后新出现的待处理条目；seq 每次有新增时递增，一次刷新内的多条合并为一次。 */
export interface InboxArrival { seq: number; items: readonly InboxItem[] }
const EMPTY: RequestState = { items: [], inboxError: '', loaded: false, pendingCount: 0, unseenCount: 0, error: '', requests: [], drafts: {}, pending: new Set(), uncertainDecisions: new Set(), errors: {}, arrival: { seq: 0, items: [] } };
export class TaskRequestsStore {
  private state: RequestState = EMPTY;
  private readonly listeners = new Set<() => void>();
  private read = 0;
  private inboxRefresh: Promise<void> | null = null;
  private inboxRefreshAgain = false;
  private dirty = new Set<string>();
  private draftBases = new Map<string, number>();
  private timers = new Map<string, ReturnType<typeof setTimeout>>();
  private saving = new Map<string, Promise<void>>();
  private commands = new Map<string, { fingerprint: string; commandId: string }>();
  /** 本页面见过的待处理条目；首次读取只作为基线，重连或刷新补回的旧条目不算新增。 */
  private knownPending: Set<string> | null = null;
  private command(id: string, input: unknown): string {
    const fingerprint = JSON.stringify(input);
    const previous = this.commands.get(id);
    if (previous?.fingerprint === fingerprint) return previous.commandId;
    const commandId = newCommandId();
    this.commands.set(id, { fingerprint, commandId });
    return commandId;
  }
  applyInbox = (item: InboxItem) => {
    const existing = this.state.items.find((value) => value.id === item.id);
    const state = existing && existing.state.revision > item.state.revision ? existing.state : item.state;
    const current = existing && (existing.revision > item.revision || (existing.status !== 'pending' && item.status === 'pending')) ? existing : item;
    const merged = { ...current, state };
    if (merged.human) this.apply(merged.human);
    this.replace({ ...this.state, items: [...this.state.items.filter((value) => value.id !== item.id), merged],
      drafts: this.dirty.has(item.id) ? this.state.drafts : { ...this.state.drafts, [item.id]: state.draft } });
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
      let offset: number | null = 0;
      const items: InboxItem[] = [];
      let counts = { pendingCount: 0, unseenCount: 0 };
      do {
        const page: InboxList = await fetchJson(`/api/inbox?status=all&limit=100&offset=${offset}`, undefined, InboxListSchema);
        items.push(...page.items); offset = page.nextOffset;
        counts = { pendingCount: page.pendingCount, unseenCount: page.unseenCount };
      } while (offset !== null);
      for (const item of items) this.applyInbox(item);
      this.replace({ ...this.state, ...counts, loaded: true, inboxError: '', arrival: this.detectArrival() });
    } catch (error) {
      this.replace({ ...this.state, inboxError: error instanceof Error ? error.message : 'Inbox 未读取。' });
      throw error;
    }
  }
  private detectArrival(): InboxArrival {
    const pending = this.state.items.filter((item) => item.status === 'pending');
    const known = this.knownPending;
    const fresh = known ? pending.filter((item) => !known.has(item.id)) : [];
    this.knownPending = new Set([...(known ?? []), ...pending.map((item) => item.id)]);
    return fresh.length ? { seq: this.state.arrival.seq + 1, items: fresh } : this.state.arrival;
  }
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
    if (!this.dirty.has(id) || !this.state.items.some((item) => item.id === id)) return Promise.resolve();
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
    if (this.state.items.find((item) => item.id === id)?.state.seen) return;
    await this.saveDraft(id);
    if (this.dirty.has(id)) return;
    try { await this.stateWrite(id, { seen: true }); await this.refreshInbox(); }
    catch { /* 查看写入失败仍保留未查看点，下次打开详情重试。 */ }
  };
  /** effects 仅用于首次调用的 MCP 许可：用户在决定中一并确认的工具效果。 */
  decideItem = async (item: InboxItem, decision: InboxDecision['decision'], effects?: McpEffect[], mobile = false) => {
    if (item.human && !item.authorization && !this.inboxOnly && !mobile) {
      if (decision === 'acknowledge') return;
      await this.decide(item.human, decision); return;
    }
    if (this.state.pending.has(item.id) || mobile && this.state.uncertainDecisions.has(item.id)) return;
    const input = { revision: item.revision, decision, answer: decision === 'acknowledge' ? '' : this.state.drafts[item.id] ?? '', ...(effects?.length ? { effects } : {}) };
    this.replace({ ...this.state, pending: new Set([...this.state.pending, item.id]), errors: { ...this.state.errors, [item.id]: '' } });
    try {
      const result = await fetchJson(`/api/inbox/${encodeURIComponent(item.id)}/decision`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...input, commandId: this.command(item.id, input) }) }, Type.Object({ item: InboxItemSchema }));
      this.applyInbox(result.item);
    } catch (error) {
      const uncertain = mobile && (!(error instanceof AssistantApiError) || error.status < 400 || error.status >= 500);
      this.replace({ ...this.state,
        uncertainDecisions: uncertain ? new Set([...this.state.uncertainDecisions, item.id]) : this.state.uncertainDecisions,
        errors: { ...this.state.errors, [item.id]: uncertain ? '结果待核对' : error instanceof Error ? error.message : '决定结果未知，请核对。' },
      });
    } finally {
      this.replace({ ...this.state, pending: new Set([...this.state.pending].filter((id) => id !== item.id)) });
      void this.refreshInbox().catch(() => undefined);
    }
  };
  /** inboxOnly：只经 Inbox 接口读取与决定，用于读不到任务请求列表的远程入口；决定仍由服务端委托原业务服务。 */
  constructor(private readonly inboxOnly = false) {
    try {
      const saved: unknown = typeof sessionStorage === 'undefined' ? null : JSON.parse(sessionStorage.getItem('inbox-drafts') ?? 'null');
      if (saved && typeof saved === 'object') for (const [id, entry] of Object.entries(saved)) {
        if (entry && typeof entry === 'object' && typeof entry.draft === 'string' && entry.draft.length <= 4000 && Number.isInteger(entry.revision)) { this.dirty.add(id); this.draftBases.set(id, entry.revision); this.state = { ...this.state, drafts: { ...this.state.drafts, [id]: entry.draft } }; }
      }
    } catch { /* 本地恢复不可用时仍从服务端恢复已保存草稿。 */ }
  }
  private backup() {
    try { if (typeof sessionStorage !== 'undefined') sessionStorage.setItem('inbox-drafts', JSON.stringify(Object.fromEntries([...this.dirty].map((id) => [id, { draft: this.state.drafts[id], revision: this.draftBases.get(id) ?? 0 }])))); }
    catch { /* 服务端保存失败会在请求卡明确提示。 */ }
  }
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  snapshot = () => this.state;
  private replace(state: RequestState) { this.state = state; for (const listener of this.listeners) listener(); }
  apply = (request: HumanRequest) => {
    const existing = this.state.requests.find((item) => item.requestId === request.requestId);
    if (existing && (existing.revision > request.revision || (existing.status !== 'pending' && request.status === 'pending'))) return;
    const merged = existing?.stopConfirmed && !request.stopConfirmed ? { ...request, stopConfirmed: true } : request;
    // 请求事件和决定回执直接更新当前条目，历史分页不能阻塞已确认结果。
    const items = this.state.items.map((item) => item.human?.requestId === merged.requestId
      && item.revision <= merged.revision && (item.status === 'pending' || merged.status !== 'pending')
      ? { ...item, human: merged, revision: merged.revision, status: merged.status, updatedAt: merged.updatedAt } : item);
    this.replace({ ...this.state, items, requests: [...this.state.requests.filter((item) => item.requestId !== request.requestId), merged] });
  };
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
    if (this.state.pending.has(request.requestId)) return;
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
export function TaskRequestsProvider({ children }: { children: ReactNode }) {
  const [store] = useState(() => new TaskRequestsStore());
  useEffect(() => { void store.refresh().catch(() => undefined); void store.refreshInbox().catch(() => undefined); }, [store]);
  useWorkbenchEvents((event) => {
    if (event.type === 'request.changed') store.apply(event.request);
    if (['inbox.changed', 'request.changed', 'workbench.connected', 'task.changed'].includes(event.type)) void store.refreshInbox().catch(() => undefined);
    if (event.type === 'workbench.connected' || event.type === 'task.changed') void store.refresh().catch(() => undefined);
  });
  return <Context.Provider value={store}>{children}</Context.Provider>;
}
/** 远程入口没有工作台事件流：可见时定时对账 Inbox，切回前台立即读取一次。 */
const REMOTE_INBOX_POLL_MS = 5000;
export function RemoteTaskRequestsProvider({ children }: { children: ReactNode }) {
  const [store] = useState(() => new TaskRequestsStore(true));
  useEffect(() => {
    const refresh = () => { if (document.visibilityState === 'visible') void store.refreshInbox().catch(() => undefined); };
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
