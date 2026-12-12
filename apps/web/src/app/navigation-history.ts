import type { ManagementPageId } from './management-nav.js';

export type Location = { kind: 'home' } | { kind: 'workspace'; id: string } | { kind: 'management'; id: ManagementPageId };
export type Direction = -1 | 1;
export type Destination = Location | Direction | (() => Promise<Location>);
export type Arrival = 'arrived' | 'missing' | 'cancelled';
export interface NavigationRequest {
  id: number;
  current(): boolean;
  /** 只在最后的不可中断区间（确认卡、提交视图并等待到达）独占导航。 */
  lock(): boolean;
}

function same(a: Location, b: Location) {
  return a.kind === b.kind && (a.kind === 'home' || b.kind !== 'home' && a.id === b.id);
}

/** 每个 App 实例独有。回放不写入新访问，异步读取允许被后来的主动访问取代。 */
export class NavigationHistory {
  private entries: Location[];
  private cursor = 0;
  private sequence = 0;
  private pending: 'reading' | 'locked' | null = null;

  constructor(initial: Location) { this.entries = [initial]; }
  get current() { return this.entries[this.cursor]!; }
  target(step: Direction) { return this.entries[this.cursor + step]; }

  async navigate(destination: Destination, open: (target: Location, request: NavigationRequest) => Promise<Arrival>): Promise<boolean> {
    const step = typeof destination === 'number' ? destination : 0;
    if (this.pending === 'locked' || (step && this.pending)) return false;
    const id = ++this.sequence;
    const request: NavigationRequest = {
      id,
      current: () => id === this.sequence && !!this.pending,
      lock: () => {
        if (!request.current()) return false;
        this.pending = 'locked';
        return true;
      },
    };
    this.pending = 'reading';
    try {
      if (typeof destination === 'function') destination = await destination();
      while (request.current()) {
        const target = typeof destination === 'number' ? this.target(destination) : destination;
        if (!target) return false;
        const result = await open(target, request);
        if (!request.current() || result === 'cancelled') return false;
        if (result === 'missing') {
          if (!step) return false;
          // 删除 A → 已失效 → A 的中间项后，相邻相同位置也只算一次。
          let next;
          do {
            this.entries.splice(this.cursor + step, 1);
            if (step < 0) this.cursor--;
            next = this.target(step);
          } while (next && same(this.current, next));
          continue;
        }
        if (step) this.cursor += step;
        else if (!same(this.current, target)) {
          this.entries.splice(this.cursor + 1, Infinity, target);
          if (this.entries.length > 100) this.entries.shift();
          this.cursor = this.entries.length - 1;
        }
        return true;
      }
      return false;
    } catch (error) {
      if (request.current()) throw error;
      return false;
    } finally {
      if (request.current()) this.pending = null;
    }
  }
}
