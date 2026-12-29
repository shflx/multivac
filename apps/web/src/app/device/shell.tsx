import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentType, type ReactNode } from 'react';
import { LoaderCircle, WifiOff } from 'lucide-react';
import { ConfirmProvider } from '../../components/confirm-card.js';
import { onMobileRecovery, useMobileWritable } from '../../data/mobile-runtime.js';
import { AssistantSessionsProvider } from '../../features/assistant/assistant-session.js';
import { RemoteConversationContext } from '../../features/assistant/remote-context.js';
import { GlobalEventsProvider, useGlobalEvents } from '../../features/events/global-events-provider.js';
import { RemoteTaskRequestsProvider, useTaskRequests } from '../../features/tasks/task-requests-provider.js';
import { needsRepair, type MobileAccessState, type MobileConnection, type OfflineReason } from '../mobile-access.js';
import { useMobileKeyboard } from '../mobile-navigation.js';
import { currentTarget, DeviceNavigator, handleSystemBack, targetKey } from './navigation-state.js';
import { DeviceTabbar } from './navigation.js';
import { DeviceNavContext, type ChatProps, type DeviceNav, type DevicePageProps, type LinkedPageProps, type Tab, type TabsActivity, type Target, type TaskPageProps } from './ports.js';
import { readOptionalTabs, saveOptionalTabs, visibleTabs, type OptionalTabs } from './preferences.js';
import { DeviceSettings } from './settings.js';

/** 壳只负责导航与连接；页面和运行状态由装配处注入，且在应用生命周期内保持同一引用。 */
export interface DeviceSlots {
  Provider: ComponentType<{ children: ReactNode }>;
  Chat: ComponentType<ChatProps>;
  Sessions: ComponentType<DevicePageProps>;
  Tasks: ComponentType<TaskPageProps>;
  Daily: ComponentType<LinkedPageProps>;
  Inbox: ComponentType<LinkedPageProps>;
  useConversationActivity: (enabled: boolean) => Pick<TabsActivity, 'multivac' | 'sessions'>;
  useTaskActivity: (enabled: boolean) => boolean;
}

interface ShellProps { access: MobileAccessState; slots: DeviceSlots }

export function DeviceShell({ access, slots }: ShellProps) {
  const { Provider } = slots;
  return <RemoteConversationContext.Provider value={true}>
    <GlobalEventsProvider><ConfirmProvider><AssistantSessionsProvider><RemoteTaskRequestsProvider>
      <Provider><DeviceSurface access={access} slots={slots} /></Provider>
    </RemoteTaskRequestsProvider></AssistantSessionsProvider></ConfirmProvider></GlobalEventsProvider>
  </RemoteConversationContext.Provider>;
}

function DeviceSurface({ access, slots }: ShellProps) {
  const { bridge, connection, jump, acknowledge } = access;
  const [optionalTabs, setOptionalTabs] = useState(readOptionalTabs);
  const [navigator] = useState(() => new DeviceNavigator(visibleTabs(optionalTabs)));
  const state = useSyncExternalStore(navigator.subscribe, navigator.snapshot, navigator.snapshot);
  const writable = useMobileWritable();
  const { pendingCount, store } = useTaskRequests();
  const stream = useGlobalEvents();

  const root = useRef<HTMLDivElement>(null);
  useMobileKeyboard(root, true, true);

  const nav = useMemo<DeviceNav>(() => ({
    open: target => { navigator.dispatch({ type: 'open', target }); },
    showTab: tab => { navigator.dispatch({ type: 'root', tab }); },
    back: () => { navigator.dispatch({ type: 'back' }); },
    writable,
  }), [navigator, writable]);

  useEffect(() => handleSystemBack(bridge, navigator, dismissOverlay), [bridge, navigator]);

  // 断线后先续接事件流，再核对待处理列表和正在看的事项；会话由各自的控制器核对。
  useEffect(() => onMobileRecovery(async mode => {
    if (mode === 'reconnect') { stream.close(); stream.open(); }
    const target = currentTarget(navigator.snapshot());
    await store?.recoverMobile(target?.kind === 'inbox' ? target.id : null);
  }), [navigator, store, stream]);

  useEffect(() => {
    if (!jump || !navigator.dispatch({ type: 'jump', jump })) return;
    dismissOverlay();
    const { target } = jump;
    void (target.kind === 'reminder' ? store?.readDetail(target.notificationId) : store?.refreshInbox())?.catch(() => undefined);
  }, [jump, navigator, store]);

  // 等 Inbox 栈提交到页面后再确认；重投的通知已在记录中，只重新确认。
  useEffect(() => {
    if (jump && state.handledJumps.includes(jump.eventId)) acknowledge(jump);
  }, [jump, state.handledJumps, acknowledge]);

  function changeTabs(next: OptionalTabs): void {
    saveOptionalTabs(next);
    setOptionalTabs(next);
    navigator.dispatch({ type: 'tabs', tabs: visibleTabs(next) });
  }

  // 日常事项以弹层显示在日常首页上，不另建一层，首页的视图和滚动位置保持不变。
  const dailyTarget = state.stacks.daily[0];
  const selectedDaily = dailyTarget?.kind === 'daily' ? dailyTarget.id : null;
  const current = currentTarget(state);

  function page(tab: Tab, target: Target | null, active: boolean): ReactNode {
    const props = { active, nav };
    if (!target) {
      switch (tab) {
        case 'multivac': return <slots.Chat {...props} target={{ kind: 'multivac' }} />;
        case 'sessions': return <slots.Sessions {...props} />;
        case 'tasks': return <slots.Tasks {...props} target={null} />;
        case 'daily': return <slots.Daily {...props} selected={selectedDaily} />;
        case 'inbox': return <slots.Inbox {...props} selected={null} />;
      }
    }
    switch (target.kind) {
      case 'work': case 'run': return <slots.Chat {...props} target={target} />;
      case 'task': case 'artifact': return <slots.Tasks {...props} target={target} />;
      case 'daily': return null;
      case 'inbox': return <slots.Inbox {...props} selected={target.id} />;
      case 'settings': return <DeviceSettings
        {...props}
        connection={connection}
        push={access.push}
        webBuild={access.webBuild}
        optionalTabs={optionalTabs}
        onOptionalTabs={changeTabs}
        notificationSettings={bridge.notificationSettings}
        unpair={bridge.unpair}
      />;
    }
  }

  return <DeviceNavContext.Provider value={nav}>
    <div ref={root} className="remote-entry mobile-shell device-shell">
      <ConnectionStrip connection={connection} onRetry={access.retry} />
      {access.storageError && <p className="device-strip" role="alert">手机存储不可用，未保存的文字仅在本次打开期间保留。</p>}

      {/* 每层页面都是独立实例：下层只隐藏，返回时滚动、筛选和未发送的文字都在。 */}
      {state.tabs.filter(tab => state.visited.includes(tab)).flatMap(tab => {
        const layers = [null, ...state.stacks[tab].filter(target => target.kind !== 'daily')];
        return layers.map((target, index) => {
          const active = tab === state.tab && index === layers.length - 1;
          // 关闭当前栏时设置页会换到首页栏，固定的 key 使它不重建、不丢滚动位置。
          const key = target?.kind === 'settings' ? 'settings' : `${tab}/${target ? targetKey(target) : 'root'}`;
          return <section key={key} className="device-page" hidden={!active}>
            {page(tab, target, active)}
          </section>;
        });
      })}

      <Tabbar
        slots={slots}
        current={state.tab}
        tabs={state.tabs}
        inbox={pendingCount}
        hidden={current !== null && current.kind !== 'daily'}
        onSelect={tab => { navigator.dispatch({ type: 'tab', tab }); }}
      />
    </div>
  </DeviceNavContext.Provider>;
}

/** 单独订阅运行状态，运行环变化不重绘各页面；详情页只隐藏底栏，返回时状态不闪。 */
function Tabbar({ slots, current, tabs, inbox, hidden, onSelect }: {
  slots: DeviceSlots;
  current: Tab;
  tabs: readonly Tab[];
  inbox: number;
  hidden: boolean;
  onSelect: (tab: Tab) => void;
}) {
  const conversation = slots.useConversationActivity(tabs.includes('sessions'));
  const tasks = slots.useTaskActivity(tabs.includes('tasks'));
  return <DeviceTabbar current={current} tabs={tabs} activity={{ ...conversation, tasks, inbox }} hidden={hidden} onSelect={onSelect} />;
}

const OFFLINE_TEXT: Record<OfflineReason, string> = {
  network: '未连接，正在自动重试',
  unverified: '最新状态没有核对成功，正在自动重试',
  disabled: '电脑未开启手机访问，正在自动重试',
  invalid: '配对已失效，请在设置中解除配对后重新扫码',
  incompatible: '版本不兼容，请更新 APP 或电脑上的 Multivac',
};

export function ConnectionStrip({ connection, onRetry }: { connection: MobileConnection; onRetry: () => void }) {
  if (connection.kind === 'online') return null;
  if (connection.kind !== 'offline') {
    return <div className="device-strip checking" role="status">
      <LoaderCircle className="spin" aria-hidden="true" /><span>已连上，正在核对最新状态…</span>
    </div>;
  }

  return <div className="device-strip" role="status">
    <WifiOff aria-hidden="true" /><span>{OFFLINE_TEXT[connection.reason]}</span>
    {!needsRepair(connection.reason) && <button type="button" onClick={onRetry}>重试</button>}
  </div>;
}

/**
 * 关闭最上面的弹层，供系统返回使用。
 * 约定：页面弹层使用 dialog、alertdialog 或 menu 语义，并响应 Esc；提交中的弹层可以自行忽略。
 */
function dismissOverlay(): boolean {
  const overlays = [...document.querySelectorAll<HTMLElement>('dialog[open], [role="dialog"], [role="alertdialog"], [role="menu"]')]
    .filter(element => element.checkVisibility());
  const focused = document.activeElement;
  const overlay = overlays.findLast(element => element.contains(focused)) ?? overlays.at(-1);
  if (!overlay) return false;

  if (overlay instanceof HTMLDialogElement) {
    // 脚本派发的 Esc 不会触发原生取消。
    if (overlay.dispatchEvent(new Event('cancel', { cancelable: true }))) overlay.close();
    return true;
  }

  const target = focused && overlay.contains(focused) ? focused : overlay;
  target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  return true;
}
