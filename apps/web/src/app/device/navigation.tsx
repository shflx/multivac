import { CalendarDays, Inbox, ListChecks, LoaderCircle, MessageCircle, MessagesSquare, type LucideIcon } from 'lucide-react';
import type { Tab, TabsActivity } from './ports.js';

export const TAB_VIEWS: Record<Tab, { label: string; Icon: LucideIcon }> = {
  multivac: { label: 'Multivac', Icon: MessageCircle },
  sessions: { label: '会话', Icon: MessagesSquare },
  tasks: { label: '任务', Icon: ListChecks },
  daily: { label: '日常', Icon: CalendarDays },
  inbox: { label: 'Inbox', Icon: Inbox },
};

/** 运行环只说明本栏有运行中的内容，数字只属于 Inbox。 */
export function DeviceTabbar({ current, tabs, activity, hidden = false, onSelect }: {
  current: Tab;
  tabs: readonly Tab[];
  activity: TabsActivity;
  hidden?: boolean;
  onSelect: (tab: Tab) => void;
}) {
  return <nav className="device-tabbar" aria-label="主导航" hidden={hidden}>
    {tabs.map(tab => {
      const { label, Icon } = TAB_VIEWS[tab];
      const running = tab !== 'daily' && tab !== 'inbox' && activity[tab];
      const pending = tab === 'inbox' ? activity.inbox : 0;
      const name = pending ? `${label}，${pending} 项待处理` : running ? `${label}，有运行中的内容` : label;

      return <button
        key={tab}
        type="button"
        aria-label={name}
        aria-current={tab === current ? 'page' : undefined}
        onClick={() => onSelect(tab)}
      >
        <span className="device-tab-icon" aria-hidden="true">
          <Icon />
          {running && <LoaderCircle className="device-tab-running spin" />}
          {pending > 0 && <span className="device-tab-count">{pending > 99 ? '99+' : pending}</span>}
        </span>
        <span className="device-tab-label">{label}</span>
      </button>;
    })}
  </nav>;
}
