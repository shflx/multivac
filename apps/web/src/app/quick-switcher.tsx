import { DEFAULT_WORKSPACE_ID, RECENT_WORKSPACE_ID, normalizeWorkspaceSessionTitle, WORKSPACE_SESSION_TITLE_MAX_LENGTH, terminalWorkspaceId, type ProjectTerminal, type Workspace, type WorkspaceSession } from '@multivac/contracts';
import { Plus, RotateCcw, Search, X, ListTodo, type LucideIcon } from 'lucide-react';
import { useTerminals } from '../features/terminals/terminals-provider.js';
import { PRESET_LABELS, railStatus, TerminalActivityBadge, TerminalBadge } from '../features/terminals/terminal-presentation.js';
import { useFocusQuiet } from '../features/tasks/task-requests-provider.js';
import { useTasks } from '../features/tasks/tasks-provider.js';
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { newCommandId } from '../data/command-id.js';
import { createWorkspaceSession } from '../data/workspace-api.js';
import { CreationDialog } from '../features/workspace/workspace-view.js';
import { rememberedWorkspaceId } from '../features/workspace/workspaces.js';
import { useWorkspaceSessions, useWorkspaces } from '../features/workspace/workspace-sessions-provider.js';
import { SessionStatusBadge } from '../features/assistant/session-status-badge.js';
import { useSessionResetAvailability } from '../features/workspace/session-reset.js';
import type { WorkspaceViewReport } from '../features/assistant/current-view.js';
import { focusableWithin, wrapFocusIndex } from '../components/focus-trap.js';
import { captureFocusReturn, restoreFocusReturn } from '../components/focus-return.js';
import { Tooltip } from '../components/tooltip.js';
import { type ManagementPageId } from './management-nav.js';
import { type ShellPanel } from './shell-shortcuts.js';
import { CommandPalette, PaletteFooter } from './command-palette.js';
import { recentJumpItems, searchJumpItems } from './jump-search.js';

/**
 * 全局快速跳转（⌘K）：在任意视图中搜索会话、终端与任务。
 * 会话与终端条目与工作区侧栏保持同一风格：左侧不放图标，终端以等宽标题与右侧预设徽标区分；
 * 当前所在项以标题后的浅色“当前”标明，不占右侧位置。任务仍以图标区分类别。
 */
interface JumpItem {
  id: string; label: string; hint: string; detail: string; group: string; groupId: string; current: boolean; activity?: number;
  progressHint?: string; icon?: LucideIcon; keywords?: readonly string[]; session?: WorkspaceSession; terminal?: ProjectTerminal; run: () => void;
  /** 命令不可用的原因：条目置灰并写明原因，回车不执行。 */
  disabledReason?: string;
}

export function QuickSwitcher({ panel, page, view, onSession, onTerminal, onClose, onTask, onResetSession }: {
  panel: ShellPanel; page: ManagementPageId; view: WorkspaceViewReport | null;
  onSession: (workspaceId: string, sessionId: string) => void;
  /** 在所属工作区打开终端。 */
  onTerminal?: (workspaceId: string, terminalId: string) => void;
  onClose: () => void;
  onTask?: (id: string) => void;
  /** 重置工作区中的当前会话：经工作区打开确认卡。 */
  onResetSession?: (sessionId: string) => void;
}) {
  const { tasks, store, selected } = useTasks();
  useEffect(() => { store?.ensure(); }, [store]);
  const { sessions, ensureLoaded, upsert } = useWorkspaceSessions();
  const { workspaces, ensureLoaded: loadWorkspaces } = useWorkspaces();
  const [loadError, setLoadError] = useState('');
  useEffect(() => {
    Promise.all([ensureLoaded(), loadWorkspaces()]).catch((cause) => setLoadError(cause instanceof Error ? cause.message : '会话读取失败。'));
  }, [ensureLoaded, loadWorkspaces]);
  const groups = [...(workspaces ?? [])].sort((a, b) => Number(b.workspaceId === view?.workspaceId) - Number(a.workspaceId === view?.workspaceId));
  // 任务会话与侧栏一致不单独列出，经任务条目进入任务详情再打开。
  const items: JumpItem[] = groups.flatMap((group) => (sessions ?? []).filter((session) => session.workspaceId === group.workspaceId && session.archivedAt === null && !session.taskId).slice().reverse().map((session) => {
    return {
      id: session.sessionId, session, label: session.title, hint: group.name,
      detail: '', group: group.name, groupId: group.workspaceId,
      ...(session.progressHint ? { progressHint: session.progressHint } : {}),
      activity: Date.parse(session.lastActivityAt ?? session.createdAt),
      current: panel === 'workspace' && view?.scene?.focusedSessionId === session.sessionId, keywords: ['工作会话', group.name],
      run: () => onSession(session.workspaceId, session.sessionId),
    };
  }));
  // 未关闭的工作区终端与会话一起列出，可按 claude、codex、终端搜索；Multivac 不读取终端内容。
  const { terminals } = useTerminals();
  const terminalItems: JumpItem[] = !onTerminal ? [] : groups.flatMap((group) => terminals
    .filter((terminal) => terminalWorkspaceId(terminal) === group.workspaceId && !terminal.closedAt)
    .map((terminal) => ({
      id: `terminal:${terminal.terminalId}`, label: terminal.title, hint: group.name, detail: '', terminal,
      group: group.name, groupId: group.workspaceId, activity: Date.parse(terminal.lastActivityAt),
      current: panel === 'workspace' && view?.workspaceId === group.workspaceId && view.terminalId === terminal.terminalId,
      keywords: ['终端', PRESET_LABELS[terminal.preset.kind], terminal.preset.kind, ...(terminal.preset.kind === 'antigravity' ? ['agy'] : []), group.name],
      run: () => onTerminal(group.workspaceId, terminal.terminalId),
    })));
  const taskItems: JumpItem[] = onTask ? tasks.map((task) => ({
    id: `task:${task.taskId}`, label: task.title, hint: '任务', detail: task.reason, group: '任务', groupId: 'tasks',
    current: panel === 'management' && page === 'tasks' && selected === task.taskId, icon: ListTodo,
    keywords: ['任务', task.goal], run: () => onTask(task.taskId),
  })) : [];
  // 命令只在输入关键词时出现，避免 ⌘K 后直接回车误触；目标是工作区中当前聚焦的会话（终端为当前对象时没有目标）。
  const focusedId = panel === 'workspace' && view?.scene && !view.terminalId ? view.scene.focusedSessionId : null;
  const current = (focusedId && sessions?.find((session) => session.sessionId === focusedId)) || null;
  const reset = useSessionResetAvailability(current, panel === 'assistant' ? '全局 Multivac 不能重置。' : '先在工作区中选中一个工作会话。');
  const commands: JumpItem[] = onResetSession ? [{
    id: 'command:reset-session', label: '重置当前会话', hint: '命令', detail: current ? `「${current.title}」` : '', group: '命令', groupId: 'commands',
    current: false, icon: RotateCcw, keywords: ['重置', '重新开始', '新会话', '清空历史', 'reset', 'clear'],
    ...(reset.kind === 'unavailable' ? { disabledReason: reset.reason } : {}),
    run: () => { if (current) onResetSession(current.sessionId); },
  }] : [];
  const [naming, setNaming] = useState<Workspace | null>(null);
  const currentId = view?.workspaceId ?? rememberedWorkspaceId();
  const targetId = currentId === RECENT_WORKSPACE_ID ? DEFAULT_WORKSPACE_ID : currentId;
  const target = groups.find(group => group.workspaceId === targetId);
  function created(session: WorkspaceSession) {
    upsert(session);
    onClose();
    onSession(session.workspaceId, session.sessionId);
  }
  if (naming) return <CreationDialog workspaceId={naming.workspaceId} project={naming.project} onCancel={onClose} onCreated={created} />;
  const error = loadError || (!sessions || !workspaces ? '正在读取工作区…' : !target ? '无法确定新建目标，请先打开工作区。' : '');
  return <QuickPalette
    commands={commands} items={[...items, ...terminalItems, ...taskItems]} recent={recentJumpItems([...items, ...terminalItems])}
    title="快速跳转" scope="全局" error={error} target={target}
    onName={setNaming} onCreated={created} onClose={onClose}
  />;
}

function Highlight({ text, query }: { text: string; query: string }) {
  const term = query.trim().split(/\s+/u)[0] ?? '';
  const at = term ? text.toLowerCase().indexOf(term.toLowerCase()) : -1;
  return at < 0 ? text : <>{text.slice(0, at)}<mark>{text.slice(at, at + term.length)}</mark>{text.slice(at + term.length)}</>;
}

function QuickPalette({ items, commands, recent, title, scope, error, onClose, target, onName, onCreated }: {
  target: Workspace | undefined; onName: (workspace: Workspace) => void; onCreated: (session: WorkspaceSession) => void;
  items: JumpItem[]; commands: JumpItem[]; recent: JumpItem[]; title: string; scope: string; error: string; onClose: () => void }) {
  const quiet = useFocusQuiet();
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [failure, setFailure] = useState('');
  const attempt = useRef<{ title: string; workspaceId: string; id: string } | null>(null);
  const [previousFocus] = useState(() => captureFocusReturn());
  const inputRef = useRef<HTMLInputElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const listId = useId();
  const recentIds = new Set(recent.map((item) => item.id));
  const shown = query.trim() ? searchJumpItems([...commands, ...items], query) : [
    ...recent.map((item) => ({ ...item, group: '最近会话', groupId: 'quick-recent', detail: [item.hint, item.detail].filter(Boolean).join(' · ') })),
    ...items.filter((item) => !recentIds.has(item.id)),
  ];
  const name = normalizeWorkspaceSessionTitle(query);
  const unavailable = error || (query.trim() && !name ? `会话名称最多 ${WORKSPACE_SESSION_TITLE_MAX_LENGTH} 个字符。` : '');
  const createId = 'create/session';
  const canCreate = !unavailable && Boolean(target);
  // 有匹配项时列表专注展示跳转结果，新建入口位于搜索栏右侧（⌘↵）；无匹配项时在列表首位提供回车直建。
  const showCreateOption = canCreate && shown.length === 0;
  const ids = showCreateOption ? [createId] : shown.map(item => item.id);
  const selectedIndex = selected ? ids.indexOf(selected) : -1;
  const index = selectedIndex >= 0 ? selectedIndex : 0;
  const activeId = ids[index] ?? null;
  const creating = activeId === createId;
  function changeQuery(value: string) {
    setQuery(value);
    setSelected(null);
    setFailure('');
  }
  async function create() {
    if (!target || unavailable || submitting) return;
    if (!name) {
      restoreFocus();
      onName(target);
      return;
    }
    const { workspaceId } = target;
    if (attempt.current?.title !== name || attempt.current.workspaceId !== workspaceId) {
      attempt.current = { title: name, workspaceId, id: newCommandId() };
    }
    setSubmitting(true);
    setFailure('');
    try {
      const session = await createWorkspaceSession(attempt.current.id, name, { workspaceId });
      onCreated(session);
    } catch (cause) {
      setFailure(cause instanceof Error ? cause.message : '新建会话失败，请重试。');
      setSubmitting(false);
      inputRef.current?.focus();
    }
  }
  function restoreFocus() { restoreFocusReturn(previousFocus); }
  function close() { if (submitting) return; restoreFocus(); onClose(); }
  function pick(item: JumpItem) {
    if (submitting || item.disabledReason) return;
    close(); item.run();
  }
  useLayoutEffect(() => { inputRef.current?.focus(); }, []);
  useEffect(() => { listRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' }); }, [index, query]);

  const keyRef = useRef<(event: KeyboardEvent) => void>(() => undefined);
  keyRef.current = (event) => {
    event.stopPropagation();
    if (!dialogRef.current?.contains(document.activeElement)) inputRef.current?.focus();
    if (submitting) { event.preventDefault(); return; }
    if (document.activeElement?.closest('.palette-search button') && (event.key === 'Enter' || event.key === ' ')) return;
    if (event.key === 'Escape') { event.preventDefault(); close(); }
    else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (ids.length) setSelected(ids[(index + (event.key === 'ArrowDown' ? 1 : -1) + ids.length) % ids.length]!);
    } else if (event.key === 'Enter' && !event.isComposing) {
      event.preventDefault();
      if (canCreate && (creating || event.metaKey || event.ctrlKey)) void create();
      else {
        const activeItem = activeId ? shown.find(item => item.id === activeId) : undefined;
        if (activeItem) pick(activeItem);
      }
    } else if (event.key === 'Tab' && dialogRef.current) {
      const focusable = focusableWithin(dialogRef.current);
      const next = wrapFocusIndex(focusable.length, focusable.indexOf(document.activeElement as HTMLElement), event.shiftKey);
      if (next !== null) { event.preventDefault(); focusable[next]?.focus(); }
    } else if ((event.metaKey || event.ctrlKey) && ['g', 'j', 'b', 'k'].includes(event.key.toLowerCase())) event.preventDefault();
  };
  useEffect(() => {
    const keydown = (event: KeyboardEvent) => keyRef.current(event);
    window.addEventListener('keydown', keydown, true);
    return () => window.removeEventListener('keydown', keydown, true);
  }, []);
  return <CommandPalette title={title} onClose={close} dialogRef={dialogRef}>
    <div className="palette-search"><Search aria-hidden="true" /><input ref={inputRef} role="combobox" aria-label="搜索会话、终端或任务" aria-expanded="true" aria-controls={listId} aria-activedescendant={ids[index] ? `${listId}-${ids[index]}` : undefined} placeholder="搜索会话、终端或任务…" value={query} readOnly={submitting} onChange={(event) => changeQuery(event.target.value)} />
      {query && <button type="button" className="icon-button" aria-label="清空搜索" disabled={submitting} onClick={() => { changeQuery(''); inputRef.current?.focus(); }}><X /></button>}
      {canCreate && target ? (
        <Tooltip content={target.project ? `在项目「${target.name}」新建会话` : '在日常（默认工作区）新建会话'} shortcut="⌘↵">
          <button
            type="button"
            className="palette-create-trigger"
            disabled={submitting}
            aria-label={target.project ? `新建会话（项目「${target.name}」）` : '新建会话（日常）'}
            onClick={() => void create()}
          >
            {submitting ? '正在创建…' : '新会话'}
          </button>
        </Tooltip>
      ) : (
        <span className="palette-scope">{scope}</span>
      )}
    </div>
    <ul className="palette-list" ref={listRef} id={listId} role="listbox" aria-label={title}>
      {!shown.length && !unavailable && <li role="presentation" className="palette-group">{query.trim() ? '没有匹配的结果' : '暂无可跳转会话'}</li>}
      {showCreateOption && target && <li role="presentation">
        <button type="button" role="option" id={`${listId}-${createId}`} className={`palette-item${creating ? ' selected' : ''}`} aria-selected={creating} disabled={submitting} onMouseEnter={() => setSelected(createId)} onClick={() => void create()}>
          <span className="palette-icon"><Plus /></span>
          <span className="palette-text"><strong>{submitting ? '正在创建…' : name ? `新建会话「${name}」` : '新建会话'}</strong>
            <small>{target.project ? `项目「${target.name}」` : '日常（默认工作区）'}</small>
          </span>
        </button>
      </li>}
      {shown.map((item, position) => {
        const Icon = item.icon;
        const isSelected = item.id === activeId;
        // 命令始终写明作用对象（当前会话名称），不可用时原因占据右侧说明位置。
        const context = item.groupId === 'commands' || !query.trim() ? item.detail : item.hint;
        const note = item.disabledReason ?? item.progressHint;
        return <li key={item.id} role="presentation">
          {!query.trim() && item.groupId !== shown[position - 1]?.groupId && <div className="palette-group"><span>{item.group}</span></div>}
          <button type="button" role="option" id={`${listId}-${item.id}`} className={`palette-item${isSelected ? ' selected' : ''}${item.disabledReason ? ' disabled' : ''}`} aria-selected={isSelected} aria-disabled={item.disabledReason ? true : undefined} onMouseEnter={() => setSelected(item.id)} onClick={() => pick(item)}>
            {Icon && <span className="palette-icon"><Icon /></span>}
            <span className="palette-text">
              <span className="palette-title"><strong className={item.terminal ? 'palette-terminal-title' : undefined}><Highlight text={item.label} query={query} /></strong>{item.current && <em className="palette-current">当前</em>}</span>
              {context && <small className="palette-context"><Highlight text={context} query={query} /></small>}
              {note && <small className="palette-progress" title={note}>{note}</small>}
            </span>
            <span className="palette-meta">
              {item.session && <span className="palette-status-slot"><SessionStatusBadge session={item.session} /></span>}
              {item.terminal && <>
                <TerminalBadge preset={item.terminal.preset} />
                {railStatus(item.terminal) && <span className="rail-terminal-alert" title={railStatus(item.terminal)} aria-label={railStatus(item.terminal)} role="img" />}
                <span className="palette-status-slot">
                  {!quiet && <TerminalActivityBadge activity={item.terminal.agentActivity} />}
                  {!quiet && item.terminal.unread && item.terminal.agentActivity !== 'processing' && item.terminal.agentActivity !== 'waiting' && <span className="rail-terminal-dot" title="有新输出" aria-label="有新输出" />}
                </span>
              </>}
            </span>
          </button>
        </li>;
      })}
    </ul>
    {(failure || unavailable) && <div className="palette-foot" role="alert">{failure || unavailable}</div>}
    <PaletteFooter create={creating} canCreate={canCreate} />
  </CommandPalette>;
}
