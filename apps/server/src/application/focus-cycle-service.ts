import { UNKNOWN_CHANGE_ORIGIN, type FocusControl, type FocusWriteResult, type InboxPull, type WorkbenchChangeOrigin } from '@multivac/contracts';
import { conflict, initial, transition, type FocusPlan, type FocusRepository } from '../modules/focus-cycle.js';
import type { WorkbenchEventPublisher } from './workbench-events.js';

type Command = FocusControl | (InboxPull & { action: 'pull' });

export class FocusCycleService {
  private timer?: ReturnType<typeof setTimeout>;
  private checkedAt: number | null = null;

  constructor(private readonly repository: FocusRepository, private readonly capture: () => ReadonlySet<string>,
    private readonly events: WorkbenchEventPublisher, private readonly now = Date.now) {}

  start(): void {
    if (this.checkedAt !== null) return;
    this.check(this.now());
    this.schedule();
  }

  stop(): void {
    clearTimeout(this.timer);
    this.checkedAt = null;
  }

  private schedule(): void {
    this.timer = setTimeout(() => {
      try { this.tick(); }
      catch { console.warn('专注循环推进失败，将在下次心跳重试。'); }
      if (this.checkedAt !== null) this.schedule();
    }, 1000);
    this.timer.unref();
  }

  tick(): void {
    if (this.checkedAt !== null) this.check(this.now());
  }

  private check(now: number): void {
    const starting = this.checkedAt === null;
    const recover = this.checkedAt === null || now - this.checkedAt > 5000;
    const plan = this.repository.update(current => {
      if (current) return transition(current.cycle, { action: 'due', recover }, now);
      if (!starting) throw new Error('运行中专注循环记录丢失。');
      return initial(now);
    }, this.capture);
    this.checkedAt = now;
    if (plan) this.publish(plan, UNKNOWN_CHANGE_ORIGIN);
  }

  private publish(plan: FocusPlan, origin: WorkbenchChangeOrigin): void {
    this.events.publish({ type: 'focus-cycle.changed', revision: plan.cycle.revision, pulled: plan.capture, origin });
  }

  current() { return this.repository.current(); }

  execute(input: Command, origin = UNKNOWN_CHANGE_ORIGIN): FocusWriteResult {
    if (this.checkedAt === null) conflict();
    const now = this.now();
    // 到期转移独立提交，即使后面的旧版本命令被拒绝也不回退。
    this.check(now);
    const plan = this.repository.update(current => {
      if (!current) conflict();
      return transition(current.cycle, input, now);
    }, previous => {
      const ids = this.capture();
      if (input.action === 'pull' && ![...ids].some(id => !previous.has(id))) conflict();
      return ids;
    });
    if (!plan) conflict();
    this.publish(plan, origin);
    return { revision: plan.cycle.revision };
  }
}
