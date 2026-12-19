import { ScrollArea } from '../components/scroll-area.js';
import { useTaskRequests } from '../features/tasks/task-requests-provider.js';
import { createContext, useContext, useState, type ReactNode, type Ref } from 'react';
import { createPortal } from 'react-dom';
import { MANAGEMENT_NAV, type ManagementPageEntry, type ManagementPageId } from './management-nav.js';

/** 管理导航：按“工作 / 应用 / 设置”分组，只列注册表中已实现的页面。 */
export function ManagementNav({
  current,
  onNavigate,
}: {
  current: ManagementPageId;
  onNavigate: (page: ManagementPageId) => void;
}) {
  const { pendingCount } = useTaskRequests();
  return (
    <aside className="management-sidebar" aria-label="管理导航">
      <ScrollArea className="management-sidebar-scroll" fade>
        <nav>
          {MANAGEMENT_NAV.map((group) => (
            <div
              key={group.id}
              className="management-nav-group"
              data-group={group.id}
              role="group"
              aria-labelledby={`management-nav-${group.id}`}
            >
              <span id={`management-nav-${group.id}`} className="management-nav-label">{group.label}</span>
              {group.pages.map((page) => {
                const Icon = page.icon;
                const active = page.id === current;
                return (
                  <button
                    key={page.id}
                    type="button"
                    className={active ? 'active' : ''}
                    aria-current={active ? 'page' : undefined}
                    onClick={() => onNavigate(page.id)}
                  >
                    <Icon strokeWidth={1.75} aria-hidden="true" />
                    <span>{page.label}</span>{page.id === 'inbox' && pendingCount > 0 && <span className="inbox-count">{pendingCount}</span>}
                  </button>
                );
              })}
            </div>
          ))}
        </nav>
      </ScrollArea>
    </aside>
  );
}

/** 当前管理页页头里标题旁附带位与主要操作位的挂载点；页头渲染出来之前为 null。 */
const PageTitleSlotContext = createContext<HTMLElement | null>(null);
const PageActionsSlotContext = createContext<HTMLElement | null>(null);

/**
 * 页头左侧附带位（如「能力」页签、「定时安排」搜索筛选、「统计」时间范围）：
 * 左侧导航已高亮当前页，页头不再重复渲染可见大标题，仅在有工具栏内容时出现紧凑顶栏。
 */
export function ManagementPageTitleExtra({ children }: { children: ReactNode }) {
  const slot = useContext(PageTitleSlotContext);
  return slot ? createPortal(children, slot) : null;
}

/**
 * 页头右侧主要操作位：页面内容在任意位置写 `<ManagementPageActions>`，其中的按钮渲染到本页顶栏右侧。
 * 按钮的状态与回调仍留在页面组件里，不需要把状态提到外壳。
 */
export function ManagementPageActions({ children }: { children: ReactNode }) {
  const slot = useContext(PageActionsSlotContext);
  return slot ? createPortal(children, slot) : null;
}

/**
 * 管理页的稳定容器：左侧管理导航已常驻高亮当前页，页头不再重复渲染可见大标题，
 * 仅保留 `sr-only` 的 `<h1>` 维持无障碍地标语义；有工具栏或操作位时自动呈现紧凑顶栏，否则零占位。
 * 页面首次打开后保持挂载，切换页面或离开管理只隐藏，不丢失页面内状态。
 */
export function ManagementPageFrame({
  ref,
  page,
  hidden,
  children,
}: {
  ref?: Ref<HTMLElement> | undefined;
  page: ManagementPageEntry;
  hidden: boolean;
  children: ReactNode;
}) {
  const titleId = `${page.id}-page-title`;
  const [titleSlot, setTitleSlot] = useState<HTMLDivElement | null>(null);
  const [actionsSlot, setActionsSlot] = useState<HTMLDivElement | null>(null);
  return (
    <main
      ref={ref}
      className="management-page"
      data-page={page.id}
      aria-labelledby={titleId}
      tabIndex={-1}
      hidden={hidden}
    >
      <header className="management-page-header">
        <h1 id={titleId} className="sr-only">{page.label}</h1>
        <div className="management-page-title-extra" ref={setTitleSlot} />
        <div className="management-page-actions" ref={setActionsSlot} />
      </header>

      <div className="management-page-body" data-width={page.width}>
        <PageTitleSlotContext.Provider value={titleSlot}>
          <PageActionsSlotContext.Provider value={actionsSlot}>{children}</PageActionsSlotContext.Provider>
        </PageTitleSlotContext.Provider>
      </div>
    </main>
  );
}
