import { createContext, useContext, useEffect, useState, useSyncExternalStore, type ReactNode } from 'react';
import { TaskListSchema, TaskReceiptSchema, TaskDetailSchema, TaskRelationsSchema, type TaskRelationSummary, type Task, type TaskDetail, type TaskList, type ForceCancelTask, type TaskControl, type CreateTask, type UpdateTask, type TaskQuery } from '@multivac/contracts';
import { newCommandId } from '../../data/command-id.js';
import { AssistantApiError, fetchJson } from '../../data/assistant-api.js';
import { useWorkbenchEvents } from '../workbench/workbench-sync-provider.js';
import { matchesTask } from './task-panel-state.js';

type PanelFilter = Pick<TaskQuery, 'query' | 'projectId' | 'viewStatus' | 'humanOnly'>;
const ranges = ['unfinished', 'finished'] as const;
export type PanelRange = typeof ranges[number];
type PanelPage = Pick<TaskList, 'total' | 'nextOffset'> & { ids: readonly string[]; windowSize: number };
const emptyPage: PanelPage = { ids: [], total: 0, nextOffset: null, windowSize: 100 };
const rangeOf = (status: Task['status']): PanelRange => status === 'done' || status === 'cancelled' ? 'finished' : 'unfinished';

function fetchTasks(query: TaskQuery) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) if (value !== undefined && !(key === 'excludeIds' && Array.isArray(value) && !value.length)) params.set(key, Array.isArray(value) ? value.join(',') : String(value));
  return fetchJson(`/api/tasks?${params}`, undefined, TaskListSchema);
}

interface State { relationVersion: number; relations: Readonly<Record<string, TaskRelationSummary>>; tasks: readonly Task[]; pages: Record<PanelRange, PanelPage>; loading: boolean; error: string; selected: string | null; openVersion: number }
const EMPTY: State = { relationVersion: 0, relations: {}, tasks: [], pages: { unfinished: emptyPage, finished: emptyPage }, loading: false, error: '', selected: null, openVersion: 0 };
export class TasksStore {
  private state: State = EMPTY;
  private listeners = new Set<() => void>();
  private read = 0;
  private opening = 0;
  private relationRead = 0;
  private readonly summaryReads = new Map<string, number>();
  private readonly eventRevisions = new Map<string, number>();
  private summaryRefresh: Promise<void> | null = null;
  private loaded = false;
  private filter: PanelFilter = {};
  private scheduled = false;
  private refreshAgain = false;
  private readonly appliedDuringRead = new Set<string>();
  private resetCachePending = false;
  private readonly deleted = new Set<string>();
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  snapshot = () => this.state;
  private replace(state: State) { this.state = state; for (const listener of this.listeners) listener(); }
  private matches(task: Task, requests: TaskDetail['requests'] = []) {
    return (this.filter.humanOnly === undefined || !!task.humanOnly === this.filter.humanOnly) && matchesTask(task, this.filter.query ?? '', this.filter.projectId ?? 'all', this.filter.viewStatus ?? 'all', requests ?? []);
  }
  // 查询只保存面板成员 ID；对象链接、会话与面板始终使用同一份任务缓存。
  setFilter = (filter: PanelFilter) => {
    const next: PanelFilter = {};
    if (filter.query?.trim()) next.query = filter.query.trim();
    if (filter.projectId) next.projectId = filter.projectId;
    if (filter.viewStatus) next.viewStatus = filter.viewStatus;
    if (filter.humanOnly !== undefined) next.humanOnly = filter.humanOnly;
    if (JSON.stringify(next) === JSON.stringify(this.filter)) return;
    this.filter = next;
    this.loaded = false;
    void this.refresh();
  };
  reconcile = () => {
    void this.refreshRelations();
    if (this.state.loading) { this.refreshAgain = true; return; }
    if (this.scheduled) return;
    this.scheduled = true;
    queueMicrotask(() => { this.scheduled = false; void this.refresh(); });
  };
  select = (selected: string | null) => { ++this.opening; this.replace({ ...this.state, selected: selected && this.deleted.has(selected) ? null : selected }); };
  open = async (id: string) => {
    const opening = ++this.opening;
    if (this.deleted.has(id)) throw new AssistantApiError('NOT_FOUND', '任务已删除。', 404);
    // 已呈现或由关系查询读到的对象可以立即打开，详情由面板加载；
    // 未知身份仍先核对，迟到结果不能夺回已切换或关闭的选择。
    const task = this.state.tasks.find((item) => item.taskId === id) ?? await this.load(id);
    if (opening !== this.opening) return;
    if (this.deleted.has(id)) throw new AssistantApiError('NOT_FOUND', '任务已删除。', 404);
    this.setFilter({});
    this.apply(task);
    this.replace({ ...this.state, selected: id, openVersion: this.state.openVersion + 1 });
  };
  load = async (id: string) => { const detail = await this.detail(id); if (this.deleted.has(id)) throw new AssistantApiError('NOT_FOUND', '任务已删除。', 404); this.cache([detail.task]); return detail.task; };
  /** 关系读取只合并共享对象与聚合事实，不触碰主面板成员、数量或分页。 */
  cache = (tasks: readonly Task[], relations: Record<string, TaskRelationSummary> = {}, version = this.state.relationVersion, read = ++this.relationRead) => {
    const cache = new Map(this.state.tasks.map((task) => [task.taskId, task]));
    for (const task of tasks) {
      if (this.deleted.has(task.taskId) || task.deletedAt) continue;
      const previous = cache.get(task.taskId);
      if (!previous || previous.revision <= task.revision) cache.set(task.taskId, task);
    }
    const accepted = Object.fromEntries(Object.entries(relations).filter(([id]) => {
      const received = tasks.find((task) => task.taskId === id);
      return !this.deleted.has(id) && (!received || received.revision >= (cache.get(id)?.revision ?? 0));
    }));
    this.replace({ ...this.state, tasks: [...cache.values()], relations: this.mergeRelations(accepted, version, read) });
  };
  private mergeRelations(relations: Record<string, TaskRelationSummary>, version: number, read: number) {
    if (version !== this.state.relationVersion) return this.state.relations;
    const next = { ...this.state.relations };
    for (const [id, summary] of Object.entries(relations)) {
      if (this.deleted.has(id) || (this.summaryReads.get(id) ?? 0) > read) continue;
      this.summaryReads.set(id, read); next[id] = summary;
    }
    return next;
  }
  invalidateRelations = () => this.replace({ ...this.state, relationVersion: this.state.relationVersion + 1, relations: {} });
  /** 补读共享缓存中的失效统计，不受面板筛选、分页或展开层级影响。 */
  refreshRelations = (): Promise<void> => {
    if (this.summaryRefresh) return this.summaryRefresh;
    // 同一轮事件先合并失效范围，再按身份批量读取，避免父任务统一结算时逐卡发请求。
    let version = this.state.relationVersion;
    this.summaryRefresh = Promise.resolve().then(async () => {
      do {
        version = this.state.relationVersion;
        const ids = this.state.tasks.filter((task) => !this.state.relations[task.taskId]).map((task) => task.taskId);
        for (let offset = 0; offset < ids.length; offset += 100) {
          await this.query({ ids: ids.slice(offset, offset + 100), includeRelations: true, limit: 100 });
          // 子任务变化不一定增加父任务 revision，必须按关系水位丢弃旧统计并重读。
          if (version !== this.state.relationVersion) break;
        }
      } while (version !== this.state.relationVersion);
    }).catch((failure: unknown) => {
      this.replace({ ...this.state, error: failure instanceof Error ? failure.message : '任务进度未读取。' });
    }).finally(() => {
      this.summaryRefresh = null;
      // 完成通知与 Promise 收尾之间也可能收到下一次变更。
      if (version !== this.state.relationVersion) return this.refreshRelations();
    });
    return this.summaryRefresh;
  };
  query = async (query: TaskQuery) => {
    const version = this.state.relationVersion;
    const read = ++this.relationRead;
    const result = await fetchTasks(query);
    this.cache(result.tasks, result.relations, version, read);
    return result;
  };
  relations = async (id: string, ancestorOffset = 0) => {
    const version = this.state.relationVersion;
    const read = ++this.relationRead;
    const result = await fetchJson(`/api/tasks/${encodeURIComponent(id)}/relations?ancestorOffset=${ancestorOffset}`, undefined, TaskRelationsSchema);
    if (!this.deleted.has(id)) this.cache([result.task, ...result.ancestors, ...result.dependencies], { [id]: result.summary }, version, read);
    return result;
  };
  private updatePages(task: Task, before: Task | undefined) {
    const pages = { ...this.state.pages };
    const id = task.taskId;
    // 关系预读可能已更新缓存中的状态，优先按面板成员判断原范围。
    const listed = ranges.find(range => pages[range].ids.includes(id));
    const prior = before ?? (task.deletedAt ? task : undefined);
    const previous = listed ?? (prior && this.matches(prior) ? rangeOf(prior.status) : undefined);
    const next = !task.deletedAt && this.matches(task) ? rangeOf(task.status) : undefined;
    if (previous === next) {
      if (next && !listed) pages[next] = { ...pages[next], ids: [...pages[next].ids, id] };
      return pages;
    }
    if (previous) {
      const page = pages[previous];
      const index = page.ids.indexOf(id);
      // 分页外补读的选中项排在已读窗口后，不占用服务端偏移。
      const total = Math.max(0, page.total - 1);
      let offset = page.nextOffset;
      if (offset !== null && index >= 0 && index < offset) offset--;
      pages[previous] = { ...page, ids: page.ids.filter(item => item !== id), total,
        nextOffset: offset !== null && offset < total ? offset : null };
    }
    if (next) {
      const page = pages[next];
      pages[next] = { ...page, ids: [id, ...page.ids], total: page.total + 1,
        nextOffset: page.nextOffset === null ? null : page.nextOffset + 1 };
    }
    return pages;
  }
  apply = (task: Task, changedEvent = false) => {
    if (this.deleted.has(task.taskId)) return;
    const before = this.state.tasks.find((item) => item.taskId === task.taskId);
    if (before && before.revision > task.revision) return;
    if (changedEvent) {
      if ((this.eventRevisions.get(task.taskId) ?? 0) >= task.revision) return;
      this.eventRevisions.set(task.taskId, task.revision);
    }
    if (this.state.loading) {
      this.appliedDuringRead.add(task.taskId);
      if (changedEvent || task.deletedAt) this.refreshAgain = true;
    }
    const pages = this.updatePages(task, before);
    if (task.deletedAt) {
      this.deleted.add(task.taskId);
      this.replace({
        ...this.state, relationVersion: this.state.relationVersion + 1, relations: {}, tasks: this.state.tasks.filter((item) => item.taskId !== task.taskId),
        pages, selected: this.state.selected === task.taskId ? null : this.state.selected,
      });
      return;
    }
    const changed = changedEvent || !before || before.revision < task.revision;
    // 预读已合并同版本对象时，事件中无法再取得旧父身份，保守重读聚合事实。
    const relations = changedEvent && (!before || before.revision === task.revision) ? {} : { ...this.state.relations };
    if (changed) {
      for (const id of [task.taskId, before?.parentTaskId, task.parentTaskId]) if (id) delete relations[id];
      for (const item of this.state.tasks) if (item.parentTaskId === task.taskId || item.dependencyIds.includes(task.taskId)) delete relations[item.taskId];
    }
    this.replace({ ...this.state, relationVersion: this.state.relationVersion + (changed ? 1 : 0), relations,
      tasks: [...this.state.tasks.filter((item) => item.taskId !== task.taskId), task].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
      pages,
    });
  };
  refresh = async ({ more, resetCache }: { more?: PanelRange; resetCache?: boolean } = {}) => {
    if (more && (this.state.loading || this.state.pages[more].nextOffset === null)) return;
    if (resetCache) this.resetCachePending = true;
    const reconcileCache = this.resetCachePending;
    const read = ++this.read;
    this.appliedDuringRead.clear();
    const relationVersion = this.state.relationVersion;
    const relationRead = ++this.relationRead;
    const relations: Record<string, TaskRelationSummary> = {};
    const pages = { ...(this.loaded ? this.state.pages : EMPTY.pages) };
    const filter = this.filter;
    this.replace({ ...this.state, loading: true, error: '' });
    try {
      const received: Task[] = [];
      await Promise.all(ranges.map(async range => {
        if (more && range !== more) return;
        const status = filter.viewStatus;
        if (status && (status === 'done' || status === 'cancelled') !== (range === 'finished')) return;
        const scope: TaskQuery = range === 'finished' ? { statuses: ['done', 'cancelled'] } : { viewStatus: 'unfinished' };
        const page = pages[range];
        const prefix = more ? page.nextOffset ?? 0 : 0;
        const ids = new Set(page.ids.slice(0, prefix));
        const windowSize = page.windowSize + (more ? 100 : 0);
        let offset = more ? page.nextOffset : 0;
        let remaining = more ? 1 : windowSize / 100;
        while (offset !== null && remaining-- > 0) {
          const result = await fetchTasks({ ...scope, ...filter, includeRelations: true, limit: 100, sort: 'recent', offset });
          if (read !== this.read) return;
          received.push(...result.tasks);
          for (const task of result.tasks) ids.add(task.taskId);
          Object.assign(relations, result.relations);
          if (more) for (const id of page.ids.slice(prefix)) ids.add(id);
          offset = result.nextOffset;
          pages[range] = { ids: [...ids], total: result.total, nextOffset: offset, windowSize };
        }
      }));
      if (read !== this.read) return;
      const listed = new Set(received.map(task => task.taskId));
      let selectedCleared: string | null = null;
      let selected = this.state.selected;
      while (!more && selected && !listed.has(selected)) {
        const lookup = selected;
        // 核对期间仍可切换任务；只保留最后选中的对象，迟到详情不能夺回选中。
        try {
          const detail = await this.detail(lookup);
          if (read !== this.read) return;
          if (this.state.selected !== lookup) { selected = this.state.selected; continue; }
          const current = this.state.tasks.find((task) => task.taskId === lookup);
          const task = current && current.revision > detail.task.revision ? current : detail.task;
          received.push(task);
          listed.add(lookup);
          if (this.matches(task, detail.requests)) {
            const range = rangeOf(task.status);
            pages[range] = { ...pages[range], ids: [...pages[range].ids, lookup] };
          } else selectedCleared = lookup;
        } catch (failure) {
          if (!(failure instanceof AssistantApiError) || failure.code !== 'NOT_FOUND') throw failure;
          if (read !== this.read) return;
          this.deleted.add(lookup);
          if (this.state.selected !== lookup) { selected = this.state.selected; continue; }
          selectedCleared = lookup;
        }
        break;
      }
      if (reconcileCache) {
        // 重连重新核对共享的关系对象；分页未出现不能作为删除证明。
        const extras = this.state.tasks.map(task => task.taskId).filter(id => !listed.has(id));
        for (let offset = 0; offset < extras.length; offset += 100) {
          const ids = extras.slice(offset, offset + 100);
          const page = await this.query({ ids, limit: 100, includeRelations: true });
          if (read !== this.read) return;
          if (relationVersion !== this.state.relationVersion) break;
          const found = new Set(page.tasks.map((task) => task.taskId));
          for (const id of ids) if (!found.has(id)) this.deleted.add(id);
        }
      }
      const cache = new Map(this.state.tasks.map(task => [task.taskId, task]));
      for (const task of received) {
        const current = cache.get(task.taskId);
        if (!current || current.revision <= task.revision) cache.set(task.taskId, task);
      }
      for (const id of this.deleted) cache.delete(id);
      // 两个范围可能读到不同版本；先发布按最新任务归并的成员，补读再校准总数和偏移。
      const changed = this.appliedDuringRead;
      for (const task of received) {
        if ((cache.get(task.taskId)?.revision ?? 0) > task.revision) {
          changed.add(task.taskId);
          delete relations[task.taskId];
        }
      }
      const members: Record<PanelRange, string[]> = { unfinished: [], finished: [] };
      for (const id of new Set([...pages.unfinished.ids, ...pages.finished.ids, ...changed])) {
        const task = cache.get(id);
        if (!task || (changed.has(id) && !this.matches(task))) continue;
        members[rangeOf(task.status)].push(id);
      }
      for (const range of ranges) pages[range] = { ...pages[range], ids: members[range] };
      this.loaded = true;
      // 重连核对被事件或筛选切换打断时，后续刷新仍需核对分页外缓存。
      if (reconcileCache) {
        if (relationVersion === this.state.relationVersion) this.resetCachePending = false;
        else this.refreshAgain = true;
      }
      this.replace({ ...this.state, relations: this.mergeRelations(relations, relationVersion, relationRead), tasks: [...cache.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.taskId.localeCompare(b.taskId)), pages, loading: false,
        selected: this.state.selected === selectedCleared || (this.state.selected && this.deleted.has(this.state.selected)) ? null : this.state.selected });
    } catch (failure) {
      if (read === this.read) this.replace({ ...this.state, pages: this.loaded ? this.state.pages : EMPTY.pages, loading: false, error: failure instanceof Error ? failure.message : '任务未读取。' });
    } finally {
      if (read === this.read && this.refreshAgain) { this.refreshAgain = false; this.reconcile(); }
    }
  };
  ensure = () => { if (!this.loaded && !this.state.loading) void this.refresh(); };
  detail = (id: string, before?: number) => fetchJson(`/api/tasks/${encodeURIComponent(id)}${before ? `?before=${before}` : ''}`, undefined, TaskDetailSchema);
  create = async (input: CreateTask) => {
    const result = await fetchJson('/api/tasks', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input) }, TaskReceiptSchema); this.apply(result.task); this.reconcile(); return result.task;
  };
  update = async (task: Task, patch: UpdateTask['patch'], commandId: string = newCommandId()) => {
    const result = await fetchJson(`/api/tasks/${encodeURIComponent(task.taskId)}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ commandId, revision: task.revision, patch }) }, TaskReceiptSchema); this.apply(result.task); this.reconcile(); return result.task;
  };
  forceCancel = async (taskId: string, input: ForceCancelTask) => {
    const result = await fetchJson(`/api/tasks/${encodeURIComponent(taskId)}/force-cancel`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input),
    }, TaskReceiptSchema);
    this.apply(result.task);
    this.reconcile();
  };
  remove = async (task: Task, commandId = newCommandId()) => {
    const result = await fetchJson(`/api/tasks/${encodeURIComponent(task.taskId)}`, {
      method: 'DELETE', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ commandId, revision: task.revision }),
    }, TaskReceiptSchema);
    this.apply(result.task);
    this.reconcile();
    return result.task;
  };
  confirmHumanCompletion = async (task: Task) => {
    const result = await fetchJson(`/api/tasks/${task.taskId}/confirm-completion`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ commandId: newCommandId(), revision: task.revision }) }, TaskReceiptSchema);
    this.apply(result.task); this.reconcile(); return result.task;
  };
  control = async (task: Pick<Task, 'taskId' | 'revision'>, action: TaskControl['action']) => {
    try {
      const result = await fetchJson(`/api/tasks/${encodeURIComponent(task.taskId)}/control`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ commandId: newCommandId(), revision: task.revision, action }) }, TaskReceiptSchema); this.apply(result.task);
    } finally { const detail = await this.detail(task.taskId); this.apply(detail.task); this.reconcile(); }
  };
}
const Context = createContext<TasksStore | null>(null);
export function TasksProvider({ children }: { children: ReactNode }) {
  const [store] = useState(() => new TasksStore());
  useEffect(() => { store.ensure(); }, [store]);
  useWorkbenchEvents((event) => {
    if (event.type === 'task.changed') { store.apply(event.task, true); store.reconcile(); }
    if (event.type === 'request.changed') store.reconcile();
    if (event.type === 'workbench.connected') { store.invalidateRelations(); void store.refresh({ resetCache: true }); void store.refreshRelations(); }
  });
  return <Context.Provider value={store}>{children}</Context.Provider>;
}
export function useTasks() {
  const store = useContext(Context);
  const state = useSyncExternalStore(store?.subscribe ?? (() => () => undefined), store?.snapshot ?? (() => EMPTY));
  return { ...state, store };
}
