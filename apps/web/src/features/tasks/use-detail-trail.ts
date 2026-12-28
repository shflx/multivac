import { useEffect, useRef, useState, type RefObject } from 'react';
import { focusWithoutTooltip } from '../../components/tooltip.js';
import { shellOwnsEscape } from '../../app/shell-shortcuts.js';
import type { SchedulesModel } from '../schedules/use-schedules.js';
import type { TasksStore } from './tasks-provider.js';

export interface DetailTarget { kind: 'task' | 'schedule' | 'process'; id: string }
/** 打开详情的按钮：重新渲染后元素会失效，再按 data-opens 在原区域找回同一入口。 */
interface Origin { element: HTMLElement | null; opens: string; inRail: boolean }
interface DetailLayer extends DetailTarget {
  origin: Origin;
  /** 打开时上一层正处于完整详情；退回侧栏后原入口已不在，不能误认侧栏中指向同一任务的按钮。 */
  openedInPage: boolean;
  /** 该任务从侧栏展开完整详情时的入口，退回侧栏后焦点还给它。 */
  expandedFrom?: Origin;
}

const DETAIL = '.task-inspector, .task-rail-detail';
/** 没有记录展开入口时（如在完整详情之间打开的任务），以侧栏的“展开完整详情”按钮代替。 */
const EXPAND_BUTTON: Origin = { element: null, opens: 'page:toolbar', inRail: true };

/** 按先后顺序找第一个仍可用的入口。 */
function findEntry(scope: HTMLElement | null, origins: readonly Origin[]): HTMLElement | null {
  for (const { element, opens } of origins) {
    const entry = element?.isConnected ? element : scope?.querySelector<HTMLElement>(`[data-opens="${CSS.escape(opens)}"]`);
    if (entry) return entry;
  }
  return null;
}

/**
 * 把焦点还给右栏中的入口。关系列表等内容是异步渲染的，入口出现前先停在 fallback，出现后再移过去；
 * 用户有任何操作或焦点已移到别处时立即结束，不抢焦点。返回停止函数。
 */
function restoreInRail(rail: HTMLElement, origins: readonly Origin[], fallback: () => HTMLElement | null): () => void {
  const controller = new AbortController();
  let placed: HTMLElement | null = null;
  const place = () => {
    const current = document.activeElement;
    // 入口被重新渲染移除时焦点会落到 body，仍需找回；落在其他元素上则说明焦点已被移走。
    if (placed && current !== placed && current !== document.body) { controller.abort(); return; }
    const entry = findEntry(rail, origins);
    placed = entry ?? fallback();
    if (!placed || placed === current) return;
    focusWithoutTooltip(placed);
    if (entry) entry.scrollIntoView({ block: 'nearest' });
  };

  const observer = new MutationObserver(place);
  observer.observe(rail, { childList: true, subtree: true });
  controller.signal.addEventListener('abort', () => observer.disconnect());
  for (const type of ['pointerdown', 'keydown', 'wheel']) {
    document.addEventListener(type, () => controller.abort(), { capture: true, passive: true, signal: controller.signal });
  }
  place();
  return () => controller.abort();
}

/**
 * 任务页右栏的详情层级：从列表或总览打开会替换全部层级，从详情内的链接打开则叠加一层。
 * 完整详情是最上层任务的展开状态，返回时先退回侧栏详情，再逐层退回总览。
 */
export function useDetailTrail({ active, store, selected, openVersion, schedules, cached, panelRef, railRef }: {
  active: boolean; store: TasksStore | null; selected: string | null; openVersion: number; schedules: SchedulesModel;
  /** 任务仍在缓存中；已删除的任务不再作为可返回的层级。 */
  cached: (taskId: string) => boolean;
  panelRef: RefObject<HTMLElement | null>; railRef: RefObject<HTMLElement | null>;
}) {
  const [trail, setTrail] = useState<readonly DetailLayer[]>([]);
  const [expanded, setExpanded] = useState(false);
  const [focusTick, setFocusTick] = useState(0);
  // 选中项变化可能先于层级状态渲染，用同步副本判断变化来自本页还是外部入口。
  const latest = useRef(trail);
  // 每次导航递增，迟到的任务读取不能夺回已经切换的详情。
  const navigation = useRef(0);
  const pendingFocus = useRef<'detail' | readonly Origin[] | null>(null);
  const stopRestoring = useRef<(() => void) | null>(null);

  const layers = trail.filter((layer) => layer.kind !== 'task' || cached(layer.id));
  const top = layers.at(-1) ?? null;
  const full = expanded && top?.kind === 'task';

  function requestFocus(target: 'detail' | readonly Origin[]) {
    pendingFocus.current = target;
    setFocusTick((tick) => tick + 1);
  }
  /** 更新层级，并让任务仓库与安排模型的选中项跟随最上层。 */
  function commit(next: readonly DetailLayer[]) {
    ++navigation.current;
    stopRestoring.current?.();
    latest.current = next;
    setTrail(next);
    const current = next.at(-1);
    store?.select(current?.kind === 'task' ? current.id : null);
    schedules.select(current?.kind === 'schedule' ? current.id : null);
  }
  function originOf(target: DetailTarget, trigger: HTMLElement | null, stacked = false): Origin {
    return { element: trigger, opens: trigger?.dataset.opens ?? `${target.kind}:${target.id}`, inRail: stacked || (!!trigger && !!railRef.current?.contains(trigger)) };
  }

  function open(target: DetailTarget, trigger: HTMLElement | null, stacked = false) {
    const layer = { ...target, origin: originOf(target, trigger, stacked), openedInPage: stacked && full };
    // 从侧栏打开说明上一层已收起，清除它以前的展开入口，避免之后误用。
    const below = full || !top ? layers : [...layers.slice(0, -1), { ...top, expandedFrom: undefined }];
    commit(stacked ? [...below, layer] : [layer]);
    if (!stacked) setExpanded(false);
    requestFocus('detail');
  }
  /** 尚未读到的任务先核对再打开；读取期间切换了详情则放弃结果。 */
  async function openTask(id: string, trigger: HTMLElement | null, stacked = false) {
    const read = ++navigation.current;
    if (!cached(id)) await store!.load(id);
    if (read === navigation.current) open({ kind: 'task', id }, trigger, stacked);
  }
  /** 退回上一层；没有上一层时回到总览。完整详情在任务之间返回时保持展开。 */
  function pop() {
    const next = layers.slice(0, -1);
    const previous = next.at(-1);
    commit(next);
    if (previous?.kind !== 'task') setExpanded(false);
    if (!top) return;
    // 按打开时的层级决定：从完整详情打开却退回侧栏时，还给当初展开完整详情的入口；其余还给打开它的入口。
    if (top.openedInPage && !full) requestFocus([previous?.expandedFrom ?? EXPAND_BUTTON]);
    else requestFocus(previous?.kind === 'task' ? [top.origin, EXPAND_BUTTON] : [top.origin]);
  }
  /** 直接回到总览，焦点还给最初打开详情的入口。 */
  function close({ restoreFocus = true } = {}) {
    const origin = trail[0]?.origin;
    commit([]);
    setExpanded(false);
    if (restoreFocus && origin) requestFocus([origin]);
  }
  function expand(trigger: HTMLElement) {
    const expandedFrom = { ...EXPAND_BUTTON, opens: trigger.dataset.opens ?? EXPAND_BUTTON.opens };
    latest.current = latest.current.map((layer) => layer === top ? { ...layer, expandedFrom } : layer);
    setTrail(latest.current);
    setExpanded(true);
    requestFocus('detail');
  }
  function collapse() {
    setExpanded(false);
    requestFocus([top?.expandedFrom ?? EXPAND_BUTTON]);
  }

  // 对象链接、工作会话等外部入口直接改任务仓库的选中项，按替换处理；选中的任务被删除时移除对应层级。
  useEffect(() => {
    const current = latest.current.at(-1);
    const currentTask = current?.kind === 'task' ? current.id : null;
    if (selected === currentTask) return;
    if (!selected) { commit(latest.current.filter((layer) => layer.id !== currentTask)); return; }
    commit([{ kind: 'task', id: selected, origin: originOf({ kind: 'task', id: selected }, null), openedInPage: false }]);
    setExpanded(false);
  }, [selected, openVersion]);
  // 新建安排或核对回执后，安排模型会自动选中结果，同样按替换展开。
  useEffect(() => {
    const id = schedules.selected;
    const current = latest.current.at(-1);
    if (!id || (current?.kind === 'schedule' && current.id === id)) return;
    commit([{ kind: 'schedule', id, origin: originOf({ kind: 'schedule', id }, null), openedInPage: false }]);
    setExpanded(false);
  }, [schedules.selected]);

  useEffect(() => {
    const target = pendingFocus.current;
    pendingFocus.current = null;
    if (!target) return;
    let stop = () => {};
    const frame = requestAnimationFrame(() => {
      const rail = railRef.current;
      const detail = () => rail?.querySelector<HTMLElement>(DETAIL) ?? null;
      if (target === 'detail') { detail()?.focus({ preventScroll: true }); return; }
      const fallback = () => detail() ?? panelRef.current;
      if (rail && target[0]?.inRail) { stop = restoreInRail(rail, target, fallback); return; }
      const destination = findEntry(panelRef.current, target) ?? fallback();
      if (destination) focusWithoutTooltip(destination);
    });
    const cancel = () => { cancelAnimationFrame(frame); stop(); };
    stopRestoring.current = cancel;
    return cancel;
  }, [focusTick]);

  // Esc 每次只退一层。焦点可能已随卸载的按钮落到 body，因此在文档上监听；
  // 早于外壳的 window 监听执行，详情打开时不会离开管理页。侧栏内的 Esc 仍由外壳收起侧栏。
  const escape = useRef<() => boolean>(() => false);
  escape.current = () => {
    if (!active || !top) return false;
    if (full) collapse(); else pop();
    return true;
  };
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.target instanceof Element && event.target.closest('.multivac-sidebar')) return;
      if (shellOwnsEscape(event) && escape.current()) event.preventDefault();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, []);

  return { top, previous: layers.at(-2) ?? null, full, open, openTask, pop, close, expand, collapse };
}
