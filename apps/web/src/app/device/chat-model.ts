import type { AssistantQuote, DeviceSession, SessionModelOptions } from '@multivac/contracts';
import type { ReadingDraftQuote } from '../../features/assistant/submission-recovery.js';
import type { RunTrace } from '../../features/assistant/tool-executions.js';

/** 输入框行高；与 chat.css 中文字输入的 line-height 一致。 */
export const COMPOSER_LINE_PX = 24;
export const COMPOSER_MAX_LINES = 5;

/** 按整行取高，最多五行，避免露出半行文字。 */
export function composerHeight(contentHeight: number): number {
  const lines = Math.ceil(contentHeight / COMPOSER_LINE_PX - 0.05);
  return Math.min(COMPOSER_MAX_LINES, Math.max(1, lines)) * COMPOSER_LINE_PX;
}

/** 滚动停下后对齐到最近的整行。 */
export function alignedScrollTop(scrollTop: number): number {
  return Math.round(scrollTop / COMPOSER_LINE_PX) * COMPOSER_LINE_PX;
}

/** 当前模型的显示名；选项与实际生效的模型不一致时显示模型 ID。 */
export function modelName(data: SessionModelOptions | null): string {
  if (!data) return '未读取模型';
  const { selection } = data;
  const option = data.options.find(item => item.profileId === selection.profileId
    && item.provider === selection.provider && item.modelId === selection.modelId);
  return option?.displayName || selection.modelId || '未读取模型';
}

/** 草稿、排队与失败消息共有的上下文字段。 */
interface DraftContext {
  quote: AssistantQuote | null;
  readingQuote: ReadingDraftQuote | null;
  dailyItems?: readonly unknown[] | null | undefined;
}

function ownMessageQuote(quote: AssistantQuote, sessionId: string): boolean {
  return (quote.sourceKind === undefined || quote.sourceKind === 'message')
    && (quote.sourceSessionId === undefined || quote.sourceSessionId === sessionId);
}

/** 手机只能发送本会话的消息引用；桌面留下的其他上下文保留原样，回电脑处理。 */
export function desktopOnlyContext(context: DraftContext, sessionId: string): boolean {
  return Boolean(context.dailyItems?.length || context.readingQuote
    || context.quote && !ownMessageQuote(context.quote, sessionId));
}

export interface ConversationStatus {
  text: string;
  tone: 'idle' | 'running' | 'attention' | 'failed';
}

function elapsed(startedAt: string, now: number): string {
  const seconds = Math.floor((now - Date.parse(startedAt)) / 1000);
  if (!Number.isFinite(seconds) || seconds < 0) return '';

  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor(seconds / 60) % 60;
  const tail = String(seconds % 60).padStart(2, '0');
  return hours ? `${hours}:${String(minutes).padStart(2, '0')}:${tail}` : `${minutes}:${tail}`;
}

/** 会话页头的一句状态：等你处理优先，其次是运行，最后才是上一轮的结果。 */
export function conversationStatus({ awaiting, cancelling, running, trace, now }: {
  awaiting: boolean;
  cancelling: boolean;
  running: boolean;
  trace: Pick<RunTrace, 'status' | 'startedAt' | 'error'> | undefined;
  now: number;
}): ConversationStatus {
  if (awaiting) return { text: '等待授权', tone: 'attention' };
  if (cancelling) return { text: '正在停止', tone: 'running' };
  if (running) {
    const time = trace?.status === 'running' ? elapsed(trace.startedAt, now) : '';
    return { text: time ? `运行中 · ${time}` : '运行中', tone: 'running' };
  }
  if (trace?.status === 'cancelled') return { text: '已停止', tone: 'idle' };
  if (trace?.status === 'failed') return { text: trace.error?.message ?? '上次运行失败', tone: 'failed' };
  return { text: '空闲', tone: 'idle' };
}

export type SessionGroupId = 'attention' | 'running' | 'today' | 'earlier';
export interface SessionGroup { id: SessionGroupId; title: string; sessions: DeviceSession[] }

const GROUP_TITLES: Record<SessionGroupId, string> = {
  attention: '需要你处理', running: '运行中', today: '今天', earlier: '更早',
};

export const lastActivity = (session: DeviceSession) => session.lastActivityAt ?? session.createdAt;

function sameDay(left: Date, right: Date): boolean {
  return left.toDateString() === right.toDateString();
}

/** 筛选并分组；空分组不返回，组内按最近活动倒序。 */
export function groupSessions(sessions: readonly DeviceSession[], { query, project, waiting, now }: {
  query: string;
  project: string | null;
  waiting: ReadonlySet<string>;
  now: Date;
}): SessionGroup[] {
  const keyword = query.trim().toLocaleLowerCase();
  const groups: Record<SessionGroupId, DeviceSession[]> = { attention: [], running: [], today: [], earlier: [] };

  const matched = sessions
    .filter(session => (project === null || session.projectTitle === project)
      && session.title.toLocaleLowerCase().includes(keyword))
    .sort((left, right) => Date.parse(lastActivity(right)) - Date.parse(lastActivity(left)));

  for (const session of matched) {
    const group = waiting.has(session.sessionId) ? 'attention'
      : session.navigationRun?.processing ? 'running'
        : sameDay(new Date(lastActivity(session)), now) ? 'today' : 'earlier';
    groups[group].push(session);
  }

  return (Object.keys(GROUP_TITLES) as SessionGroupId[])
    .filter(id => groups[id].length)
    .map(id => ({ id, title: GROUP_TITLES[id], sessions: groups[id] }));
}

export function projectTitles(sessions: readonly DeviceSession[]): string[] {
  return [...new Set(sessions.flatMap(session => session.projectTitle ?? []))]
    .sort((left, right) => left.localeCompare(right, 'zh-CN'));
}

/** 列表时间：当天只写时刻，其余写日期，跨年补上年份。 */
export function activityTime(iso: string, now: Date): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  if (sameDay(date, now)) return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;

  const day = `${date.getMonth() + 1}月${date.getDate()}日`;
  return date.getFullYear() === now.getFullYear() ? day : `${date.getFullYear()}年${day}`;
}
