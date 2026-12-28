import type { DailyRef, HumanRequest, TaskStatus, TerminalStatus } from '@multivac/contracts';

type Selection = string | string[];
interface Activity { title: string; activityAt: string }

/** 日常查询只需要可展示的状态与时间，不持有存储连接或读取执行器正文。 */
export interface DailyWorkSource {
  now(): Date;
  links(ids: string[]): Array<{ itemId: string; id: string; ref: DailyRef; at: string }>;
  targets(): Array<{ id: string; title: string; revision: number; createdAt: string }>;
  sessions(ids?: Selection): Array<Activity & {
    sessionId: string; archived: boolean; progress: string | null; attempted: boolean; endedAt: string | null;
    navigationRun: { processing: boolean; cursor: number } | null;
  }>;
  tasks(ids?: Selection): Array<Activity & {
    taskId: string; status: TaskStatus; attentionAt: string | null; progress: string | null;
    eventAt: string | null; running: boolean | null;
    requests: Array<Pick<HumanRequest, 'taskId' | 'kind' | 'createdAt'> & { status: 'pending' }>;
  }>;
  terminals(ids?: Selection): Array<Activity & { terminalId: string; instance: string; status: TerminalStatus; unread: boolean }>;
}
