import { GLOBAL_ASSISTANT_SESSION_ID, type WorkspaceSession } from '@multivac/contracts';
import { useAssistantSession, type AssistantSessionEntry } from '../assistant/assistant-session.js';
import { sessionStatus } from '../assistant/session-status.js';

/**
 * 重置当前会话是否可用：available 时可以打开确认卡；unavailable 带一句原因，入口置灰并写明。
 * 这里只做界面上的预判，最终以服务端核对为准（例如定时或子智能体占用的会话由服务端拒绝并说明）。
 */
export type SessionResetAvailability =
  | { kind: 'available' }
  | { kind: 'unavailable'; reason: string };

/** 只有普通项目与日常工作会话可以重置的工作目录。 */
const RESETTABLE_DIRECTORIES = new Set(['session-temp', 'project-managed', 'project-mounted']);

/** 会话本身的类型限制：全局、任务、日常事项绑定、子会话与宿主讨论不提供重置。 */
export function sessionResetBlocker(session: WorkspaceSession): string | null {
  if (session.kind !== 'work') return '全局 Multivac 不能重置。';
  if (session.archivedAt) return '已归档的会话不能重置。';
  if (session.taskId) return '任务会话不能重置。';
  if (session.dailyBound) return '绑定了日常事项的会话不能重置。';
  if (session.parentSessionId) return '栈式子会话不能重置，可以返回父会话。';
  if (session.host) return '阅读或笔记讨论不能重置。';
  if (!RESETTABLE_DIRECTORIES.has(session.workingDirectory.kind)) return '这个会话的工作目录不支持重置。';
  return null;
}

/** 运行状态与历史：运行中提示先停止（不自动中断），没有历史也没有上下文的空白会话无需重置。 */
export function sessionResetState(entry: AssistantSessionEntry | undefined): SessionResetAvailability {
  const session = entry?.session;
  if (!session || session.status !== 'ready') return { kind: 'unavailable', reason: '正在读取会话…' };
  if (sessionStatus(session)?.kind === 'processing' || session.runActive || session.runBusy || session.submitting || session.cancelling) {
    return { kind: 'unavailable', reason: '会话正在运行，请先停止后再重置。' };
  }
  if (entry.context.pending) return { kind: 'unavailable', reason: '上下文压缩尚未结束，请稍后再重置。' };
  const compacted = entry.context.operation?.commitState === 'committed' || entry.context.data?.operation?.commitState === 'committed';
  if (!session.messages.length && !session.hasMore && !compacted) return { kind: 'unavailable', reason: '会话还没有历史或上下文，无需重置。' };
  return { kind: 'available' };
}

/** 订阅会话的运行与历史状态，给出重置入口的可用性；session 为 null 时给出 fallback 原因。 */
export function useSessionResetAvailability(session: WorkspaceSession | null, fallback = '先在工作区中选中一个工作会话。'): SessionResetAvailability {
  // 没有目标会话时订阅常驻的全局会话占位，保持 Hook 调用顺序不变。
  const entry = useAssistantSession(session?.sessionId ?? GLOBAL_ASSISTANT_SESSION_ID, false);
  if (!session) return { kind: 'unavailable', reason: fallback };
  const blocker = sessionResetBlocker(session);
  return blocker ? { kind: 'unavailable', reason: blocker } : sessionResetState(entry);
}
