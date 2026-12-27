import type { ProjectDeletionBlocker, ProjectDeletionPreview } from '@multivac/contracts';
import { ProjectLifecycleRejection } from '../../data/project-lifecycle-api.js';

/** 删除或恢复一次提交的结果；unknown 表示服务端可能已经执行，只能用原请求核对。 */
export type LifecycleOutcome<T> =
  | { status: 'done'; value: T }
  | { status: 'rejected'; message: string; preview?: ProjectDeletionPreview }
  | { status: 'unknown' };

export async function settleLifecycle<T>(request: Promise<T>): Promise<LifecycleOutcome<T>> {
  try {
    return { status: 'done', value: await request };
  } catch (cause) {
    if (!(cause instanceof ProjectLifecycleRejection)) return { status: 'unknown' };
    return { status: 'rejected', message: cause.message, ...(cause.preview ? { preview: cause.preview } : {}) };
  }
}

/** 删除带来的影响，数量为 0 的不列；文件一条始终说明。 */
export function deletionImpact(preview: ProjectDeletionPreview): string[] {
  const { archiveSessions, cancelTasks, revokeGrants, pauseSchedules } = preview;
  return [
    archiveSessions > 0 && `归档 ${archiveSessions} 个会话。历史仍可查看，项目恢复前不能继续对话。`,
    cancelTasks > 0 && `取消 ${cancelTasks} 个未完成任务。取消不能撤回，恢复项目也不会还原。`,
    revokeGrants > 0 && `撤销 ${revokeGrants} 条本项目内记住的文件授权。恢复后需要重新授权。`,
    pauseSchedules > 0 && `暂停 ${pauseSchedules} 个关联的定时安排。恢复后需要手动启用。`,
    '不删除磁盘上的任何文件，挂载目录、托管目录和资料目录都保留在原处。',
    '之后可以在“已删除项目”中恢复。',
  ].filter((line) => line !== false);
}

const BLOCKER_LABELS: Record<ProjectDeletionBlocker['kind'], string> = {
  session: '会话', task: '任务', process: '后台进程', terminal: '终端', subagent: '子智能体', occurrence: '定时安排',
};

export interface BlockerGroup {
  kind: ProjectDeletionBlocker['kind'];
  label: string;
  items: ProjectDeletionBlocker[];
}

/** 按类型归组列出全部阻塞对象，类型顺序固定。 */
export function groupBlockers(blockers: readonly ProjectDeletionBlocker[]): BlockerGroup[] {
  return (Object.keys(BLOCKER_LABELS) as ProjectDeletionBlocker['kind'][]).flatMap((kind) => {
    const items = blockers.filter((blocker) => blocker.kind === kind);
    return items.length > 0 ? [{ kind, label: BLOCKER_LABELS[kind], items }] : [];
  });
}
