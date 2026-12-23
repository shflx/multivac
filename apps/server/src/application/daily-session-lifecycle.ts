import type { WorkbenchEventPublisher } from './workbench-events.js';
import type { DailyRepository } from '../modules/daily/repository.js';
import { diagnosticError } from './execution-diagnostics.js';
import { WorkspaceSessionServiceError, type WorkspaceSessionService } from './workspace-session-service.js';

/** 用事项事务保存待办，归档与恢复沿用会话服务的目录及工作区更新。 */
export class DailySessionLifecycle {
  private readonly opening = new Map<string, number>();

  private scheduled = false;

  constructor(
    private readonly daily: DailyRepository,
    private readonly sessions: Pick<WorkspaceSessionService, 'get' | 'archive' | 'restore'>,
    private readonly canArchive: (sessionId: string) => boolean,
    private readonly events: WorkbenchEventPublisher,
  ) {}

  async whileOpening<T>(sessionId: string, open: () => Promise<T>): Promise<T> {
    this.opening.set(sessionId, (this.opening.get(sessionId) ?? 0) + 1);
    try {
      return await open();
    } finally {
      const remaining = this.opening.get(sessionId)! - 1;
      if (remaining) this.opening.set(sessionId, remaining);
      else this.opening.delete(sessionId);
    }
  }

  // 消息派发只登记一次异步核对；断电或本次扫描失败由启动和定时核对补齐。
  scheduleActivation(): void {
    if (this.scheduled) return;
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      this.activateSafely();
    });
  }

  private activateSafely(): void {
    try {
      if (this.daily.activateMessagedItems()) this.events.publish({ type: 'daily.changed' });
    } catch (error) { console.warn('日常会话消息待核对。', diagnosticError(error)); }
  }

  reconcileSafely(itemId?: string): void {
    if (!itemId) this.activateSafely();
    try { this.reconcile(itemId); }
    catch (error) { console.warn('日常会话归档或恢复待核对。', diagnosticError(error)); }
  }

  private reconcile(itemId?: string): void {
    for (const action of this.daily.pendingSessionActions(itemId)) {
      const { sessionId } = action;
      if (this.opening.has(sessionId)) continue;
      try {
        const session = this.sessions.get(sessionId);
        if (action.action === 'archive' && session.archivedAt === null) {
          if (!this.canArchive(sessionId)) continue;
          // 事项回执只有事项数据，所有窗口都依靠服务端事件更新会话和工作区现场。
          this.sessions.archive(sessionId, undefined, persist => this.daily.commitSessionArchive(action.itemId, sessionId, persist));
        } else {
          // 用户手动归档的会话没有这次事项完成操作留下的归档标记。
          if (action.action === 'restore' && session.archivedAt !== null && session.archivedAt === action.archivedAt) {
            this.sessions.restore(sessionId);
          }
          this.daily.clearSessionAction(action.itemId, sessionId);
        }
      } catch (error) {
        if (error instanceof WorkspaceSessionServiceError) {
          if (error.code === 'INVALID_REQUEST') this.daily.clearSessionAction(action.itemId, sessionId);
          else if (error.code === 'NOT_FOUND' || error.code === 'COMMAND_STATE_MISMATCH' || error.code === 'ASSISTANT_SESSION_UNAVAILABLE') continue;
          else throw error;
        } else throw error;
      }
    }
  }
}
