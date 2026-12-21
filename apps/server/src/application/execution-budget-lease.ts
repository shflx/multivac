export type ExecutionLeasePhase = 'starting' | 'check' | 'progress' | 'settled';
export interface ExecutionMeter { outputBytes: number; toolCalls: number; markers: Record<string, boolean> }

/** 只共用额度记账，不共用宿主停止或恢复策略；必须在各宿主自己的短事务中调用。 */
export function meterExecution(meter: ExecutionMeter, phase: ExecutionLeasePhase, marker: string, bytes: number): void {
  if (!Number.isSafeInteger(bytes) || bytes < 0) throw new Error('执行输出字节数无效。');
  if (phase === 'starting' && !Object.hasOwn(meter.markers, marker)) {
    meter.markers[marker] = true;
    meter.toolCalls++;
  }
  meter.outputBytes += bytes;
}

export interface LeaseBalance {
  limit: { maxMillis: number; maxOutputBytes: number };
  used: { millis: number; bytes: number };
  remainingMillis: number;
  remainingBytes: number;
}

export class ExecutionLeaseError extends Error {
  constructor(readonly reason: 'time' | 'output' | 'parent-ended' | 'stopping' | 'lease' | 'oversize' | 'accounting', message: string) {
    super(message);
  }
}

export function leaseExhaustion(balance: LeaseBalance, scope: string): ExecutionLeaseError | null {
  const { limit, used, remainingMillis, remainingBytes } = balance;
  if (remainingMillis <= 0) return new ExecutionLeaseError('time', `${scope}时间已用完（已用 ${used.millis} 毫秒，上限 ${limit.maxMillis} 毫秒，剩余 0 毫秒）。`);
  if (remainingBytes <= 0) return new ExecutionLeaseError('output', `${scope}输出额度已用完（已用 ${used.bytes} 字节，上限 ${limit.maxOutputBytes} 字节，剩余 0 字节）。`);
  return null;
}

export function assertLeaseRequest(budget: LeaseBalance, scope: string, bytes: number): void {
  const exhausted = leaseExhaustion(budget, scope);
  if (exhausted) throw exhausted;
  if (bytes > budget.remainingBytes) throw new ExecutionLeaseError('oversize', `单次请求超过剩余额度（请求 ${bytes} 字节，已用 ${budget.used.bytes} 字节，上限 ${budget.limit.maxOutputBytes} 字节，剩余 ${budget.remainingBytes} 字节）。`);
}
