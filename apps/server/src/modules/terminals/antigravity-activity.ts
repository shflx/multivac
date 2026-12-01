import type { ReportAgentActivity } from './claude-activity.js';

export interface AntigravityActivity {
  readonly settings: string;
  input(data: string): void;
  close(): void;
}
export type AntigravityActivityFactory = (report: ReportAgentActivity) => AntigravityActivity | undefined;
