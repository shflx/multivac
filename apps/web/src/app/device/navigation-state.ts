import { GLOBAL_ASSISTANT_SESSION_ID, type Jump, type MobileBridge } from '@multivac/contracts';
import type { Tab, Target } from './ports.js';

export interface NavigationState {
  tab: Tab;
  tabs: readonly Tab[];
  /** 各栏在列表（栏根）之上的页面，末项在最前。 */
  stacks: Readonly<Record<Tab, readonly Target[]>>;
  /** 进入过的栏目才挂载，之后一直保留滚动和筛选。 */
  visited: readonly Tab[];
  /** 已处理的通知，原生重投时只重新确认。 */
  handledJumps: readonly string[];
}

export type NavigationAction =
  | { type: 'tab'; tab: Tab }
  | { type: 'root'; tab: Tab }
  | { type: 'open'; target: Target }
  | { type: 'jump'; jump: Jump }
  | { type: 'tabs'; tabs: readonly Tab[] }
  | { type: 'back' };

const EMPTY_STACKS: NavigationState['stacks'] = { multivac: [], sessions: [], tasks: [], daily: [], inbox: [] };
const HANDLED_LIMIT = 50;

export function initialNavigation(tabs: readonly Tab[]): NavigationState {
  return { tab: 'multivac', tabs, stacks: EMPTY_STACKS, visited: ['multivac'], handledJumps: [] };
}

/** 同一目标的稳定标识，也用作页面层的 React key。 */
export function targetKey(target: Target): string {
  if (target.kind === 'settings') return 'settings';
  return 'taskId' in target ? `${target.kind}:${target.taskId}:${target.id}` : `${target.kind}:${target.id}`;
}

export function currentTarget(state: NavigationState): Target | null {
  return state.stacks[state.tab].at(-1) ?? null;
}

function show(state: NavigationState, tab: Tab, stack: readonly Target[]): NavigationState {
  return {
    ...state,
    tab,
    stacks: { ...state.stacks, [tab]: stack },
    visited: state.visited.includes(tab) ? state.visited : [...state.visited, tab],
  };
}

/** 移除其他栏遗留的设置页；当前栏内的由弹回规则处理。 */
function withoutSettings({ tab: current, stacks }: NavigationState): NavigationState['stacks'] {
  const clean = (tab: Tab) => tab === current ? stacks[tab] : stacks[tab].filter(target => target.kind !== 'settings');
  return {
    multivac: clean('multivac'), sessions: clean('sessions'), tasks: clean('tasks'),
    daily: clean('daily'), inbox: clean('inbox'),
  };
}

function open(state: NavigationState, target: Target): NavigationState {
  // 日常事项只属于日常栏；全局对话就是首页，不能作为工作会话再挂一份。
  if (target.kind === 'daily') return show(state, 'daily', [target]);
  if (target.kind === 'work' && target.id === GLOBAL_ASSISTANT_SESSION_ID) return show(state, 'multivac', []);

  // 设置页全局只有一份，换栏打开或关闭当前栏时沿用同一实例。
  if (target.kind === 'settings') state = { ...state, stacks: withoutSettings(state) };

  const stack = state.stacks[state.tab];
  const existing = stack.findIndex(value => targetKey(value) === targetKey(target));
  if (existing === stack.length - 1 && existing >= 0) return state;
  return show(state, state.tab, existing >= 0 ? stack.slice(0, existing + 1) : [...stack, target]);
}

function changeTabs(state: NavigationState, tabs: readonly Tab[]): NavigationState {
  const stacks = { ...state.stacks };
  for (const tab of state.tabs) if (!tabs.includes(tab)) stacks[tab] = [];

  const next = { ...state, tabs, stacks, visited: state.visited.filter(tab => tabs.includes(tab)) };
  if (tabs.includes(state.tab)) return next;

  // 正在设置页关闭当前栏：设置改挂到首页，返回就到 Multivac。
  return show(next, 'multivac', currentTarget(state)?.kind === 'settings' ? [{ kind: 'settings' }] : []);
}

export function reduceNavigation(state: NavigationState, action: NavigationAction): NavigationState {
  switch (action.type) {
    case 'tab':
      return state.tabs.includes(action.tab) && action.tab !== state.tab
        ? show(state, action.tab, state.stacks[action.tab])
        : state;
    case 'root':
      return state.tabs.includes(action.tab) ? show(state, action.tab, []) : state;
    case 'open':
      return open(state, action.target);
    case 'tabs':
      return changeTabs(state, action.tabs);
    case 'jump': {
      const { eventId, target } = action.jump;
      if (state.handledJumps.includes(eventId)) return state;
      const stack: Target[] = target.kind === 'reminder' ? [{ kind: 'inbox', id: target.notificationId }] : [];
      return {
        ...show(state, 'inbox', stack),
        handledJumps: [...state.handledJumps, eventId].slice(-HANDLED_LIMIT),
      };
    }
    case 'back': {
      const stack = state.stacks[state.tab];
      if (stack.length) return show(state, state.tab, stack.slice(0, -1));
      return state.tab === 'multivac' ? state : show(state, 'multivac', state.stacks.multivac);
    }
  }
}

/** 同步持有导航状态：连续的系统返回不依赖 React 是否已经重绘。 */
export class DeviceNavigator {
  private state: NavigationState;
  private readonly listeners = new Set<() => void>();

  constructor(tabs: readonly Tab[]) { this.state = initialNavigation(tabs); }

  snapshot = () => this.state;

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  /** 返回状态是否变化；首页根上的 back 不变化。 */
  dispatch = (action: NavigationAction): boolean => {
    const next = reduceNavigation(this.state, action);
    if (next === this.state) return false;
    this.state = next;
    for (const listener of this.listeners) listener();
    return true;
  };
}

/** 系统返回依次处理弹层、页面和栏目，只有首页根才退到后台。 */
export function handleSystemBack(
  bridge: MobileBridge,
  navigator: DeviceNavigator,
  dismissOverlay: () => boolean,
): () => void {
  return bridge.listen(event => {
    if (event.kind !== 'back' || dismissOverlay()) return;
    if (!navigator.dispatch({ type: 'back' })) void bridge.background().catch(() => { /* 原生未能退到后台时留在首页。 */ });
  });
}
