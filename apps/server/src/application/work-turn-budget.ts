import type { AssistantExecutionError } from '@multivac/contracts';
import type { WorkTurnLimits } from '../modules/sessions/assistant-turn.js';
import type { LeaseBalance } from './execution-budget-lease.js';

export interface WorkTurnBudgetPorts {
  limits(): WorkTurnLimits;
  remaining(commandId: string, bytes: number): LeaseBalance;
  stopped(commandId: string): boolean;
}

type Turn = { commandId: string } & (
  | { state: 'running'; timer: NodeJS.Timeout }
  | { state: 'stopping'; error: AssistantExecutionError; stopped: Promise<boolean> }
);

/** 只管理一个工作运行时的当前轮次；上限、起点和累计输出始终以持久账本为准。 */
export class WorkTurnBudget {
  private turn: Turn | undefined;

  constructor(private readonly ports: WorkTurnBudgetPorts, private readonly abort: (commandId: string) => Promise<boolean>) {}

  start(commandId: string) {
    const balance = this.ports.remaining(commandId, 0);
    this.close();
    const timer = setTimeout(() => {
      if (this.turn?.state === 'running' && this.turn.commandId === commandId) this.start(commandId);
    }, Math.min(balance.remainingMillis, 2_147_483_647)).unref();
    this.turn = { state: 'running', commandId, timer };
    this.observe(commandId, balance);
  }

  charge(commandId: string, bytes: number) {
    if (this.turn?.commandId !== commandId) return;
    this.observe(commandId, this.ports.remaining(commandId, bytes));
  }

  observe(commandId: string, balance: LeaseBalance) {
    const turn = this.turn;
    if (turn?.commandId !== commandId || turn.state !== 'running') return;
    const time = balance.remainingMillis <= 0;
    if (!time && balance.remainingBytes > 0) return;
    clearTimeout(turn.timer);
    const { maxMillis, maxOutputBytes } = balance.limit;
    const duration = maxMillis < 3_600_000 ? `${maxMillis / 60_000} 分钟` : `${maxMillis / 3_600_000} 小时`;
    const limit = time ? `时长额度已用尽（上限 ${duration}）` : `输出额度已用尽（上限 ${maxOutputBytes / 1024 / 1024} MB）`;
    const error = { code: time ? 'WORK_TURN_TIME_LIMIT' : 'WORK_TURN_OUTPUT_LIMIT', message: `工作会话本轮${limit}。` };
    // 先认领终态，再异步中止，避免在子级记账或 Pi 事件回调中重入停止链路。
    const stopped = Promise.resolve().then(() => this.abort(commandId)).catch(() => false);
    this.turn = { state: 'stopping', commandId, error, stopped };
  }

  stopping(commandId: string) {
    return this.turn?.commandId === commandId && this.turn.state === 'stopping';
  }

  async failure(commandId: string): Promise<AssistantExecutionError | undefined> {
    const turn = this.turn;
    if (turn?.commandId !== commandId || turn.state !== 'stopping') return;
    const stopped = await turn.stopped && this.ports.stopped(commandId);
    const action = stopped ? '本轮已停止，可发送新消息继续。' : '已请求停止本轮，停止尚未核实，请核对后再发送新消息继续。';
    return { code: turn.error.code, message: `${turn.error.message}${action}可在偏好设置中调整下一轮额度。` };
  }

  close(commandId?: string) {
    if (commandId && this.turn?.commandId !== commandId) return;
    if (this.turn?.state === 'running') clearTimeout(this.turn.timer);
    this.turn = undefined;
  }
}
