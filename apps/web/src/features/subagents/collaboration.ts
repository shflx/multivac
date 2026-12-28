import type { AssistantCommandAnchor, AssistantRunTraceView, SubagentListItem, Task, TaskRun } from '@multivac/contracts';
import type { AssistantGroupedTimelineItem } from '../assistant/tool-executions.js';
import type { ToolLink } from '../assistant/tool-execution.js';
import { SUBAGENT_STATES } from './subagent-labels.js';
import { isNested, levelNote, nestSubagents, rootCommandId, rootSessionId, subagentHeading, upperOf } from './subagent-tree.js';

export const modes = { read: '只读', write: '分工写', execute: '执行' } as const;

/** 排队不足 5 秒时绘制不足 1 像素，只在超过阈值时画出。 */
export const QUEUE_VISIBLE_MS = 5000;
const AXIS_MIN_MS = 120_000;
/** 刻度间隔候选（分钟），长轮次逐级放大，使标签保持在 7 个以内。 */
const AXIS_STEPS = [2, 5, 10, 15, 30, 60, 120, 240];

export function phase(item: SubagentListItem) {
  if (!item.stopConfirmed) return 'running';
  return item.status === 'succeeded' ? 'completed' : 'failed';
}

export function statusLabel(item: SubagentListItem) {
  if (!item.stopConfirmed && item.status !== 'running' && item.status !== 'preparing' && item.status !== 'stopping') return '停止待核对';
  return SUBAGENT_STATES[item.status];
}

export function partition(items: readonly SubagentListItem[]) {
  const groups: Record<ReturnType<typeof phase>, SubagentListItem[]> = { running: [], failed: [], completed: [] };
  for (const item of items) groups[phase(item)].push(item);
  return groups;
}

/** 仅合并连续且有相同批次标识的记录。 */
export function batches(items: readonly SubagentListItem[]) {
  const result: SubagentListItem[][] = [];
  for (const item of items) {
    const last = result.at(-1);
    if (item.batchId && last?.[0]?.batchId === item.batchId && last[0].parentCommandId === item.parentCommandId
      && last[0].taskRunId === item.taskRunId) last.push(item);
    else result.push([item]);
  }
  return result;
}

/** 插入消息会把同一命令拆成多段；优先按调用定位，工具尚未同步时才退到命令锚点。 */
export function collaboration(items: readonly SubagentListItem[], timeline: readonly AssistantGroupedTimelineItem[],
  anchors: readonly AssistantCommandAnchor[], scope: 'task' | 'work' = 'work') {
  const byCall = new Map<string, number>();
  const byCommand = new Map<string, number>();
  const byEntry = new Map(anchors.map(anchor => [anchor.runtimeEntryId, anchor.commandId]));
  timeline.forEach((entry, index) => {
    if (entry.kind === 'trace') {
      if (scope === 'task' && entry.unanchored) return;
      if (entry.commandId) byCommand.set(entry.commandId, index);
      for (const tool of entry.tools) byCall.set(tool.toolCallId, index);
    } else if (entry.message.role === 'user') {
      const command = entry.message.commandId ?? byEntry.get(entry.message.runtimeEntryId);
      if (command) byCommand.set(command, index);
    }
  });
  const after = new Map<number, SubagentListItem[]>();
  const calls = new Set<string>();
  for (const item of [...items].reverse()) {
    // 第二层随所属第一层展示；上级记录缺失时按根轮次定位，不冒充主智能体的工具调用。
    if (upperOf(item, items)) continue;
    const index = (isNested(item) ? undefined : byCall.get(item.parentToolCallId)) ?? byCommand.get(rootCommandId(item));
    if (index === undefined) continue;
    calls.add(item.parentToolCallId);
    const group = after.get(index) ?? [];
    group.push(item);
    after.set(index, group);
  }
  return { after, calls };
}

type RoundTrace = Pick<AssistantRunTraceView, 'commandId' | 'status' | 'startedAt' | 'endedAt'>;

/** active：主轮仍在执行；ended：主轮确认结束；unknown：无匹配轨迹或仍待对账，不能宣告结束。 */
export type MainState = { kind: 'task'; label: string; startedAt: string }
  | { kind: 'active'; startedAt: string | null } | { kind: 'ended'; startedAt: string; endedAt: string } | { kind: 'unknown' };
export type Round = { commandId: string; runId?: string; items: SubagentListItem[]; main: MainState };

export function roundKey(sessionId: string, round: Round) {
  return `${sessionId}:${round.runId ?? round.commandId}`;
}

type RunFacts = Pick<TaskRun, 'taskId' | 'sessionId' | 'runId' | 'commandId' | 'stopConfirmed' | 'status' | 'startedAt' | 'createdAt' | 'executionEndedAt' | 'updatedAt'>;
export type TaskFacts = { task: Pick<Task, 'taskId' | 'currentRunId'>; runs?: RunFacts[] };

/** 当前运行有委派时优先展示，否则保留本会话最近有委派的运行。 */
export function selectTaskRound(items: readonly SubagentListItem[], taskId: string, sessionId: string, detail: TaskFacts | null): Round | null {
  if (!detail?.runs || detail.task.taskId !== taskId) return null;
  const own = items.filter(item => item.taskId === taskId && rootSessionId(item) === sessionId);
  const delegated = new Set(own.map(item => item.taskRunId));
  const runs = detail.runs.filter(run => run.taskId === taskId && run.sessionId === sessionId && delegated.has(run.runId));
  const current = runs.find(run => run.runId === detail.task.currentRunId && !run.stopConfirmed);
  const run = current ?? runs.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0];
  if (!run) return null;

  const round = { commandId: run.commandId, runId: run.runId, items: nestSubagents(own.filter(item => item.taskRunId === run.runId)
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))) };
  const startedAt = run.startedAt ?? run.createdAt;
  if (!current) {
    return { ...round, main: run.stopConfirmed
      ? { kind: 'ended', startedAt, endedAt: run.executionEndedAt ?? run.updatedAt }
      : { kind: 'unknown' } };
  }
  const label = run.status === 'running' ? '执行中' : run.status === 'preparing' ? '准备中'
    : run.status === 'stopping' ? '停止中' : '停止待核对';
  return { ...round, main: { kind: 'task', label, startedAt } };
}

/**
 * 选出协作条展示的轮次，第二层归入根轮次：有委派的活动命令优先，否则取最新委派所属命令。
 * items 须为服务端 created_at 降序；始终只看最新一轮，关闭后不会回退到更早的轮次。
 */
export function selectRound(items: readonly SubagentListItem[], activeCommandId: string | null,
  traces: readonly RoundTrace[]): Round | null {
  const commandId = activeCommandId && items.some(item => rootCommandId(item) === activeCommandId)
    ? activeCommandId : items[0] && rootCommandId(items[0]);
  if (!commandId) return null;
  const own = nestSubagents(items.filter(item => rootCommandId(item) === commandId)
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt)));
  const trace = traces.find(entry => entry.commandId === commandId);
  // 新命令的主状态不能套到旧轮上：旧轮只依据自身轨迹判断是否结束。
  const main: MainState = commandId === activeCommandId ? { kind: 'active', startedAt: trace?.startedAt ?? null }
    : trace && trace.status !== 'running' && trace.endedAt ? { kind: 'ended', startedAt: trace.startedAt, endedAt: trace.endedAt }
    : { kind: 'unknown' };
  return { commandId, items: own, main };
}

export function summarizeRound(items: readonly SubagentListItem[]) {
  const { running, completed, failed } = partition(items);
  const files = new Set(items.flatMap(item => item.changedFiles));
  const commits = [...new Set(items.flatMap(item => item.commitHashes))];
  return { total: items.length, nested: items.filter(isNested).length, running, completed, failed, changedFiles: files.size, commits };
}

/** 服务端按 createdAt 扣减时限；剩余不足 20% 或 1 分钟才提示，平时不显示。 */
export function lowBudget(item: SubagentListItem, nowMs: number) {
  if (item.status !== 'running' || item.stopConfirmed) return null;
  const deadlineMs = Date.parse(item.createdAt) + item.maxMillis;
  const leftMs = deadlineMs - nowMs;
  if (!Number.isFinite(leftMs)) return null;
  return leftMs < item.maxMillis * 0.2 || leftMs < 60_000 ? { deadlineMs, leftMs: Math.max(0, leftMs) } : null;
}

const finite = (value: number) => Number.isFinite(value) ? value : null;
/** 委派结束时刻；缺少 endedAt 时按服务端记录的耗时推算，运行中取当前时刻。 */
function itemEndMs(item: SubagentListItem, nowMs: number) {
  if (!item.stopConfirmed) return nowMs;
  return finite(Date.parse(item.endedAt ?? '')) ?? Date.parse(item.createdAt) + item.elapsedMs;
}

/** 本轮时间窗：起点取主轮开始与最早委派的较早者；仍有委派运行时终点为当前时刻。 */
export function roundWindow(round: Round, nowMs: number) {
  const created = round.items.map(item => Date.parse(item.createdAt)).filter(Number.isFinite);
  const mainStart = round.main.kind === 'unknown' ? null : finite(Date.parse(round.main.startedAt ?? ''));
  const startMs = Math.min(...created, mainStart ?? Infinity);
  const ends = round.items.map(item => itemEndMs(item, nowMs)).filter(Number.isFinite);
  if (round.main.kind === 'ended') ends.push(Date.parse(round.main.endedAt));
  const endMs = Math.max(...ends.filter(Number.isFinite), startMs);
  return Number.isFinite(startMs) ? { startMs, endMs } : { startMs: nowMs, endMs: nowMs };
}

export function roundElapsedMs(round: Round, nowMs: number) {
  const { startMs, endMs } = roundWindow(round, nowMs);
  return Math.max(0, endMs - startMs);
}

export type AxisTick = { pct: number; label: string; align: 'start' | 'center' | 'end' };

/** 跨度至少 2 分钟并向上取整到刻度间隔；运行中补“现在”，省略与之相撞的刻度。 */
export function buildAxis(elapsedMs: number, live: boolean) {
  const elapsed = Math.max(0, Number.isFinite(elapsedMs) ? elapsedMs : 0);
  let stepMs = AXIS_STEPS[0]! * 60_000;
  let spanMs = AXIS_MIN_MS;
  for (const minutes of AXIS_STEPS) {
    stepMs = minutes * 60_000;
    spanMs = Math.max(stepMs, Math.ceil(Math.max(elapsed, AXIS_MIN_MS) / stepMs) * stepMs);
    if (spanMs / stepMs <= 6) break;
  }
  const nowPct = clampPct(elapsed / spanMs * 100);
  const ticks: AxisTick[] = [];
  for (let ms = 0; ms <= spanMs; ms += stepMs) {
    const pct = ms / spanMs * 100;
    if (live && Math.abs(pct - nowPct) < 20) continue;
    ticks.push({ pct, label: ms ? `${ms / 60_000} 分` : '0', align: ms === 0 ? 'start' : ms === spanMs ? 'end' : 'center' });
  }
  if (live) ticks.push({ pct: nowPct, label: '现在', align: nowPct < 10 ? 'start' : nowPct > 90 ? 'end' : 'center' });
  return { spanMs, ticks, nowPct: live ? nowPct : null };
}

function clampPct(value: number) {
  return Number.isFinite(value) ? Math.min(100, Math.max(0, value)) : 0;
}

export type Segment = { left: number; width: number };

/** 泳道几何值（百分比，均为 [0,100] 内的有限数）；startedAt 缺失时只画排队段，不伪造执行段。 */
export function laneGeometry(item: SubagentListItem, originMs: number, spanMs: number, nowMs: number) {
  const pct = (ms: number) => clampPct((ms - originMs) / spanMs * 100);
  const segment = (from: number, to: number): Segment => {
    const left = pct(from);
    return { left, width: Math.max(0, pct(to) - left) };
  };
  const createdMs = Date.parse(item.createdAt);
  const startedMs = finite(Date.parse(item.startedAt ?? ''));
  const endMs = itemEndMs(item, nowMs);
  const queuedMs = (startedMs ?? endMs) - createdMs;
  const queue = queuedMs > QUEUE_VISIBLE_MS ? { ...segment(createdMs, startedMs ?? endMs), ms: queuedMs } : null;
  const run = startedMs === null ? null : segment(startedMs, Math.max(startedMs, endMs));
  const budget = lowBudget(item, nowMs);
  const limit = budget ? { left: pct(budget.deadlineMs), leftMs: budget.leftMs } : null;
  return { queue, run, limit };
}

/** 分:秒，用于泳道耗时与时限。 */
export function clock(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

export function tokens(count: number) {
  return count < 1000 ? String(count) : `${(count / 1000).toFixed(1)}k`;
}

/** 将子智能体委派映射为运行轨迹内的可点击步骤条数据（对齐 RunTrace 统一纵线呈现）。 */
export function subagentToolLink(item: SubagentListItem, nowMs: number, open: () => void, level = ''): ToolLink {
  const state = phase(item);
  const subject = subagentHeading(item);
  const heading = item.targetProject ? `${item.targetProject.name} · ${subject}` : subject;
  // 服务端按 createdAt 计时，只在事件时更新 elapsedMs；停止待核对时不能推算仍在执行。
  const live = item.status === 'running' && !item.stopConfirmed ? nowMs - Date.parse(item.createdAt) : 0;
  const elapsed = clock(Math.max(live, item.elapsedMs));
  const labelState = statusLabel(item);
  const failureReason = item.summary.trim();
  const modeLabel = item.mode !== 'read' ? modes[item.mode] : '';
  const status = state === 'failed' ? (failureReason || labelState) : modeLabel;
  const statusTitle = state === 'failed'
    ? `${labelState}${failureReason ? `：${failureReason}` : ''} · ${item.agent.name} · ${elapsed}`
    : `${item.agent.name}${modeLabel ? ` · ${modeLabel}` : ''} · ${labelState} · ${elapsed}`;
  return {
    label: `查看子智能体过程：${heading}，${item.agent.name}，${level ? `${level}，` : ''}${labelState}`,
    action: isNested(item) ? '第二层委派' : '委派',
    actor: item.agent.name,
    text: heading,
    title: item.goal,
    status,
    meta: elapsed,
    statusTitle,
    state: state === 'completed' ? 'succeeded' : state,
    open,
  };
}

/**
 * 某个会话直接发起的委派，按工具调用 ID 索引；第二层附在所属第一层之下。
 * items 按 createdAt 降序；上级记录缺失的第二层归入根会话，仍可打开。
 */
export function subagentToolLinks(items: readonly SubagentListItem[], sessionId: string, nowMs: number, open: (id: string) => void) {
  const link = (item: SubagentListItem) => subagentToolLink(item, nowMs, () => open(item.id), levelNote(item, items));
  const links = new Map<string, ToolLink>();
  for (const item of items) {
    const orphan = isNested(item) && rootSessionId(item) === sessionId && !upperOf(item, items);
    if (item.parentSessionId !== sessionId && !orphan) continue;
    const nested = items.filter(child => isNested(child) && child.parentSessionId === item.sessionId).reverse();
    links.set(item.parentToolCallId, { ...link(item),
      ...(nested.length ? { nested: nested.map(child => ({ toolCallId: child.parentToolCallId, link: link(child) })) } : {}) });
  }
  return links;
}
