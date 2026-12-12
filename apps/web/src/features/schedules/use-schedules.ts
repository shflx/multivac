import { Check } from 'typebox/value';
import { useCallback, useEffect, useRef, useState } from 'react';
import { type ControlSchedule, type ScheduleDetail, type ScheduleDraft, type ScheduleList, type Schedule, CreateScheduleSchema, UpdateScheduleSchema, ControlScheduleSchema } from '@multivac/contracts';
import { useConfirm } from '../../components/confirm-card.js';
import { AssistantApiError } from '../../data/assistant-api.js';
import { newCommandId } from '../../data/command-id.js';
import * as api from '../../data/schedules-api.js';
import { useWorkbenchEvents } from '../workbench/workbench-sync-provider.js';

/** 按安排状态分别读取；启用中与已暂停按下次触发排序展示，已结束与已删除作为历史默认折叠。 */
export const SCHEDULE_LIST_STATES = ['active', 'paused', 'completed', 'deleted'] as const;
export type ScheduleListState = (typeof SCHEDULE_LIST_STATES)[number];
export type ScheduleListItem = ScheduleList['items'][number];
export const SCHEDULE_GROUP_LIMIT = 100;
export const SCHEDULE_HISTORY_SIZE = 5;
export type ScheduleContext = Awaited<ReturnType<typeof api.getScheduleContext>>;

const pendingKey = 'multivac.schedule.pending-command';
function readPending(): api.ScheduleWrite | null {
  try {
    const value = JSON.parse(sessionStorage.getItem(pendingKey) ?? 'null');
    const schema = value?.path === '' ? CreateScheduleSchema : value?.path === '/update' ? UpdateScheduleSchema : value?.path === '/control' ? ControlScheduleSchema : null;
    return schema && Check(schema, value.body) ? value : null;
  } catch { return null; }
}

function message(cause: unknown) { return cause instanceof Error ? cause.message : '读取或保存安排失败。'; }

/** 下次触发早的在前，没有下次触发的排在最后；同一时刻按名称稳定排序。 */
export function byNextTrigger(a: ScheduleListItem, b: ScheduleListItem): number {
  if (a.nextAt && b.nextAt) return Date.parse(a.nextAt) - Date.parse(b.nextAt) || a.name.localeCompare(b.name);
  if (a.nextAt || b.nextAt) return a.nextAt ? -1 : 1;
  return a.name.localeCompare(b.name);
}

/**
 * 定时安排的读取、详情与写入：任务页侧栏的列表和详情共用同一份状态。
 * 写入前把完整命令存入 sessionStorage，响应丢失后只核对原回执或重试原命令，不另造身份重放副作用。
 */
export function useSchedules({ active, query }: { active: boolean; query: string }) {
  const [groups, setGroups] = useState<Record<ScheduleListState, ScheduleList> | null>(null);
  const [selected, setSelected] = useState<string | null>(null), [detail, setDetail] = useState<ScheduleDetail | null>(null), [historyOffset, setHistoryOffset] = useState(0);
  const [context, setContext] = useState<ScheduleContext | null>(null), [editor, setEditor] = useState<{ schedule: Schedule | null; key: string } | null>(null);
  const [error, setError] = useState(''), [busy, setBusy] = useState(false), [pending, setPending] = useState(readPending), [unsavedCommand, setUnsavedCommand] = useState(false);
  const listSeq = useRef(0), detailSeq = useRef(0), contextSeq = useRef(0), lock = useRef(false), confirm = useConfirm();
  const search = query.trim();

  const refreshList = useCallback(async () => {
    const seq = ++listSeq.current;
    const params = (state: ScheduleListState) => {
      const params = new URLSearchParams({ state, offset: '0', limit: String(SCHEDULE_GROUP_LIMIT) });
      if (search) params.set('query', search);
      return params;
    };
    try {
      const lists = await Promise.all(SCHEDULE_LIST_STATES.map((state) => api.listSchedules(params(state))));
      if (seq === listSeq.current) setGroups(Object.fromEntries(SCHEDULE_LIST_STATES.map((state, index) => [state, lists[index]])) as Record<ScheduleListState, ScheduleList>);
    } catch (cause) { if (seq === listSeq.current) setError(message(cause)); }
  }, [search]);
  const refreshDetail = useCallback(async () => {
    const seq = ++detailSeq.current;
    if (!selected) { setDetail(null); return; }
    try {
      const result = await api.getSchedule(selected, historyOffset, SCHEDULE_HISTORY_SIZE);
      if (seq !== detailSeq.current) return;
      setDetail(result);
      if (historyOffset && !result.history.items.length) setHistoryOffset(0);
    } catch (cause) { if (seq === detailSeq.current) setError(message(cause)); }
  }, [selected, historyOffset]);
  const refresh = useCallback(async () => { await Promise.all([refreshList(), refreshDetail()]); }, [refreshList, refreshDetail]);
  useEffect(() => { if (!active) return; void refresh(); return () => { listSeq.current++; detailSeq.current++; }; }, [active, refresh]);
  const refreshContext = useCallback(async () => {
    const seq = ++contextSeq.current;
    try { const result = await api.getScheduleContext(Intl.DateTimeFormat().resolvedOptions().timeZone); if (seq === contextSeq.current) setContext(result); }
    catch (cause) { if (seq === contextSeq.current) setError(message(cause)); }
  }, []);
  useEffect(() => { if (!active) return; void refreshContext(); return () => { contextSeq.current++; }; }, [active, refreshContext]);
  useWorkbenchEvents((event) => { if (active && (event.type === 'schedules.changed' || event.type === 'workbench.connected')) void refresh(); });

  function select(id: string | null) { if (id === selected) return; setDetail(null); setSelected(id); setHistoryOffset(0); }
  function clearPending() { sessionStorage.removeItem(pendingKey); setPending(null); setUnsavedCommand(false); }

  async function write(command: api.ScheduleWrite) {
    if (lock.current) return;
    lock.current = true; setBusy(true); setError('');
    try {
      // 请求前保存完整命令。连接中断后先查回执，不能另造身份重放副作用。
      sessionStorage.setItem(pendingKey, JSON.stringify(command)); setPending(command); setUnsavedCommand(false);
      const result = await api.writeSchedule(command);
      clearPending(); setEditor(null);
      if (command.path !== '/control' && result.scheduleId !== selected) { setDetail(null); setSelected(result.scheduleId); }
      setHistoryOffset(0);
      await refresh();
    } catch (cause) {
      if (cause instanceof AssistantApiError && cause.status >= 400 && cause.status < 500 && cause.status !== 408) clearPending();
      setError(message(cause)); throw cause;
    } finally { lock.current = false; setBusy(false); }
  }
  async function reconcile() {
    if (!pending || lock.current) return;
    lock.current = true; setBusy(true); setError('');
    try {
      const receipt = await api.reconcileSchedule(pending.body.commandId);
      if (receipt.saved) { clearPending(); setEditor(null); if (receipt.result) setSelected(receipt.result.scheduleId); await refresh(); }
      else { setUnsavedCommand(true); setError('尚未查到上次操作的结果。可以再核对，或重试原命令（不会重复执行）。'); }
    } catch (cause) { setError(message(cause)); } finally { lock.current = false; setBusy(false); }
  }
  async function save(draft: ScheduleDraft) {
    if (pending) return;
    await write(editor?.schedule
      ? { path: '/update', body: { ...draft, scheduleId: editor.schedule.scheduleId, revision: editor.schedule.revision, commandId: newCommandId() } }
      : { path: '', body: { ...draft, commandId: newCommandId() } });
  }

  async function control(schedule: Schedule, operation: ControlSchedule['operation'], running = false) {
    if (pending || busy) return;
    // 暂停与启用可随时撤回，直接执行；会产生副作用或不可撤回的操作先确认。
    const confirmations: Partial<Record<ControlSchedule['operation'], { title: string; description: string; danger?: boolean }>> = {
      trigger: { title: '立即执行一次', description: running ? '这一轮仍未结束，本次将记为跳过。原定计划时间保持不变。' : '新增一次手动触发，原定计划时间保持不变。' },
      stop: { title: '停止本次', description: '只结束当前这一轮，不暂停安排。停止结果未确认前，安排仍保持占用。', danger: true },
      delete: { title: '删除安排', description: `删除“${schedule.name}”后不再触发。触发记录、执行会话和已生成的 Inbox 通知都会保留。`, danger: true },
    };
    const ask = confirmations[operation];
    if (ask && !await confirm({ title: ask.title, description: ask.description, confirmLabel: ask.title, tone: ask.danger ? 'danger' : 'default' })) return;
    // 列表开关操作的安排不一定是当前打开的那个，写入后保持原来的详情（或列表）。
    try { await write({ path: '/control', body: { scheduleId: schedule.scheduleId, revision: schedule.revision, operation, commandId: newCommandId() } }); }
    catch { /* 页面保留错误和原命令供核对。 */ }
  }

  const retry = () => { setError(''); void refresh(); if (!context) void refreshContext(); };
  const current = detail?.schedule.scheduleId === selected ? detail : null;
  return {
    groups, selected, current, historyOffset, context, editor, error, busy, pending, unsavedCommand,
    locked: busy || !!pending,
    select, setHistoryOffset, retry, reconcile, save, control,
    retryPending: () => { if (pending) void write(pending).catch(() => {}); },
    openEditor: (schedule: Schedule | null) => setEditor({ schedule, key: newCommandId() }),
    closeEditor: () => setEditor(null),
  };
}
export type SchedulesModel = ReturnType<typeof useSchedules>;
