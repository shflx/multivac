import { useTerminals } from '../terminals/terminals-provider.js';
import { railStatus, PRESET_LABELS, TerminalActivityBadge, TerminalBadge } from '../terminals/terminal-presentation.js';
import { terminalAction } from '../../data/terminal-api.js';
import { Archive, Bell, Check, Clock3, Columns2, Command, Folder, FolderInput, FolderOpen, MessageSquare, MoreHorizontal, Pencil, Plus, X } from 'lucide-react';
import { useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type RefObject, type ReactNode, type MouseEvent, type PointerEvent as ReactPointerEvent } from 'react';
import { createPortal } from 'react-dom';
import { normalizeWorkspaceSessionTitle, terminalIsActive, terminalWorkspaceId, TERMINAL_TITLE_MAX_LENGTH, DEFAULT_WORKSPACE_ID, WORKSPACE_SESSION_TITLE_MAX_LENGTH, RECENT_WORKSPACE_ID, recentSessions, type ProjectTerminal, type TerminalPreset, type Workspace, type WorkspaceSession } from '@multivac/contracts';
import { SessionStatusBadge } from '../assistant/session-status-badge.js';
import { useConfirm } from '../../components/confirm-card.js';
import { Tooltip } from '../../components/tooltip.js';
import { NewProjectCard } from '../projects/new-project-card.js';
import { confirmArchive } from './archive-confirm.js';
import { useRailLocate } from './use-rail-locate.js';
import { validProjectWorkspaceId, workspaceName } from './workspaces.js';
import { useFocusQuiet } from '../tasks/task-requests-provider.js';
import { useWorkspaceSessions } from './workspace-sessions-provider.js';

/** 现场组件只更新导航的展示与操作，侧边栏自身由工作区外壳持续挂载。 */
export interface WorkspaceRailController {
  update(props: WorkspaceRailProps): void;
}

export interface WorkspaceRailProps {
  workspaces: readonly Workspace[];
  workspaceId: string;
  recentDays: number;
  clock: number;
  recentTerminals: readonly ProjectTerminal[];
  /** 最后进入的项目工作区（含默认）：从最近返回项目时的目标。 */
  lastProjectId: string;
  /** 并排各栏实际显示的对象：会话 id，或 `terminal:<终端 id>`。 */
  slots: readonly (string | null)[];
  currentId: string | null;
  parallelCount: number;
  onSwitch: (id: string) => void;
  onOpenTerminal: (workspaceId: string, terminalId: string) => void;
  onOpen: (workspaceId: string, sessionId: string) => void;
  onCreate: (workspaceId: string) => void;
  onColumnPointerDown: (event: ReactPointerEvent, key: string) => void;
  onAssign: (id: string, slot: number) => void;
  onAssignTerminal: (terminalId: string, slot: number) => void;
  onMove: (session: WorkspaceSession) => void;
  /** 侧栏右下角的固定按钮。 */
  children: ReactNode;
}

/** 项目分组默认折叠，只记住用户主动展开的项目。 */
const RAIL_EXPANDED_STORAGE_KEY = 'multivac.rail-expanded';

function readExpandedWorkspaces(): string[] {
  try {
    const raw = window.localStorage.getItem(RAIL_EXPANDED_STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

function writeExpandedWorkspaces(ids: readonly string[]): void {
  try {
    window.localStorage.setItem(RAIL_EXPANDED_STORAGE_KEY, JSON.stringify(ids));
  } catch {
    // 隐私模式或存储不可用时静默忽略。
  }
}

/** 由外壳直接给出的状态，不经现场组件转发，因此可能比导航内容早一拍。 */
interface WorkspaceRailShellState {
  /** 侧栏对用户是否可见。 */
  visible: boolean;
  shellWorkspaceId: string;
}

/** 更新只重渲染这个宿主，避免反过来触发现场组件发布导航的循环。 */
export function WorkspaceRailHost({ controllerRef, ...shell }: WorkspaceRailShellState & { controllerRef: RefObject<WorkspaceRailController | null> }) {
  const [props, setProps] = useState<WorkspaceRailProps | null>(null);
  useImperativeHandle(controllerRef, () => ({ update: setProps }), []);
  return props ? <WorkspaceRail {...props} {...shell} /> : null;
}

/** 鼠标默认聚焦可能先把边缘的按钮滚入视口；在默认动作之前聚焦，避免切换时闪跳。 */
function focusWithoutScrolling(event: MouseEvent<HTMLButtonElement>) {
  if (event.button !== 0) return;
  event.preventDefault();
  event.currentTarget.focus({ preventScroll: true });
}

/** 会话离开侧栏后的焦点去处：当前项目的名称，最近视图中为左下的视图切换。 */
export function railFallbackFocus(rail: ParentNode | null | undefined): HTMLElement | null {
  return rail?.querySelector<HTMLElement>('.rail-folder.active .rail-folder-open')
    ?? rail?.querySelector<HTMLElement>('.rail-scope-button')
    ?? rail?.querySelector<HTMLElement>('.rail-folder-open') ?? null;
}

/** 分组与会话共同标识一行；同一会话出现在多个集合时不会串改名状态。 */
export function WorkspaceRail(props: WorkspaceRailProps & WorkspaceRailShellState) {
  const terminals = useTerminals();
  const [createMenu, setCreateMenu] = useState<{ workspaceId: string; top: number; left: number; trigger: HTMLElement } | null>(null);
  const [terminalMenu, setTerminalMenu] = useState<{ terminal: ProjectTerminal; workspaceId: string; top: number; left: number; trigger: HTMLElement } | null>(null);
  const createMenuRef = useRef<HTMLDivElement>(null);
  const terminalMenuRef = useRef<HTMLDivElement>(null);
  const { sessions, rename, archive } = useWorkspaceSessions();
  // 专注与休息时收起活动与新输出提示；需要留意的终端状态仍显示。
  const quiet = useFocusQuiet();
  const confirm = useConfirm();
  const [expanded, setExpanded] = useState<string[]>(readExpandedWorkspaces);
  // 打开侧栏时自动展开的项目：只在本窗口的内存中有效，不计入用户主动展开的记录。
  const [autoExpanded, setAutoExpanded] = useState<readonly string[]>([]);
  const isExpanded = (id: string) => expanded.includes(id) || autoExpanded.includes(id);
  const toggleExpanded = (id: string) => {
    const collapse = isExpanded(id);
    setAutoExpanded((current) => current.filter((item) => item !== id));
    setExpanded((current) => {
      const others = current.filter((item) => item !== id);
      const next = collapse ? others : [...others, id];
      writeExpandedWorkspaces(next);
      return next;
    });
  };
  const expandWorkspace = (id: string) => {
    setExpanded((current) => {
      if (current.includes(id)) return current;
      const next = [...current, id];
      writeExpandedWorkspaces(next);
      return next;
    });
  };
  // 最近与项目互斥显示：当前在最近时只列跨项目的活动平铺，否则列出各项目。
  const view = props.workspaceId === RECENT_WORKSPACE_ID ? 'recent' : 'projects';
  const lastProjectId = validProjectWorkspaceId(props.workspaces, props.lastProjectId);
  const scrollRef = useRef<HTMLDivElement>(null);
  // 两种视图各自记住滚动位置，切回来时在绘制前恢复。
  const scrollTops = useRef<Record<string, number>>({});
  const viewRef = useRef(view);
  useLayoutEffect(() => {
    if (viewRef.current === view) return;
    viewRef.current = view;
    if (scrollRef.current) scrollRef.current.scrollTop = scrollTops.current[view] ?? 0;
  }, [view]);
  const { shellWorkspaceId } = props;
  // 放在恢复滚动位置之后，定位以恢复后的位置为起点。
  const locate = useRailLocate({
    scrollRef,
    visible: props.visible,
    workspaceId: shellWorkspaceId,
    targetListed: props.workspaceId === shellWorkspaceId && shellWorkspaceId !== DEFAULT_WORKSPACE_ID
      && props.workspaces.some((item) => item.workspaceId === shellWorkspaceId),
    targetExpanded: isExpanded(shellWorkspaceId),
    dataReady: sessions !== null && terminals.settled,
    expandTarget: () => setAutoExpanded((current) => [...current, shellWorkspaceId]),
  });
  const [creatingProject, setCreatingProject] = useState(false);
  const [menu, setMenu] = useState<{ key: string; session: WorkspaceSession; top: number; left: number; trigger: HTMLElement } | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [title, setTitle] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const root = useRef<HTMLElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const projectTrigger = useRef<HTMLButtonElement>(null);
  const workSessions = (sessions ?? []).filter((session) => !session.taskId);
  // 当前工作区未关闭的终端也占栏位，“放进第 k 栏”的可选栏数随之增加。
  const liveTerminalCount = props.workspaceId === RECENT_WORKSPACE_ID
    ? props.recentTerminals.length
    : terminals.terminals.filter(item => terminalWorkspaceId(item) === props.workspaceId && !item.closedAt).length;

  useEffect(() => { setMenu(null); setCreateMenu(null); setTerminalMenu(null); }, [props.workspaceId]);

  // 新建菜单与终端菜单：点在菜单与触发按钮之外、滚动或缩放窗口时收起。
  useEffect(() => {
    const open = createMenu ?? terminalMenu;
    if (!open) return;
    const ref = createMenu ? createMenuRef : terminalMenuRef;
    const dismiss = (event: PointerEvent) => {
      if (!ref.current?.contains(event.target as Node) && !open.trigger.contains(event.target as Node)) { setCreateMenu(null); setTerminalMenu(null); }
    };
    const close = () => { setCreateMenu(null); setTerminalMenu(null); };
    document.addEventListener('pointerdown', dismiss);
    window.addEventListener('resize', close);
    root.current?.addEventListener('scroll', close, true);
    const rail = root.current;
    return () => { document.removeEventListener('pointerdown', dismiss); window.removeEventListener('resize', close); rail?.removeEventListener('scroll', close, true); };
  }, [createMenu, terminalMenu]);

  useEffect(() => {
    if (!menu) return;
    const dismiss = (event: PointerEvent) => {
      if (!menuRef.current?.contains(event.target as Node) && !menu.trigger.contains(event.target as Node)) setMenu(null);
    };
    const close = () => setMenu(null);
    document.addEventListener('pointerdown', dismiss);
    window.addEventListener('resize', close);
    root.current?.addEventListener('scroll', close, true);
    const rail = root.current;
    return () => {
      document.removeEventListener('pointerdown', dismiss);
      window.removeEventListener('resize', close);
      rail?.removeEventListener('scroll', close, true);
    };
  }, [menu]);

  async function run(action: () => Promise<unknown>) {
    setBusy(true);
    setError('');
    try { await action(); setEditing(null); }
    catch (cause) { setError(cause instanceof Error ? cause.message : '操作失败，请重试。'); }
    finally { setBusy(false); }
  }

  /** 菜单贴着触发按钮右侧展开，靠近窗口底部时上移。 */
  const anchored = (trigger: HTMLElement, height: number) => {
    const rect = trigger.getBoundingClientRect();
    return { top: Math.max(8, Math.min(rect.top, window.innerHeight - height - 8)), left: Math.min(root.current?.getBoundingClientRect().right ?? rect.right, window.innerWidth - 260) + 4 };
  };

  function closeTerminal(terminal: ProjectTerminal, workspaceId: string) {
    const done = async () => {
      await terminalAction(terminal.terminalId, 'close', { instanceId: terminal.instanceId, confirmRunning: true });
      for (const id of new Set([workspaceId, terminalWorkspaceId(terminal)])) {
        terminals.unplace(id, terminal.terminalId);
        if (terminals.selectionOf(id)?.terminalId === terminal.terminalId) terminals.select(id, null);
      }
      await terminals.refresh();
    };
    if (!terminalIsActive(terminal.status)) { void run(done); return; }
    void confirm({ title: `关闭「${terminal.title}」`, description: '这会结束该终端进程及已归属的后代进程，然后关闭终端。', tone: 'danger', confirmLabel: '结束并关闭', action: done });
  }

  return <aside className="workspace-rail" aria-label="工作区会话导航" ref={root} onPointerDownCapture={locate.cancel} onClickCapture={locate.cancel}>
    <div className="rail-scroll" ref={scrollRef} onScroll={(event) => {
      scrollTops.current[viewRef.current] = event.currentTarget.scrollTop;
      locate.handleScroll(event.currentTarget.scrollTop);
    }}>
      {(view === 'recent' ? [{ workspaceId: RECENT_WORKSPACE_ID, name: '最近' }] : props.workspaces).map((workspace) => {
        const id = workspace.workspaceId;
        const current = id === props.workspaceId;
        const logical = id === RECENT_WORKSPACE_ID;
        // 任务会话只从任务详情进入独立视图，不计入工作区列表，与主区域的会话现场保持一致。
        const members = logical ? recentSessions(workSessions, props.recentDays, props.clock) : workSessions.filter((session) => session.workspaceId === id).slice().reverse();
        const live = members.filter((session) => session.archivedAt === null);
        const workspaceTerminals = logical ? props.recentTerminals : terminals.terminals.filter(item => terminalWorkspaceId(item) === id && !item.closedAt);
        const mixed = [
          ...live.map(session => ({ type: 'session' as const, session, at: session.lastActivityAt ?? session.createdAt })),
          ...workspaceTerminals.map(terminal => ({ type: 'terminal' as const, terminal, at: terminal.lastActivityAt })),
        ].sort((a, b) => b.at.localeCompare(a.at));
        // 最近不可折叠；项目默认折叠，点整行只管展开收起，不切换当前工作区。
        const open = logical || isExpanded(id);
        return <section className="rail-group" key={id} data-workspace-id={id}>
          <div className={`rail-folder${current ? ' active' : ''}`}>
            {logical ? <h2 className="rail-folder-heading">
              <span className="rail-folder-icon"><Clock3 aria-hidden="true" /></span>
              <span className="nav-label">{workspace.name}</span><small>{props.recentDays} 天</small>
            </h2> : <button
              type="button"
              className="rail-folder-open"
              onMouseDown={focusWithoutScrolling}
              aria-expanded={open}
              aria-current={current ? 'true' : undefined}
              onClick={() => toggleExpanded(id)}
            >
              <span className="rail-folder-icon">{open ? <FolderOpen aria-hidden="true" /> : <Folder aria-hidden="true" />}</span>
              <span className="nav-label">{workspace.name}</span>
            </button>}
            {!logical && (
              <Tooltip content={terminals.available ? '新建会话或终端' : '新建会话'} side="right">
                <button type="button" className="icon-button rail-folder-add" aria-label={terminals.available ? `在「${workspace.name}」新建会话或终端` : `在「${workspace.name}」新建会话`} aria-haspopup={terminals.available ? 'menu' : undefined} aria-expanded={terminals.available ? createMenu?.workspaceId === id : undefined} onClick={(event) => {
                  if (!terminals.available) { expandWorkspace(id); props.onCreate(id); return; }
                  const trigger = event.currentTarget;
                  setCreateMenu(createMenu?.workspaceId === id ? null : { workspaceId: id, trigger, ...anchored(trigger, 300) });
                }}><Plus /></button>
              </Tooltip>
            )}
          </div>
          {open && <div className="rail-group-items">
            {mixed.map((entry) => {
              if (entry.type === 'terminal') {
                const terminal = entry.terminal;
                const key = `${id}:terminal:${terminal.terminalId}`;
                const ownerId = terminalWorkspaceId(terminal);
                const ownerName = workspaceName(props.workspaces, ownerId);
                const slot = current ? props.slots.indexOf(`terminal:${terminal.terminalId}`) : -1;
                const state = railStatus(terminal);
                return <div key={key} className={`rail-item${current && terminals.selectionOf(id)?.terminalId === terminal.terminalId ? ' selected' : ''}${terminalIsActive(terminal.status) ? '' : ' ended'}`} data-terminal-id={terminal.terminalId}>
                  {editing === key ? <form className="scene-rename" onSubmit={(event) => {
                    event.preventDefault();
                    const next = title.trim();
                    if (next) void run(async () => { await terminalAction(terminal.terminalId, 'rename', { title: next }); await terminals.refresh(); });
                  }}>
                    <input aria-label="终端名称" value={title} autoFocus maxLength={TERMINAL_TITLE_MAX_LENGTH} onChange={(event) => setTitle(event.target.value)} onKeyDown={(event) => {
                      if (event.key === 'Escape') { event.stopPropagation(); setEditing(null); }
                    }} />
                    <button type="submit" className="icon-button" aria-label="保存名称" disabled={busy || !title.trim()}><Check /></button>
                    <button type="button" className="icon-button" aria-label="取消改名" onClick={() => setEditing(null)}><X /></button>
                  </form> : <>
                    <button type="button" className="rail-session-open" onMouseDown={focusWithoutScrolling}
                      onPointerDown={current ? event => props.onColumnPointerDown(event, `terminal:${terminal.terminalId}`) : undefined}
                      aria-label={terminal.title} title={`${terminal.title} · ${PRESET_LABELS[terminal.preset.kind]}${logical ? ` · ${ownerName}` : ''}`} onClick={() => props.onOpenTerminal(id, terminal.terminalId)}>
                      {/* 左侧不放图标：终端以等宽标题和右侧预设徽标与会话区分；活动状态槽位固定在最右，与会话状态列对齐且不挤压标题。 */}
                      <span className="nav-label rail-terminal-title">{terminal.title}</span>
                      {logical && <small className="nav-label rail-owner" title={ownerName}>{ownerName}</small>}
                      <TerminalBadge preset={terminal.preset} />
                      {!quiet && terminal.notificationCount > 0 && <span className="rail-terminal-bell" title={`终端发出了 ${terminal.notificationCount} 次通知`} aria-label="终端发出了通知"><Bell /></span>}
                      {state && <span className={`rail-terminal-alert${terminal.status === 'stopping' ? ' pending' : ''}`} role="img" title={state} aria-label={state} />}
                      <span className="rail-status-slot">
                        {!quiet && <TerminalActivityBadge activity={terminal.agentActivity} />}
                        {!quiet && terminal.unread && !terminal.notificationCount && terminal.agentActivity !== 'processing' && terminal.agentActivity !== 'waiting' && <span className="rail-terminal-dot" title="有新输出" aria-label="有新输出" />}
                      </span>
                      {slot >= 0 && <small className="rail-slot">{slot + 1}</small>}
                    </button>
                    <Tooltip content="更多" side="right">
                      <button type="button" className="icon-button rail-more" onMouseDown={focusWithoutScrolling} aria-label={`更多「${terminal.title}」`} aria-expanded={terminalMenu?.workspaceId === id && terminalMenu.terminal.terminalId === terminal.terminalId} onClick={(event) => {
                        const trigger = event.currentTarget;
                        setTerminalMenu(terminalMenu?.workspaceId === id && terminalMenu.terminal.terminalId === terminal.terminalId ? null : { terminal, workspaceId: id, trigger, ...anchored(trigger, 220) });
                      }}><MoreHorizontal /></button>
                    </Tooltip>
                  </>}
                </div>;
              }
              const session = entry.session;
              const key = `${id}:${session.sessionId}`;
              const slot = current ? props.slots.indexOf(session.sessionId) : -1;
              return <div className={`rail-item${current && session.sessionId === props.currentId ? ' selected' : ''}`} key={key} data-session-id={session.sessionId}>
                {editing === key ? <form className="scene-rename" onSubmit={(event) => {
                  event.preventDefault();
                  const normalized = normalizeWorkspaceSessionTitle(title);
                  if (normalized) void run(() => rename(session.sessionId, normalized));
                }}>
                  <input aria-label="会话名称" value={title} autoFocus maxLength={WORKSPACE_SESSION_TITLE_MAX_LENGTH} onChange={(event) => setTitle(event.target.value)} onKeyDown={(event) => {
                    if (event.key === 'Escape') { event.stopPropagation(); setEditing(null); }
                  }} />
                  <button type="submit" className="icon-button" aria-label="保存名称" disabled={busy || !normalizeWorkspaceSessionTitle(title)}><Check /></button>
                  <button type="button" className="icon-button" aria-label="取消改名" onClick={() => setEditing(null)}><X /></button>
                </form> : <>
                  <button type="button" className="rail-session-open" onMouseDown={focusWithoutScrolling}
                    onPointerDown={current ? event => props.onColumnPointerDown(event, session.sessionId) : undefined}
                    aria-label={session.title} aria-describedby={`rail-status-${id}-${session.sessionId}`} title={logical ? `${session.title} · ${workspaceName(props.workspaces, session.workspaceId)}` : session.title} onClick={() => props.onOpen(id, session.sessionId)}><span className="nav-label">{session.title}</span>{logical && <small className="nav-label rail-owner">{workspaceName(props.workspaces, session.workspaceId)}</small>}<span className="rail-status-slot"><SessionStatusBadge id={`rail-status-${id}-${session.sessionId}`} session={session} /></span>{slot >= 0 && <small className="rail-slot">{slot + 1}</small>}</button>
                  <Tooltip content="更多" side="right">
                    <button type="button" className="icon-button rail-more" onMouseDown={focusWithoutScrolling} aria-label={`更多「${session.title}」`} aria-expanded={menu?.key === key} onClick={(event) => {
                      const trigger = event.currentTarget;
                      const rect = trigger.getBoundingClientRect();
                      setMenu(menu?.key === key ? null : { key, session, trigger, top: Math.max(8, Math.min(rect.top, window.innerHeight - 270)), left: Math.min(root.current?.getBoundingClientRect().right ?? rect.right, window.innerWidth - 230) + 4 });
                    }}><MoreHorizontal /></button>
                  </Tooltip>
                </>}
              </div>;
            })}
            {/* 只在主动展开的空分组中提示，折叠的项目只显示名称。 */}
            {!mixed.length && <p className="rail-empty">{logical ? `最近 ${props.recentDays} 天没有活动` : '还没有会话或终端'}</p>}
          </div>}
        </section>;
      })}
      {view === 'projects' && <button type="button" className="rail-new-project" ref={projectTrigger} onClick={() => setCreatingProject(true)}><Plus />新建项目</button>}
      {error && <p className="workspace-error" role="alert">{error}</p>}
    </div>
    {terminals.error && <p className="rail-empty workspace-error" role="alert">{terminals.error}</p>}
    <div className="rail-view">
      {/* 纯图标切换：图标表示切换后的视图；关闭最近（时间范围为 0）时不提供切换。 */}
      {view === 'recent'
        ? (
          <Tooltip content={`返回项目 ${workspaceName(props.workspaces, lastProjectId)}`} side="right">
            <button type="button" className="icon-button rail-scope-button" aria-label={`返回项目 ${workspaceName(props.workspaces, lastProjectId)}`} onClick={() => void props.onSwitch(lastProjectId)}><Folder aria-hidden="true" /></button>
          </Tooltip>
        )
        : props.recentDays > 0 && (
          <Tooltip content="切换到最近（跨项目）" side="right">
            <button type="button" className="icon-button rail-scope-button" aria-label="切换到最近（跨项目）" onClick={() => void props.onSwitch(RECENT_WORKSPACE_ID)}><Clock3 aria-hidden="true" /></button>
          </Tooltip>
        )}
      {props.children}
    </div>
    {menu && createPortal(<div ref={menuRef} className="rail-menu" role="menu" aria-label={`会话操作：${menu.session.title}`} style={{ top: menu.top, left: menu.left }} onKeyDown={(event) => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); menu.trigger.focus(); setMenu(null); }
      else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
        event.preventDefault();
        const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button')];
        const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 : (index + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length;
        buttons[next]?.focus();
      }
    }}>
      {(menu.session.workspaceId === props.workspaceId || props.workspaceId === RECENT_WORKSPACE_ID && menu.key.startsWith(`${RECENT_WORKSPACE_ID}:`)) && Array.from({ length: Math.min(props.parallelCount, (props.workspaceId === RECENT_WORKSPACE_ID ? recentSessions(workSessions, props.recentDays, props.clock) : workSessions.filter((s) => s.workspaceId === props.workspaceId && s.archivedAt === null)).length + liveTerminalCount) }, (_, slot) => <button type="button" role="menuitem" key={slot} onClick={() => { props.onAssign(menu.session.sessionId, slot); setMenu(null); }}><Columns2 />放进第 {slot + 1} 栏</button>)}
      <button type="button" role="menuitem" autoFocus onClick={() => { setEditing(menu.key); setTitle(menu.session.title); setMenu(null); }}><Pencil />改名</button>
      <button type="button" role="menuitem" onClick={() => { menu.trigger.focus(); props.onMove(menu.session); setMenu(null); }}><FolderInput />归入项目…</button>
      <button type="button" role="menuitem" onClick={() => {
        const session = menu.session;
        const trigger = menu.trigger;
        trigger.focus();
        setMenu(null);
        void confirmArchive(confirm, { sessionId: session.sessionId, title: session.title, action: () => archive(session.sessionId), fallbackFocus: () => trigger.isConnected ? trigger : railFallbackFocus(root.current) });
      }}><Archive />归档</button>
    </div>, document.body)}
    {createMenu && createPortal(<div ref={createMenuRef} className="rail-create-menu" role="menu" aria-label="新建" style={{ top: createMenu.top, left: createMenu.left }} onKeyDown={(event) => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); createMenu.trigger.focus(); setCreateMenu(null); }
    }}>
      {(() => {
        const workspace = props.workspaces.find((item) => item.workspaceId === createMenu.workspaceId);
        if (!workspace) return null;
        const pick = (kind: TerminalPreset['kind']) => { setCreateMenu(null); expandWorkspace(workspace.workspaceId); props.onSwitch(workspace.workspaceId); terminals.create(workspace, kind); };
        return <>
          <button type="button" role="menuitem" autoFocus onClick={() => { setCreateMenu(null); expandWorkspace(workspace.workspaceId); props.onCreate(workspace.workspaceId); }}>
            <span className="rail-create-icon"><MessageSquare /></span><span><strong>会话</strong><small>由 Multivac 管控的对话与执行</small></span>
          </button>
          <hr />
          <h4>终端 · 外部程序，不受管控</h4>
          <button type="button" role="menuitem" onClick={() => pick('blank')}><TerminalBadge preset={{ kind: 'blank' }} /><span><strong>空白终端</strong><small>登录 shell</small></span></button>
          <button type="button" role="menuitem" onClick={() => pick('claude')}><TerminalBadge preset={{ kind: 'claude', argv: [] }} /><span><strong>Claude Code</strong><small>运行 claude</small></span></button>
          <button type="button" role="menuitem" onClick={() => pick('codex')}><TerminalBadge preset={{ kind: 'codex', argv: [] }} /><span><strong>Codex</strong><small>运行 codex</small></span></button>
          <button type="button" role="menuitem" onClick={() => pick('antigravity')}><TerminalBadge preset={{ kind: 'antigravity', argv: [] }} /><span><strong>Antigravity</strong><small>运行 agy</small></span></button>
          <button type="button" role="menuitem" onClick={() => pick('custom')}><span className="rail-create-icon"><Command /></span><span><strong>自定义命令…</strong><small>可保存为常用命令</small></span></button>
        </>;
      })()}
    </div>, document.body)}
    {terminalMenu && createPortal(<div ref={terminalMenuRef} className="rail-menu" role="menu" aria-label={`终端操作：${terminalMenu.terminal.title}`} style={{ top: terminalMenu.top, left: terminalMenu.left }} onKeyDown={(event) => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); terminalMenu.trigger.focus(); setTerminalMenu(null); }
    }}>
      {terminalMenu.workspaceId === props.workspaceId && Array.from({ length: props.parallelCount }, (_, slot) => <button type="button" role="menuitem" key={slot} onClick={() => { props.onAssignTerminal(terminalMenu.terminal.terminalId, slot); setTerminalMenu(null); }}><Columns2 />放进第 {slot + 1} 栏</button>)}
      <button type="button" role="menuitem" autoFocus onClick={() => { setEditing(`${terminalMenu.workspaceId}:terminal:${terminalMenu.terminal.terminalId}`); setTitle(terminalMenu.terminal.title); setTerminalMenu(null); }}><Pencil />改名</button>
      <button type="button" role="menuitem" onClick={() => { const { terminal, workspaceId, trigger } = terminalMenu; trigger.focus(); setTerminalMenu(null); closeTerminal(terminal, workspaceId); }}><X />关闭终端</button>
    </div>, document.body)}
    {creatingProject && <NewProjectCard onCreated={(created) => { setCreatingProject(false); props.onSwitch(created.workspace.workspaceId); }} onCancel={() => setCreatingProject(false)} fallbackFocus={() => projectTrigger.current} />}
  </aside>;
}
