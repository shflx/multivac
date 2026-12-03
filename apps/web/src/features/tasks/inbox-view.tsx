import { captureFocusReturn, restoreFocusReturn, type FocusReturn } from '../../components/focus-return.js';
import { useWorkspaceSessions, useWorkspaces } from '../workspace/workspace-sessions-provider.js';
import { focusableWithin, wrapFocusIndex } from '../../components/focus-trap.js';
import { useEffect, useId, useLayoutEffect, useRef, useState, type MutableRefObject } from 'react';
import { ArrowLeft, ArrowUpRight, CheckCircle2, Maximize2, X, ChevronLeft, ChevronRight } from 'lucide-react';
import { compareInboxItems, type InboxItem } from '@multivac/contracts';
import { useRemoteConversation } from '../assistant/remote-context.js';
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
  const { workspaces, ensureLoaded: ensureWorkspaces } = useWorkspaces();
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
  const list = state.items.filter(item => item.status === 'pending' || item.status === 'unknown').sort(compareInboxItems);
  const [receipt, setReceipt] = useState('');
  const detail = useRef<HTMLElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const prevListIds = useRef<string[]>([]);
  const shouldFocus = useRef(false);
  const titleId = useId();
  const visible = active && (!compact || detailOpen);

  const selectedItem = state.items.find(value => value.id === selected);
  const resolvedSelected = Boolean(selectedItem && selectedItem.status !== 'pending' && selectedItem.status !== 'unknown');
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
    if (!item.state.seen) void state.store?.seen(item.id);
  }, [visible, item?.id, item?.state.seen, selected, onSelect, state.store]);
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
  return <div className={`inbox-view${compact ? ' compact' : ''}${mobile ? ' mobile' : ''}`}>
    {compact && <header className={`inbox-header${mobile && !detailOpen ? ' mobile-list-header' : ''}`}>
      {detailOpen && <button className="icon-button" aria-label="返回 Inbox 列表" onClick={returnToList}><ArrowLeft /></button>}
      {mobile && !detailOpen ? <h1 className="inbox-mobile-heading">Inbox</h1> : <h2>Inbox</h2>}
      <span className={mobile && !detailOpen ? 'inbox-mobile-badge' : undefined}>{state.pendingCount} 项待处理</span>
      {onExpand && <button className="icon-button" aria-label="展开到管理" onClick={onExpand}><Maximize2 /></button>}
      {!mobile && <button className="icon-button" aria-label="关闭 Inbox" onClick={onClose}><X /></button>}
    </header>}
    {state.inboxError && <div role="alert" className="inbox-error">{state.inboxError}<button className="inline-link" onClick={() => void state.store?.refreshInbox().catch(() => undefined)}>重新读取</button></div>}
    {!state.loaded && !state.inboxError && <p className="inbox-loading loading-reveal" role="status">正在读取 Inbox…</p>}
    {mobile && <div role="status" className={receipt ? 'mobile-inbox-receipt' : 'sr-only'}>{receipt}</div>}
    <div className="inbox-layout">
      <section className="inbox-list" aria-label="待处理事项" hidden={compact && detailOpen}>
        <div ref={listRef} className="inbox-list-scroll" onScroll={event => { if (active && (!compact || !detailOpen)) scroll.current.list = event.currentTarget.scrollTop; }}>
          {list.map(value => {
            const uncertain = value.status === 'unknown' || (mobile && state.uncertainDecisions.has(value.id));
            const impactText = uncertain ? '结果待核对' : value.blocksWork ? '等待决定' : '';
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
              <span className="inbox-item-title"><strong>{formatInboxTitle(value)}</strong>{!value.state.seen && <i aria-label="未查看" role="img" />}</span>
              <SourceLabel className="inbox-source" name={source.name(value)} />
              <span className="inbox-meta">
                <span className={`inbox-type${value.blocksWork ? ' blocking' : ''}`}>{INBOX_LABELS[value.kind]}</span>
                {impactText && <span className={value.blocksWork ? 'inbox-impact blocking' : 'inbox-impact'}>{impactText}</span>}
                <time dateTime={value.createdAt} title={new Date(value.createdAt).toLocaleString()}>{age(value.createdAt)}</time>
              </span>
            </button>;
          })}
          {state.loaded && !list.length && !state.inboxError && <Completion />}
        </div>
        {compact && !mobile && <footer className="inbox-list-footer"><span>{list.length ? '选择事项查看详情' : '没有待处理事项'}</span><button className="secondary-button" onClick={onClose}>关闭 Inbox</button></footer>}
      </section>
      <section ref={detail} className="inbox-detail" aria-label="请求详情" tabIndex={-1} hidden={compact && !detailOpen}>
        {item ? <>
          {/* 吸顶头保持轻薄：类型、来源与逐条翻页；请求原文放在下方滚动区，支持超长折叠。 */}
          <header className="inbox-detail-header"><div className="inbox-detail-context">
            <span className={`inbox-type${item.blocksWork ? ' blocking' : ''}`}>{INBOX_LABELS[item.kind]}</span>
            {source.open && source.available(item)
              ? <button type="button" className="inbox-detail-source-link" aria-label="返回来源会话" title={`返回来源会话：${sourceText(source.name(item))}`} onClick={() => source.open?.(item)}>
                  <SourceLabel className="inbox-detail-source" name={source.name(item)} />
                  <ArrowUpRight aria-hidden="true" />
                </button>
              : <SourceLabel className="inbox-detail-source" name={source.name(item)} />}
            {position >= 0 && list.length > 1 && <span className="inbox-detail-pager">
              <button type="button" className="icon-button" aria-label="上一条" disabled={position === 0} onClick={() => select(list[position - 1]!.id)}><ChevronLeft /></button>
              <span aria-label={`第 ${position + 1} 条，共 ${list.length} 条`}>{position + 1} / {list.length}</span>
              <button type="button" className="icon-button" aria-label="下一条" disabled={position === list.length - 1} onClick={() => select(list[position + 1]!.id)}><ChevronRight /></button>
            </span>}
          </div></header>
          <InboxRequestDetail key={item.id} item={item} titleId={titleId} active={visible} onRetainSelection={() => onSelect(item.id)} next={next} onNext={select} onReturn={returnToList} onFinish={onClose} compact={compact} mobile={mobile} scroll={scroll} choices={choices} />
        </> : state.loaded && !list.length && !state.inboxError ? <div className="inbox-empty-detail"><Completion />{!compact && <button className="secondary-button" onClick={onClose}>返回任务面板</button>}</div> : <div className="inbox-empty-detail"><p>选择需要处理的事项</p></div>}
        {!mobile && <div role="status" className="sr-only">{receipt}</div>}
      </section>
    </div>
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
