import { terminalWorkspaceId, type TerminalPreset } from '@multivac/contracts';
import { Search, X, ListTodo, type LucideIcon } from 'lucide-react';
import { useTerminals } from '../features/terminals/terminals-provider.js';
import { PRESET_LABELS, TerminalBadge } from '../features/terminals/terminal-presentation.js';
import { useTasks } from '../features/tasks/tasks-provider.js';
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { useWorkspaceSessions, useWorkspaces } from '../features/workspace/workspace-sessions-provider.js';
import { SessionStatusBadge } from '../features/assistant/session-status-badge.js';
import type { WorkspaceViewReport } from '../features/assistant/current-view.js';
import { focusableWithin, wrapFocusIndex } from '../components/focus-trap.js';
import { captureFocusReturn, restoreFocusReturn } from '../components/focus-return.js';
import { MANAGEMENT_NAV, type ManagementPageId } from './management-nav.js';
import { CommandPalette, PaletteFooter } from './command-palette.js';
import { recentJumpItems, searchJumpItems } from './jump-search.js';

/**
 * 会话与终端条目与工作区侧栏保持同一风格：左侧不放图标，终端以等宽标题与右侧预设徽标区分；
 * 当前所在项以标题后的浅色“当前”标明，不占右侧位置。管理页面与任务仍以图标区分类别。
 */
interface JumpItem {
  id: string; label: string; hint: string; detail: string; group: string; groupId: string; current: boolean; activity?: number;
  icon?: LucideIcon; keywords?: readonly string[]; sessionId?: string; preset?: TerminalPreset; run: () => void;
}
const PAGE_KEYWORDS: Record<ManagementPageId, string[]> = { skills: ['Skill', '技能', '能力'],
  reading: ['书架', '书伴', '读书', 'reading'],
  notes: ['笔记', 'Markdown', '梳理助手', 'notes'],
  daily: ['日常'],
  inbox: ['请求', '授权', '澄清', '验收', '恢复'],
  schedules: ['定时', '安排', '提醒', 'schedule'],
  runs: ['运行', '执行', '进程', 'runs'],
  usage: ['统计', '用量', 'token', '缓存', 'usage'],
  notifications: ['通知渠道', '微信', '提醒', '投递'],
  tasks: ['任务', '待办', '看板', '列表', 'task', 'todo'],
  archive: ['归档', '恢复', '会话'], projects: ['目录', '项目'], agents: ['智能体', '执行配置', '指令', 'agent'], models: ['API Key', '模型', '协议', '推理'], preferences: ['最近', '偏好', '临时目录', '笔记密码'],
};

export function QuickSwitcher({ management, page, view, onSession, onTerminal, onPage, onClose, onTask }: {
  management: boolean; page: ManagementPageId; view: WorkspaceViewReport | null;
  onSession: (workspaceId: string, sessionId: string) => void;
  /** 在所属工作区打开终端。 */
  onTerminal?: (workspaceId: string, terminalId: string) => void;
  onPage: (id: ManagementPageId) => void; onClose: () => void;
  onTask?: (id: string) => void;
}) {
  const { tasks, store, selected } = useTasks();
  useEffect(() => { store?.ensure(); }, [store]);
  const { sessions, ensureLoaded } = useWorkspaceSessions();
  const { workspaces, ensureLoaded: loadWorkspaces } = useWorkspaces();
  const [loadError, setLoadError] = useState('');
  useEffect(() => {
    if (!management) Promise.all([ensureLoaded(), loadWorkspaces()]).catch((cause) => setLoadError(cause instanceof Error ? cause.message : '会话读取失败。'));
  }, [management, ensureLoaded, loadWorkspaces]);
  const groups = [...(workspaces ?? [])].sort((a, b) => Number(b.workspaceId === view?.workspaceId) - Number(a.workspaceId === view?.workspaceId));
  // 任务会话与侧栏一致不单独列出，经任务条目进入任务详情再打开。
  const items: JumpItem[] = management ? MANAGEMENT_NAV.flatMap((group) => group.pages.map((item) => ({
    id: item.id, label: item.label, hint: group.label, detail: group.label, group: group.label, groupId: group.id, icon: item.icon,
    current: page === item.id, keywords: PAGE_KEYWORDS[item.id], run: () => onPage(item.id),
  }))) : groups.flatMap((group) => (sessions ?? []).filter((session) => session.workspaceId === group.workspaceId && session.archivedAt === null && !session.taskId).slice().reverse().map((session) => {
    return {
      id: session.sessionId, sessionId: session.sessionId, label: session.title, hint: group.name,
      detail: '', group: group.name, groupId: group.workspaceId,
      activity: Date.parse(session.lastActivityAt ?? session.createdAt),
      current: view?.scene?.focusedSessionId === session.sessionId, keywords: ['工作会话', group.name],
      run: () => onSession(session.workspaceId, session.sessionId),
    };
  }));
  // 未关闭的工作区终端与会话一起列出，可按 claude、codex、终端搜索；Multivac 不读取终端内容。
  const { terminals } = useTerminals();
  const terminalItems: JumpItem[] = management || !onTerminal ? [] : groups.flatMap((group) => terminals
    .filter((terminal) => terminalWorkspaceId(terminal) === group.workspaceId && !terminal.closedAt)
    .map((terminal) => ({
      id: `terminal:${terminal.terminalId}`, label: terminal.title, hint: group.name, detail: '', preset: terminal.preset,
      group: group.name, groupId: group.workspaceId, activity: Date.parse(terminal.lastActivityAt),
      current: view?.workspaceId === group.workspaceId && view.terminalId === terminal.terminalId,
      keywords: ['终端', PRESET_LABELS[terminal.preset.kind], terminal.preset.kind, group.name],
      run: () => onTerminal(group.workspaceId, terminal.terminalId),
    })));
  const taskItems: JumpItem[] = onTask ? tasks.map((task) => ({ id: `task:${task.taskId}`, label: task.title, hint: '任务', detail: task.reason, group: '任务', groupId: 'tasks', current: management && page === 'tasks' && selected === task.taskId, icon: ListTodo, keywords: ['任务', task.goal], run: () => onTask(task.taskId) })) : [];
  return <QuickPalette items={[...items, ...terminalItems, ...taskItems]} recent={management ? [] : recentJumpItems([...items, ...terminalItems])} title={management ? '跳到页面' : '跳到会话'} scope={management ? '管理' : '工作区'} error={loadError} onClose={onClose} />;
}

function Highlight({ text, query }: { text: string; query: string }) {
  const term = query.trim().split(/\s+/u)[0] ?? '';
  const at = term ? text.toLowerCase().indexOf(term.toLowerCase()) : -1;
  return at < 0 ? text : <>{text.slice(0, at)}<mark>{text.slice(at, at + term.length)}</mark>{text.slice(at + term.length)}</>;
}

function QuickPalette({ items, recent, title, scope, error, onClose }: { items: JumpItem[]; recent: JumpItem[]; title: string; scope: string; error: string; onClose: () => void }) {
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<string | null>(null);
  const [previousFocus] = useState(() => captureFocusReturn());
  const inputRef = useRef<HTMLInputElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const listId = useId();
  const recentIds = new Set(recent.map((item) => item.id));
  const shown = query.trim() ? searchJumpItems(items, query) : [
    ...recent.map((item) => ({ ...item, group: '最近会话', groupId: 'quick-recent', detail: [item.hint, item.detail].filter(Boolean).join(' · ') })),
    ...items.filter((item) => !recentIds.has(item.id)),
  ];
  const index = Math.max(0, shown.findIndex((item) => item.id === selected));
  function restoreFocus() { restoreFocusReturn(previousFocus); }
  function close() { restoreFocus(); onClose(); }
  function pick(item: JumpItem) { close(); item.run(); }
  useLayoutEffect(() => { inputRef.current?.focus(); }, []);
  useEffect(() => { listRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' }); }, [index, query]);

  const keyRef = useRef<(event: KeyboardEvent) => void>(() => undefined);
  keyRef.current = (event) => {
    event.stopPropagation();
    if (!dialogRef.current?.contains(document.activeElement)) inputRef.current?.focus();
    if (event.key === 'Escape') { event.preventDefault(); close(); }
    else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (shown.length) setSelected(shown[(index + (event.key === 'ArrowDown' ? 1 : -1) + shown.length) % shown.length]!.id);
    } else if (event.key === 'Enter' && !event.isComposing) {
      event.preventDefault(); if (shown[index]) pick(shown[index]!);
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
    <div className="palette-search"><Search aria-hidden="true" /><input ref={inputRef} role="combobox" aria-label={`搜索${scope === '管理' ? '页面' : '会话'}`} aria-expanded="true" aria-controls={listId} aria-activedescendant={shown[index] ? `${listId}-${shown[index]!.id}` : undefined} placeholder={scope === '管理' ? '搜索页面或任务…' : '搜索会话、终端或任务…'} value={query} onChange={(event) => { setQuery(event.target.value); setSelected(null); }} />
      {query && <button type="button" className="icon-button" aria-label="清空搜索" onClick={() => { setQuery(''); setSelected(null); inputRef.current?.focus(); }}><X /></button>}<span className="palette-scope">{scope}</span>
    </div>
    {shown.length ? <ul className="palette-list" ref={listRef} id={listId} role="listbox" aria-label={title}>
      {shown.map((item, position) => {
        const Icon = item.icon;
        return <li key={item.id} role="presentation">
          {!query.trim() && item.groupId !== shown[position - 1]?.groupId && <div className="palette-group"><span>{item.group}</span></div>}
          <button type="button" role="option" id={`${listId}-${item.id}`} className={`palette-item${position === index ? ' selected' : ''}`} aria-selected={position === index} onMouseEnter={() => setSelected(item.id)} onClick={() => pick(item)}>
            {Icon && <span className="palette-icon"><Icon /></span>}<span className="palette-text"><span className="palette-title"><strong className={item.preset ? 'palette-terminal-title' : undefined}><Highlight text={item.label} query={query} /></strong>{item.current && <em className="palette-current">当前</em>}</span>{(query.trim() ? item.hint : item.detail) && <small><Highlight text={query.trim() ? item.hint : item.detail} query={query} /></small>}</span>
            <span className="palette-meta">{item.sessionId && <SessionStatusBadge sessionId={item.sessionId} />}{item.preset && <TerminalBadge preset={item.preset} />}</span>
          </button>
        </li>;
      })}
    </ul> : <div className="palette-empty"><Search /><strong>{error || (query.trim() ? `没有匹配“${query.trim()}”的结果` : '暂无可跳转会话')}</strong></div>}
    <PaletteFooter />
  </CommandPalette>;
}
