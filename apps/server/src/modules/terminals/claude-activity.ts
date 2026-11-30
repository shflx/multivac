import type { TerminalAgentActivity } from '@multivac/contracts';

export type ReportAgentActivity = (sessionId: string | null, activity: TerminalAgentActivity) => void;
export interface ClaudeActivity {
  readonly settings: string;
  input(data: string): void;
  close(): void;
}
export type ClaudeActivityFactory = (sessionId: string, report: ReportAgentActivity) => ClaudeActivity | undefined;

export interface ClaudeHookEvent {
  hook_event_name?: string;
  session_id?: string;
  notification_type?: string;
}

export class ClaudeLifecycle {
  private bound = false;
  private active = false;
  private waiting = false;

  constructor(private readonly sessionId: string, private readonly report: ReportAgentActivity) {}

  event(event: ClaudeHookEvent): void {
    const { session_id: id, hook_event_name: name } = event;
    if (id !== this.sessionId || name === 'SessionEnd') {
      this.bound = false;
      this.invalidate();
      return;
    }
    if (name === 'SessionStart') {
      this.bound = true;
      this.active = false;
      this.waiting = false;
      this.report(id, 'idle');
    } else if (this.bound && name === 'UserPromptSubmit') {
      this.active = true;
      this.waiting = false;
      this.report(id, 'processing');
    } else if (this.bound && this.active) {
      if (name === 'Notification' && event.notification_type === 'permission_prompt') {
        this.waiting = true;
        this.report(id, 'waiting');
      } else if (name === 'PostToolUse' || name === 'PostToolUseFailure' || name === 'PermissionDenied') {
        this.waiting = false;
        this.report(id, 'processing');
      } else if (name === 'Stop' || name === 'StopFailure') {
        this.active = false;
        this.waiting = false;
        this.report(id, 'idle');
      }
    }
  }

  input(data: string): void {
    // Ctrl+C 和独立 Esc 可能没有结束 hook。丢弃这轮的迟到事件，等下一次提交。
    if (data.includes('\x03') || data === '\x1b') this.invalidate();
    // 确认键可能解除权限提示，但没有通用的批准完成 hook。
    else if (this.waiting && /[\r\n 1-9]/u.test(data)) this.report(this.sessionId, 'unknown');
  }

  invalidate(): void {
    this.active = false;
    this.waiting = false;
    this.report(null, 'unknown');
  }
}
