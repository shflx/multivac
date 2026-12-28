import { UNKNOWN_CHANGE_ORIGIN, type FocusControl, type FocusWriteResult, type InboxPull, type WorkbenchChangeOrigin } from '@multivac/contracts';
import { conflict, initial, transition, type FocusPlan, type FocusRepository } from '../modules/focus-cycle.js';
import { aggregateFocusTime, focusDays } from '../modules/focus-time.js';
import type { WorkbenchEventPublisher } from './workbench-events.js';

type Command = FocusControl | (InboxPull & { action: 'pull' });

/** 循环只在用户操作时改变；到点由结束时间推出，服务端不计时也不自动切换。 */
export class FocusCycleService {
  constructor(private readonly repository: FocusRepository, private readonly capture: () => ReadonlySet<string>,
    private readonly events: WorkbenchEventPublisher, private readonly now = Date.now) {}

  /** 首次使用时从处理开始；已有记录原样保留。 */
  initialize(): void {
    const plan = this.repository.update(current => {
      const at = this.now();
      return { kind: 'initialize', at, initial: current ? null : initial(at) };
    }, this.capture);
    if (plan) this.publish(plan, UNKNOWN_CHANGE_ORIGIN);
  }

  private publish(plan: FocusPlan, origin: WorkbenchChangeOrigin): void {
    this.events.publish({ type: 'focus-cycle.changed', revision: plan.cycle.revision, pulled: plan.capture, origin });
  }

  current() { return this.repository.current(); }

  statistics(timeZone: string) {
    const serverNow = this.now();
    const days = focusDays(serverNow, timeZone);
    return aggregateFocusTime(this.repository.timeSource(days[0]!.from, serverNow), days, serverNow, timeZone);
  }

  execute(input: Command, origin = UNKNOWN_CHANGE_ORIGIN): FocusWriteResult {
    const plan = this.repository.update(current => {
      if (!current) conflict();
      return { kind: 'change', plan: transition(current.cycle, input, this.now()) };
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
