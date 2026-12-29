import { captureFocusReturn, restoreFocusReturn, type FocusReturn } from '../../components/focus-return.js';
import { useNamedWorkspaces, useWorkspaceSessions, useWorkspaces } from '../workspace/workspace-sessions-provider.js';
import { focusableWithin, wrapFocusIndex } from '../../components/focus-trap.js';
import { PageSkeleton } from '../../components/page-skeleton.js';
import { ScrollArea } from '../../components/scroll-area.js';
import { Tooltip } from '../../components/tooltip.js';
import { mobileStorage, useMobileWritable } from '../../data/mobile-runtime.js';
import { useEffect, useId, useLayoutEffect, useRef, useState, type MutableRefObject } from 'react';
import { ArrowLeft, ArrowUpRight, CheckCircle2, Maximize2, X, ChevronLeft, ChevronRight } from 'lucide-react';
import type { InboxItem } from '@multivac/contracts';
import { useRemoteConversation } from '../assistant/remote-context.js';
import { InboxPullButton } from './inbox-pull-button.js';
import { useTaskRequests } from './task-requests-provider.js';
import { useTasks } from './tasks-provider.js';
import { INBOX_LABELS, InboxRequestDetail, formatInboxTitle, inboxReceipt } from './inbox-request-detail.js';
import './inbox.css';

export interface InboxViewProps {
  active: boolean; compact?: boolean; mobile?: boolean; selected: string | null; onSelect: (id: string) => void;
  detailOpen: boolean; onDetail: (open: boolean) => void;
  scroll: MutableRefObject<Record<string, number>>;
  choices: MutableRefObject<Record<string, string>>;
  onClose: () => void; onExpand?: (() => void) | undefined; onSource?: ((item: InboxItem) => void) | undefined;
}

/** 来源解析与请求处理分开：工作台按本机列表解析并可跳转，远程入口只展示服务端给出的名称。 */
interface InboxSource {
  name: (item: InboxItem) => SourceName;
  /** 缺省表示当前入口不提供来源跳转。 */
  open?: ((item: InboxItem) => void) | undefined;
  available: (item: InboxItem) => boolean;
}

/** 来源分为所属项目与具体会话/任务；远程入口只有服务端给出的整段名称，不再拆分。 */
interface SourceName { title: string; project?: string }
const sourceText = ({ title, project }: SourceName) => project ? `${project} / ${title}` : title;

/** 去掉来源名称末尾的原始 ISO 时间戳（卡片右侧已有时间，不再重复）。 */
function cleanSourceTitle(title: string): string {
  return title.replace(/\s*·\s*\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?/u, '');
}

/** 项目作为弱化前缀，会话或任务名称作为主体，避免把两段名称用分隔点硬接在一起。 */
function SourceLabel({ name, className }: { name: SourceName; className: string }) {
  return <span className={className} title={sourceText(name)}>
    {name.project && <><span className="inbox-source-project">{name.project}</span><span className="inbox-source-separator" aria-hidden="true">/</span></>}
    <span className="inbox-source-title">{name.title}</span>
  </span>;
}

function Completion() {
  return <div className="inbox-completion"><CheckCircle2 aria-hidden="true" /><h3>全部处理完毕</h3><p>新的决策请求会显示在这里。</p></div>;
}
/** 列表打开时在列表内播报拉取条数；模态抽屉外的播报读屏无法读到，未打开时由顶栏入口播报。 */
function usePullAnnouncement(active: boolean): string {
  const { pullNotice } = useTaskRequests();
  const seen = useRef(pullNotice.seq);
  const [text, setText] = useState('');
  useEffect(() => {
    if (pullNotice.seq === seen.current) return;
    seen.current = pullNotice.seq;
    if (active) setText(`新增 ${pullNotice.added} 项`);
  }, [active, pullNotice]);
  useEffect(() => {
    if (!text) return;
    const timer = window.setTimeout(() => setText(''), 3000);
    return () => window.clearTimeout(timer);
  }, [text]);
  return text;
}
function age(createdAt: string) {
  const minutes = Math.max(0, Math.floor((Date.now() - Date.parse(createdAt)) / 60000));
  if (minutes < 1) return '刚刚';
  if (minutes < 60) return `${minutes} 分钟前`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)} 小时前`;
  return new Date(createdAt).toLocaleDateString();
}

/** 工作台入口：来源名称与可用性来自本机任务、会话和工作区列表。 */
export function InboxView({ onSource, ...props }: InboxViewProps) {
  const { tasks } = useTasks();
  const { sessions, ensureLoaded } = useWorkspaceSessions();
  const { ensureLoaded: ensureWorkspaces } = useWorkspaces();
  const workspaces = useNamedWorkspaces();
  useEffect(() => { if (props.active) { void ensureLoaded().catch(() => undefined); void ensureWorkspaces().catch(() => undefined); } }, [props.active, ensureLoaded, ensureWorkspaces]);
  function name(value: InboxItem): SourceName {
    const task = tasks.find(task => task.taskId === value.taskId);
    const session = sessions?.find(session => session.sessionId === value.sessionId);
    const workspace = workspaces?.find(value => task ? value.project?.projectId === task.projectId : value.workspaceId === session?.workspaceId);
    const project = workspace?.project?.name ?? (task?.projectId ? '来源项目' : session && !workspace ? '来源工作区' : '日常');
    const title = cleanSourceTitle(task?.title ?? (value.taskId ? '来源任务' : value.sessionId === 'global-coordinator' ? '全局 Multivac' : session?.title ?? '工作会话'));
    return { title, project };
  }
  const available = (item: InboxItem) => item.sessionId === 'global-coordinator' || Boolean(sessions?.some(session => session.sessionId === item.sessionId && !session.archivedAt));
  return <InboxPanel {...props} source={{ name, open: onSource, available }} />;
}

/** 远程入口：不读取本机列表，来源只显示名称，不提供跳转。 */
const REMOTE_SOURCE: InboxSource = { name: item => ({ title: item.sourceLabel ?? '来源会话' }), available: () => false };

/** 抽屉与管理页共用请求事实与决定，只有证据正文滚动，操作栏保持可见。 */
function InboxPanel({ active, compact = false, mobile = false, selected, onSelect, detailOpen, onDetail, scroll, choices, onClose, onExpand, source }: Omit<InboxViewProps, 'onSource'> & { source: InboxSource }) {
  const state = useTaskRequests();
  // 列表、筛选、翻页与下一项只取已纳入的条目；直接打开的请求仍从完整事实中查找。
  const { visiblePending } = state;
  const writable = useMobileWritable();
  const [filter, setFilter] = useState<'all' | 'blocking' | 'notification'>('all');
  const blockingCount = visiblePending.filter(item => item.blocksWork).length;
  const notificationCount = visiblePending.filter(item => item.kind === 'notification').length;
  const showFilter = !mobile && blockingCount > 0 && blockingCount < visiblePending.length;
  const activeFilter = showFilter ? filter : 'all';
  const list = activeFilter === 'blocking'
    ? visiblePending.filter(item => item.blocksWork)
    : activeFilter === 'notification'
      ? visiblePending.filter(item => item.kind === 'notification')
      : visiblePending;
  const [receipt, setReceipt] = useState('');
  const detail = useRef<HTMLElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const listSection = useRef<HTMLElement>(null);
  const announcement = usePullAnnouncement(active);
  const prevListIds = useRef<string[]>([]);
  const shouldFocus = useRef(false);
  const titleId = useId();
  const visible = active && (!compact || detailOpen);

  const selectedItem = state.items.find(value => value.id === selected);
  const resolvedSelected = Boolean(selectedItem && selectedItem.status !== 'pending');
  // 桌面端在 render 阶段直接顺延计算下一条待处理项，避免先画一帧已处理态再切换造成按钮乱闪。
  const autoNextId = (() => {
    if (mobile || !resolvedSelected || !selectedItem) return '';
    const pendingSet = new Set(list.map(value => value.id));
    const prevIndex = prevListIds.current.indexOf(selectedItem.id);
    const orderedNextId = prevIndex >= 0
      ? prevListIds.current.slice(prevIndex + 1).find(id => pendingSet.has(id))
      : undefined;
    return orderedNextId ?? list[0]?.id ?? '';
  })();
  const item = !mobile && resolvedSelected
    ? list.find(value => value.id === autoNextId)
    : (selectedItem ?? (!compact ? list[0] : undefined));

  useEffect(() => {
    if (!visible || !item) return;
    // 固定实际展示的首项；后来到达的高优先级请求不抢走当前详情。
    if (selected !== item.id) onSelect(item.id);
    if (writable && !item.state.seen) void state.store?.seen(item.id);
  }, [visible, item?.id, item?.state.seen, selected, onSelect, state.store, writable]);
  useLayoutEffect(() => {
    if (!active) return;
    if (listRef.current) listRef.current.scrollTop = scroll.current.list ?? 0;
    if (visible && shouldFocus.current) { detail.current?.focus({ preventScroll: true }); shouldFocus.current = false; }
  }, [active, visible, item?.id, scroll]);
  const select = (id: string) => { shouldFocus.current = true; onSelect(id); onDetail(true); };
  const returnToList = () => { onDetail(false); requestAnimationFrame(() => listRef.current?.querySelector<HTMLButtonElement>('[aria-current="true"],button')?.focus({ preventScroll: true })); };
  const next = list.find(value => value.id !== item?.id);
  useEffect(() => {
    if (!visible || !selectedItem || !resolvedSelected) {
      prevListIds.current = list.map(value => value.id);
      return;
    }
    if (mobile && mobileStorage()) return;
    setReceipt(inboxReceipt(selectedItem));
    if (mobile) {
      onDetail(false);
      return;
    }
    if (selected !== autoNextId) onSelect(autoNextId);
  }, [mobile, visible, selectedItem, resolvedSelected, selected, autoNextId, list, onDetail, onSelect]);
  useEffect(() => {
    if (!receipt) return;
    const timer = window.setTimeout(() => setReceipt(''), 3200);
    return () => window.clearTimeout(timer);
  }, [receipt]);
  const position = item ? list.findIndex(value => value.id === item.id) : -1;
  const mergedCompactDetailHeader = compact && !mobile && detailOpen && Boolean(item);
  const renderSourceNode = (current: InboxItem) => (
    source.open && source.available(current)
      ? (
        <Tooltip content={`返回来源会话：${sourceText(source.name(current))}`}>
          <button type="button" className="inbox-detail-source-link" aria-label="返回来源会话" onClick={() => source.open?.(current)}>
            <SourceLabel className="inbox-detail-source" name={source.name(current)} />
            <ArrowUpRight aria-hidden="true" />
          </button>
        </Tooltip>
      )
      : <SourceLabel className="inbox-detail-source" name={source.name(current)} />
  );
  const renderPager = () => (
    position >= 0 && list.length > 1 ? (
      <span className="inbox-detail-pager">
        <Tooltip content="上一条">
          <button type="button" className="icon-button" aria-label="上一条" disabled={position === 0} onClick={() => select(list[position - 1]!.id)}><ChevronLeft /></button>
        </Tooltip>
        <span aria-label={`第 ${position + 1} 条，共 ${list.length} 条`}>{position + 1} / {list.length}</span>
        <Tooltip content="下一条">
          <button type="button" className="icon-button" aria-label="下一条" disabled={position === list.length - 1} onClick={() => select(list[position + 1]!.id)}><ChevronRight /></button>
        </Tooltip>
      </span>
    ) : null
  );
  const renderFilterBar = () => (
    showFilter ? (
      <div className="inbox-filter-bar" role="tablist" aria-label="筛选待处理事项">
        <button type="button" role="tab" aria-selected={activeFilter === 'all'} onClick={() => setFilter('all')}>全部 <span>{visiblePending.length}</span></button>
        <button type="button" role="tab" aria-selected={activeFilter === 'blocking'} onClick={() => setFilter('blocking')}>等待决定 <span>{blockingCount}</span></button>
        {notificationCount > 0 && <button type="button" role="tab" aria-selected={activeFilter === 'notification'} onClick={() => setFilter('notification')}>通知 <span>{notificationCount}</span></button>}
      </div>
    ) : null
  );
  return <div className={`inbox-view${compact ? ' compact' : ''}${mobile ? ' mobile' : ''}`}>
    {compact && (
      <header className={`inbox-header${mobile && !detailOpen ? ' mobile-list-header' : ''}${mergedCompactDetailHeader ? ' merged-detail' : ''}`}>
        {detailOpen && (
          <Tooltip content="返回列表">
            <button type="button" className="icon-button" aria-label="返回 Inbox 列表" onClick={returnToList}><ArrowLeft /></button>
          </Tooltip>
        )}
        {mergedCompactDetailHeader && item ? (
          <div className="inbox-detail-context">
            <span className={`inbox-type${item.blocksWork ? ' blocking' : ''}`}>{INBOX_LABELS[item.kind]}</span>
            {renderSourceNode(item)}
            {renderPager()}
          </div>
        ) : (
          <>
            {mobile && !detailOpen ? <h1 className="inbox-mobile-heading">Inbox</h1> : <h2>Inbox</h2>}
            <span className={mobile && !detailOpen ? 'inbox-mobile-badge' : undefined}>{state.pendingCount} 项待处理</span>
          </>
        )}
        {!detailOpen && <InboxPullButton list={listSection} />}
        {onExpand && (
          <Tooltip content="展开到管理页">
            <button type="button" className="icon-button" aria-label="展开到管理" onClick={onExpand}><Maximize2 /></button>
          </Tooltip>
        )}
        {!mobile && (
          <Tooltip content="关闭 Inbox">
            <button type="button" className="icon-button" aria-label="关闭 Inbox" onClick={onClose}><X /></button>
          </Tooltip>
        )}
      </header>
    )}
    <span className="sr-only" aria-live="polite">{announcement}</span>
    {state.pullError && <div role="alert" className="inbox-error">{state.pullError}</div>}
    {state.inboxError && <div role="alert" className="inbox-error">{state.inboxError}<button className="inline-link" onClick={() => void state.store?.refreshInbox().catch(() => undefined)}>重新读取</button></div>}
    {!state.loaded && !state.inboxError ? <PageSkeleton variant={compact ? 'list' : 'split'} label="正在读取 Inbox…" /> : <>
    {mobile && <div role="status" className={receipt ? 'mobile-inbox-receipt' : 'sr-only'}>{receipt}</div>}
    <div className="inbox-layout">
      <section ref={listSection} className="inbox-list" aria-label="待处理事项" tabIndex={-1} hidden={compact && detailOpen}>
        {!compact && (
          <header className="inbox-list-header">
            <div className="inbox-list-heading">
              <strong>待处理</strong>
              <small>{state.pendingCount}</small>
            </div>
            <InboxPullButton list={listSection} />
          </header>
        )}
        {renderFilterBar()}
        <ScrollArea
          className="inbox-list-scroll-wrap"
          viewportRef={listRef}
          fade
          onScroll={event => { if (active && (!compact || !detailOpen)) scroll.current.list = event.currentTarget.scrollTop; }}
        >
          <div className="inbox-list-scroll">
            {list.map(value => {
              const uncertain = mobile && state.uncertainDecisions.has(value.id);
              if (mobile) {
                return <button key={value.id} className="inbox-item" aria-current={value.id === item?.id ? 'true' : undefined} aria-expanded={detailOpen && value.id === item?.id} onClick={() => { setReceipt(''); select(value.id); }}>
                  <span className="inbox-mobile-top">
                    <span className={`inbox-mobile-kind${value.blocksWork ? ' blocking' : ''}`}>
                      <span className="inbox-mobile-kind-dot" aria-hidden="true" />
                      {INBOX_LABELS[value.kind]}
                      {uncertain && <em className="inbox-mobile-uncertain"> · 结果待核对</em>}
                    </span>
                    <time dateTime={value.createdAt} title={new Date(value.createdAt).toLocaleString()}>{age(value.createdAt)}</time>
                  </span>
                  <span className="inbox-item-title"><strong>{formatInboxTitle(value)}</strong>{!value.state.seen && <i aria-label="未查看" role="img" />}</span>
                  <span className="inbox-mobile-footer">
                    <SourceLabel className="inbox-source" name={source.name(value)} />
                    <ChevronRight className="inbox-mobile-chevron" aria-hidden="true" />
                  </span>
                </button>;
              }
              return <button key={value.id} className="inbox-item" aria-current={value.id === item?.id ? 'true' : undefined} onClick={() => select(value.id)}>
                <span className="inbox-item-top">
                  {!value.state.seen && <i className="inbox-unread-dot" aria-label="未查看" role="img" />}
                  <strong>{formatInboxTitle(value)}</strong>
                  <time dateTime={value.createdAt} title={new Date(value.createdAt).toLocaleString()}>{age(value.createdAt)}</time>
                </span>
                <span className="inbox-item-sub">
                  <span className={`inbox-type${value.blocksWork ? ' blocking' : ''}`}>{INBOX_LABELS[value.kind]}</span>
                  <SourceLabel className="inbox-source" name={source.name(value)} />
                </span>
              </button>;
            })}
            {state.loaded && !list.length && !state.inboxError && <Completion />}
          </div>
        </ScrollArea>
      </section>
      <section ref={detail} className="inbox-detail" aria-label="请求详情" tabIndex={-1} hidden={compact && !detailOpen}>
        {item ? <>
          {/* 桌面端抽屉详情已合并至单层顶栏；管理页与移动端保留轻量详情头。 */}
          {!mergedCompactDetailHeader && (
            <header className="inbox-detail-header"><div className="inbox-detail-context">
              <span className={`inbox-type${item.blocksWork ? ' blocking' : ''}`}>{INBOX_LABELS[item.kind]}</span>
              {renderSourceNode(item)}
              {renderPager()}
            </div></header>
          )}
          <InboxRequestDetail key={item.id} item={item} titleId={titleId} active={visible} onRetainSelection={() => onSelect(item.id)} next={next} onNext={select} onReturn={returnToList} onFinish={onClose} compact={compact} mobile={mobile} scroll={scroll} choices={choices} />
        </> : mobile && selected && mobileStorage() ? <div className="inbox-empty-detail"><p>{state.loaded ? '未找到这条事项，请返回列表核对。' : '正在读取事项…'}</p></div> : state.loaded && !list.length && !state.inboxError ? <div className="inbox-empty-detail"><Completion />{!compact && <button className="secondary-button" onClick={onClose}>返回任务面板</button>}</div> : <div className="inbox-empty-detail"><p>选择需要处理的事项</p></div>}
        {!mobile && <div role="status" className="sr-only">{receipt}</div>}
      </section>
    </div>
    </>}
  </div>;
}

export function MobileInboxView(props: InboxViewProps) {
  const remote = useRemoteConversation();
  return <section className="mobile-inbox-surface" aria-label="Inbox">
    {remote ? <InboxPanel {...props} compact mobile source={REMOTE_SOURCE} /> : <InboxView {...props} compact mobile />}
  </section>;
}

export function InboxDrawer({ open, ...props }: InboxViewProps & { open: boolean }) {
  const remote = useRemoteConversation();
  const dialog = useRef<HTMLDialogElement>(null);
  // 打开前记下焦点及其来源：用鼠标点开、按 Esc 关闭时，回到 Inbox 按钮不显示键盘焦点描边。
  const focusReturn = useRef<FocusReturn | null>(null);
  useEffect(() => {
    const element = dialog.current;
    if (!element) return;
    if (open && !element.open) { focusReturn.current = captureFocusReturn(); element.showModal(); }
    // 关闭由上一次的清理完成（open 变化时先清理），这里只负责把焦点按原来源还回去。
    if (!open) { if (element.open) element.close(); if (focusReturn.current) { restoreFocusReturn(focusReturn.current); focusReturn.current = null; } }
    return () => { if (element.open) element.close(); };
  }, [open]);
  useEffect(() => {
    const element = dialog.current;
    const viewport = window.visualViewport;
    if (!remote || !open || !element || !viewport) return;
    // 手机软键盘只缩小可视区域；抽屉跟随可视区域，输入时底部决定栏仍可点击。
    const fit = () => { element.style.top = `${viewport.offsetTop}px`; element.style.height = `${viewport.height}px`; };
    fit();
    viewport.addEventListener('resize', fit);
    viewport.addEventListener('scroll', fit);
    return () => { viewport.removeEventListener('resize', fit); viewport.removeEventListener('scroll', fit); element.style.top = ''; element.style.height = ''; };
  }, [remote, open]);
  return <dialog ref={dialog} className={remote ? 'inbox-drawer remote' : 'inbox-drawer'} aria-modal={open ? true : undefined} aria-label="Inbox"
    onClick={event => { if (event.target !== event.currentTarget) return; const bounds = event.currentTarget.getBoundingClientRect(); if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) props.onClose(); }}
    onCancel={event => { event.preventDefault(); props.onClose(); }}
    onKeyDown={event => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); props.onClose(); }
      if (event.key === 'Tab') {
        const elements = focusableWithin(event.currentTarget).filter(element => element.getClientRects().length > 0);
        const next = wrapFocusIndex(elements.length, elements.indexOf(document.activeElement as HTMLElement), event.shiftKey);
        if (next !== null) { event.preventDefault(); elements[next]?.focus(); }
      } }}>
    {remote ? <InboxPanel {...props} compact active={open} source={REMOTE_SOURCE} /> : <InboxView {...props} compact active={open} />}
  </dialog>;
}
