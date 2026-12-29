import { Tooltip } from '../components/tooltip.js';
import { getWorkspaceScene } from '../data/workspace-api.js';
import { getPreferences } from '../data/preferences-api.js';
import { AssistantApiError } from '../data/assistant-api.js';
import { NavigationHistory, type Direction, type Destination } from './navigation-history.js';
import { useHistoryInput } from './history-input.js';
import { rememberedTerminalSelections } from '../features/terminals/terminal-selection.js';
import { useTerminals } from '../features/terminals/terminals-provider.js';
import { DailyQuote } from './daily-quote.js';
import { InboxDrawer, InboxView, MobileInboxView } from '../features/tasks/inbox-view.js';
import { InboxButton } from '../features/tasks/inbox-button.js';
import { useTaskRequests } from '../features/tasks/task-requests-provider.js';
import { FocusCycleButton } from '../features/focus-cycle/focus-cycle-button.js';
import { RunIndicator } from '../features/runs/run-indicator.js';
import { CapabilitiesPage } from '../features/mcp/capabilities-page.js';
import { Pin } from 'lucide-react';
import { MultivacIcon } from '../components/multivac-icon.js';
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Check } from 'typebox/value';
import {
  CurrentViewSnapshotSchema,
  RECENT_WORKSPACE_ID,
  DEFAULT_WORKSPACE_ID,
  type AssistantQuote,
  type CurrentViewSnapshot,
  type ManagementSelection,
  type Project,
  type WindowNavigationTarget,
  type WorkspaceSession,
} from '@multivac/contracts';
import { useAssistantSession } from '../features/assistant/assistant-session.js';
import { AssistantView } from '../features/assistant/assistant-view.js';
import { CurrentViewContext, currentViewSnapshot, type WorkspaceViewReport } from '../features/assistant/current-view.js';
import {
  projectFocus,
  workspaceSessionFocus,
  type MultivacFocus,
} from '../features/assistant/multivac-focus.js';
import {
  MULTIVAC_SIDEBAR_SHORTCUT,
  MultivacSidebar,
  SIDEBAR_FORCE_OVERLAY_QUERY,
  forgetLegacySidebarState,
  rememberSidebarDock,
  rememberedSidebarDock,
  type SidebarDock,
} from '../features/assistant/multivac-sidebar.js';
import { sidebarCollapsesWhenWorking } from '../features/assistant/sidebar-collapse.js';
import { ObjectLinkProvider } from '../features/assistant/object-links.js';
import { pendingAuthorizations } from '../features/assistant/tool-authorizations.js';
import { useConfirm } from '../components/confirm-card.js';
import { captureFocusReturn, restoreFocusReturn, type FocusReturn } from '../components/focus-return.js';
import { ModelSettingsPage } from '../features/models/model-settings-page.js';
import { AgentsPage } from '../features/agents/agents-page.js';
import { PreferencesPage } from '../features/preferences/preferences-page.js';
import { NotificationChannelsPage } from '../features/notifications/notification-channels-page.js';
import { UsagePage, type StatisticsTab } from '../features/usage/usage-page.js';
import { bookLocation, terminalWorkspaceId, type BookReference, type ManagementPageIdValue, type ReadingMessageSource } from '@multivac/contracts';
import { ProjectsPage, type ProjectSettingsRequest } from '../features/projects/projects-page.js';
import { ArchivePage, type ArchivePageRequest } from '../features/archive/archive-page.js';
import { windowId } from '../data/window-id.js';
import { useWorkbenchEvents } from '../features/workbench/workbench-sync-provider.js';
import { navigationToFollow } from '../features/workbench/workbench-sync.js';
import { WorkspaceShell, type WorkspaceOpenRequest, type WorkspaceTarget } from '../features/workspace/workspace-shell.js';
import { rememberedWorkspaceId } from '../features/workspace/workspaces.js';
import { DesktopOnlyNotice } from './desktop-only-notice.js';
import { ManagementNav, ManagementPageFrame } from './management-layout.js';
import { DEFAULT_MANAGEMENT_PAGE, MANAGEMENT_PAGES, recordManagementPageVisit, resolveManagementPage, type ManagementPageId } from './management-nav.js';
import { TaskPanel, type TaskPanelFocus } from '../features/tasks/task-panel.js';
import { useTasks } from '../features/tasks/tasks-provider.js';
import { useWorkspaceStores } from '../features/workspace/workspace-sessions-provider.js';
import { useMediaQuery, useNarrowViewport } from './narrow-viewport.js';
import { MobileNavigation, useMobileKeyboard, type MobileTab } from './mobile-navigation.js';
import { MobileSettingsView } from './mobile-settings.js';
import { QuickSwitcher } from './quick-switcher.js';
import { PanelSwitcher } from './panel-switcher.js';
import { shellOwnsEscape, shellShortcut, type ShellPanel, type ShellShortcut } from './shell-shortcuts.js';
import { MOD_KEY, ShortcutHelp } from './shortcut-help.js';
import { useWorkStarted } from './work-started.js';
import { rememberedTaskSessionId } from '../features/tasks/task-session-view.js';
import { DailyApp } from '../features/daily/daily-app.js';

const AnalysisApp = lazy(() => import('../features/analysis/analysis-app.js').then(module => ({ default: module.AnalysisApp })));
const WhiteboardApp = lazy(() => import('../features/whiteboard/whiteboard-app.js'));
const NotesApp = lazy(() => import('../features/notes/notes-app.js').then(module => ({ default: module.NotesApp })));
const ReadingApp = lazy(() => import('../features/reading/reading-app.js').then(module => ({ default: module.ReadingApp })));
const APP_PAGE_FALLBACK = <p className="loading-reveal" role="status">正在加载…</p>;

type AppMode = 'work' | 'management';
/** 管理之外的两个工作面：Multivac 首页与工作区，二者都保持挂载。 */
type WorkSurface = 'assistant' | 'workspace';

const MANAGEMENT_NAV_STORAGE_KEY = 'multivac.management-nav.open.v1';

function rememberedManagementNavOpen(): boolean {
  try { return localStorage.getItem(MANAGEMENT_NAV_STORAGE_KEY) !== 'closed'; }
  catch { return true; }
}

export function App() {
  const taskState = useTasks();
  const inbox = useTaskRequests();
  const [inboxOpen, setInboxOpen] = useState(false);
  const [mobileSettingsOpen, setMobileSettingsOpen] = useState(false);
  const [inboxSelected, setInboxSelected] = useState<string | null>(null);
  const [inboxDetail, setInboxDetail] = useState(false);
  const inboxScroll = useRef<Record<string, number>>({});
  const inboxChoices = useRef<Record<string, string>>({});
  const [navigationError, setNavigationError] = useState('');
  const [taskPanelFocus, setTaskPanelFocus] = useState<TaskPanelFocus | null>(null);
  const workspaceStores = useWorkspaceStores();
  const [mode, setMode] = useState<AppMode>('work');
  // 进入管理时回到上次所在的页面，首次进入打开默认页。
  const [currentPage, setCurrentPage] = useState<ManagementPageId>(DEFAULT_MANAGEMENT_PAGE);
  // 管理页首次打开后保持挂载，切换页面或离开管理不丢失页面内状态。
  const [openedPages, setOpenedPages] = useState<ReadonlySet<ManagementPageId>>(() => new Set());
  const [readingRequest, setReadingRequest] = useState<{ id: number; bookId: string; sessionId?: string; position?: import('@multivac/contracts').BookPosition; version?: string } | null>(null);
  const [readingFocus, setReadingFocus] = useState<{ title: string; reference: BookReference; discussionId: string | null } | null>(null);
  const [statistics, setStatistics] = useState<{ tab: StatisticsTab; todayRequest: number }>({ tab: 'time', todayRequest: 0 });
  const managementPageRef = useRef<HTMLElement>(null);
  const managementShellRef = useRef<HTMLDivElement>(null);
  const [skillsDirty, setSkillsDirty] = useState(false);
  const [skillsBusy, setSkillsBusy] = useState(false);
  const [skillsDiscard, setSkillsDiscard] = useState(0);
  const [modelSettingsDirty, setModelSettingsDirty] = useState(false);
  const [modelSettingsBusy, setModelSettingsBusy] = useState(false);
  const [modelSettingsDiscardSignal, setModelSettingsDiscardSignal] = useState(0);
  const [workSurface, setWorkSurface] = useState<WorkSurface>(() => rememberedTaskSessionId() || rememberedTerminalSelections().has(rememberedWorkspaceId()) ? 'workspace' : 'assistant');
  const [workspaceOpened, setWorkspaceOpened] = useState(() => !!(rememberedTaskSessionId() || rememberedTerminalSelections().has(rememberedWorkspaceId())));
  const workspaceSurfaceRef = useRef<HTMLDivElement>(null);
  // Multivac 侧栏只有一个展开状态：工作区与管理共用，切换面板时侧栏不跳。每次打开页面都从收起开始。
  const [sidebarOpen, setSidebarOpen] = useState(false);
  // 侧栏首次叫出时才挂载，之后收起、切换面板都只隐藏：会话呈现不重建，阅读位置与焦点记忆都在。
  const [sidebarMounted, setSidebarMounted] = useState(false);
  const [sidebarDock, setSidebarDock] = useState<SidebarDock>(rememberedSidebarDock);
  const [sidebarFocusRequest, setSidebarFocusRequest] = useState(0);
  // 叫出侧栏前的焦点：在工作区里收起时还给它。
  const sidebarReturnFocusRef = useRef<FocusReturn | null>(null);
  // 交给 Multivac 的引用；id 递增表示一次新的交接。
  const [handoff, setHandoff] = useState<{ id: number; quote: AssistantQuote } | null>(null);
  // 各面板正在看的对象：工作区的焦点会话、归档页与项目页选中的对象，分别作为当前视图与侧栏的上下文。
  const [workspaceFocus, setWorkspaceFocus] = useState<{ sessionId: string; title: string } | null>(null);
  const [selectedSession, setSelectedSession] = useState<WorkspaceSession | null>(null);
  const [projectNoticeHost, setProjectNoticeHost] = useState<HTMLElement | null>(null);
  const [selectedProject, setSelectedProject] = useState<Project | null>(null);
  // 工作区视图报告的当前工作区与界面呈现的现场；向 Multivac 发送消息时作为当前视图带上。
  const [workspaceView, setWorkspaceView] = useState<WorkspaceViewReport | null>(null);
  const railToggleRef = useRef<(() => void) | null>(null);
  // 工作区显示时由工作区视图填入：快速跳转的「重置当前会话」经此走与标题栏菜单相同的流程。
  const workspaceResetRef = useRef<((sessionId: string) => void) | null>(null);
  const [railVisible, setRailVisible] = useState(false);
  // 顶栏中工作区上下文（归属项目面包屑）与布局控件的位置：工作区视图显示时放入，其他界面为空。
  const [workspaceContextSlot, setWorkspaceContextSlot] = useState<HTMLDivElement | null>(null);
  const [workspaceLayoutSlot, setWorkspaceLayoutSlot] = useState<HTMLDivElement | null>(null);
  const [managementNavOpen, setManagementNavOpen] = useState(rememberedManagementNavOpen);
  const [managementNavPeek, setManagementNavPeek] = useState<'closed' | 'hover' | 'unpinned'>('closed');
  const peekCloseTimer = useRef<number | null>(null);
  const [quickSwitcherOpen, setQuickSwitcherOpen] = useState(false);
  const terminals = useTerminals();
  const [panelSwitcherOpen, setPanelSwitcherOpen] = useState(false);
  // 预读成功后才切换工作面；请求号匹配的视图到达回执才提交历史。
  const [workspaceOpenRequest, setWorkspaceOpenRequest] = useState<WorkspaceOpenRequest | null>(null);
  const [history] = useState(() => new NavigationHistory(workSurface === 'assistant'
    ? { kind: 'home' } : { kind: 'workspace', id: rememberedWorkspaceId() }));
  const arrival = useRef<{ id: number; resolve: (arrived: boolean) => void } | null>(null);
  const onOpenResult = useCallback((id: number, arrived: boolean) => {
    if (arrival.current?.id !== id) return;
    if (arrived) {
      setWorkSurface('workspace');
      setMode('work');
    }
    arrival.current.resolve(arrived);
    arrival.current = null;
    setWorkspaceOpenRequest(null);
  }, []);
  const [, refreshHistory] = useState(0);
  // 从工作区切换菜单“项目设置”打开的项目；id 递增表示一次新的打开。
  const [projectSettingsRequest, setProjectSettingsRequest] = useState<ProjectSettingsRequest | null>(null);
  // Multivac 打开归档页时要选中的会话；id 递增表示一次新的打开。
  const [archivePageRequest, setArchivePageRequest] = useState<ArchivePageRequest | null>(null);
  const confirm = useConfirm();
  const global = useAssistantSession()?.session;
  const managementMode = mode === 'management';
  // 窄屏只保留 Multivac 首页：工作区与管理改为“请在桌面使用”的提示，外壳快捷键不响应。
  // 提示只替换呈现，工作区、管理页与侧栏仍保持挂载（隐藏），回到宽屏时现场原样。
  const narrow = useNarrowViewport();
  const historyEdge = useHistoryInput(!narrow, MOD_KEY === '⌘', step => !!history.target(step), moveHistory);
  const sidebarMustFloat = useMediaQuery(SIDEBAR_FORCE_OVERLAY_QUERY);
  const shellRef = useRef<HTMLDivElement>(null);
  useMobileKeyboard(shellRef, narrow);
  const mobileSettings = narrow && mobileSettingsOpen;
  const mobileInbox = narrow && inboxOpen && !mobileSettings;
  const narrowDaily = managementMode && currentPage === 'daily';
  const narrowReading = managementMode && currentPage === 'reading';
  const showManagement = managementMode && (!narrow || narrowDaily || narrowReading);
  const managementNavVisible = showManagement && !narrow && managementNavOpen;
  const managementNavPeeking = showManagement && !narrow && !managementNavOpen && managementNavPeek !== 'closed';
  const clearPeekClose = useCallback(() => {
    if (peekCloseTimer.current !== null) {
      window.clearTimeout(peekCloseTimer.current);
      peekCloseTimer.current = null;
    }
  }, []);
  const openPeek = useCallback(() => {
    clearPeekClose();
    setManagementNavPeek('hover');
  }, [clearPeekClose]);
  const scheduleClosePeek = useCallback(() => {
    clearPeekClose();
    peekCloseTimer.current = window.setTimeout(() => {
      peekCloseTimer.current = null;
      setManagementNavPeek('closed');
    }, 160);
  }, [clearPeekClose]);
  const toggleManagementNav = useCallback(() => {
    clearPeekClose();
    setManagementNavPeek('closed');
    setManagementNavOpen((value) => !value);
  }, [clearPeekClose]);
  const unpinManagementNav = useCallback(() => {
    clearPeekClose();
    setManagementNavOpen(false);
    setManagementNavPeek('unpinned');
  }, [clearPeekClose]);
  useEffect(() => clearPeekClose, [clearPeekClose]);
  useEffect(() => {
    if (!showManagement || narrow || managementNavOpen) {
      clearPeekClose();
      setManagementNavPeek('closed');
    }
  }, [showManagement, narrow, managementNavOpen, clearPeekClose]);
  useEffect(() => {
    try { localStorage.setItem(MANAGEMENT_NAV_STORAGE_KEY, managementNavOpen ? 'open' : 'closed'); }
    catch { /* 本机存储禁用时仍可使用。 */ }
  }, [managementNavOpen]);
  useEffect(() => {
    if (!showManagement || narrow) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || [...document.querySelectorAll('[aria-modal="true"]')].some((node) => node.checkVisibility())) return;
      if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'b') {
        event.preventDefault();
        toggleManagementNav();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [showManagement, narrow, toggleManagementNav]);
  const desktopOnly = narrow && (managementMode || workSurface === 'workspace') && !narrowDaily && !narrowReading;
  const assistantVisible = !managementMode && workSurface === 'assistant';
  const mobileTab: MobileTab | null = mobileSettings
    ? 'settings'
    : mobileInbox
      ? 'inbox'
      : narrowDaily
        ? 'daily'
        : assistantVisible
          ? 'conversation'
          : null;
  const workspaceVisible = !managementMode && workSurface === 'workspace' && !narrow;
  const viewingTask = workspaceVisible && !!workspaceStores.sessions.snapshot()?.find(session => session.sessionId === workspaceFocus?.sessionId)?.taskId;
  /** 当前所在的面板：管理叠在进入前的面板之上时算“管理”。 */
  const currentPanel: ShellPanel = managementMode ? 'management' : workSurface;
  // Multivac 侧栏能在工作区与管理中叫出；首页本身就是 Multivac 对话，窄屏只保留首页。
  const canToggleSidebar = !narrow && (managementMode || workSurface === 'workspace');
  const sidebarVisible = !narrow && sidebarOpen && (workspaceVisible || showManagement);
  // 并排时挤压当前页面（管理页随之收窄内边距），浮层时覆盖在页面右侧、页面排版不变；
  // 窗口放不下并排时一律浮层，记住的选择保持不变。
  const effectiveSidebarDock: SidebarDock = sidebarMustFloat ? 'overlay' : sidebarDock;
  const sidebarPushes = sidebarVisible && effectiveSidebarDock === 'push';
  // 侧栏收起时 Multivac 在等授权：顶栏给出提示，点它叫出侧栏就地处理（首页本身就显示授权卡）。
  const awaitingAuthorization = global !== undefined && pendingAuthorizations(global.authorizations).length > 0;
  const showAuthorizationAttention = awaitingAuthorization && canToggleSidebar && !sidebarVisible;
  /** 侧栏正在看的对象：工作区的焦点会话，管理中项目页选中的对象；其他页面没有。 */
  const sidebarContext: MultivacFocus | null = workspaceVisible
    ? workspaceSessionFocus(workspaceFocus)
    : showManagement && currentPage === 'projects' ? projectFocus(selectedProject)
    : showManagement && currentPage === 'tasks' && taskState.selected ? { ref: { kind: 'task', taskId: taskState.selected }, label: `任务「${taskState.tasks.find((task) => task.taskId === taskState.selected)?.title ?? taskState.selected}」` } : null;
  /** 正显示的会话：首页或侧栏中的 Multivac，以及工作区的焦点会话。 */
  const visibleSessionIds = [
    ...(assistantVisible || sidebarVisible ? ['global-coordinator'] : []),
    ...(workspaceVisible && workspaceFocus ? [workspaceFocus.sessionId] : []),
  ];
  const activeReadingFocus = showManagement && currentPage === 'reading' ? readingFocus : null;

  /**
   * 本窗口的当前视图（发送时读取一次）：面板、窄屏、当前工作区与各栏、管理页与选中对象。
   * 快照不符合契约（例如本机记住的工作区 id 已损坏）时不带，服务端如实说明拿不到，而不是让消息发不出去。
   */
  const currentViewRef = useRef<CurrentViewSnapshot | null>(null);
  const view = currentViewSnapshot({
    panel: managementMode ? 'management' : workSurface === 'workspace' ? 'workspace' : 'home',
    narrow,
    workspace: workspaceView,
    rememberedWorkspaceId: rememberedWorkspaceId(),
    managementPage: currentPage,
    selectedSessionId: selectedSession?.sessionId ?? null,
    selectedProjectId: selectedProject?.projectId ?? null,
    selectedTaskId: taskState.selected,
  });
  currentViewRef.current = Check(CurrentViewSnapshotSchema, view) ? view : null;
  if (currentViewRef.current && activeReadingFocus) currentViewRef.current = { ...currentViewRef.current, reading: { bookId: activeReadingFocus.reference.bookId, version: activeReadingFocus.reference.version, start: activeReadingFocus.reference.start, end: activeReadingFocus.reference.end, discussionId: activeReadingFocus.discussionId } };
  const readCurrentView = useCallback(() => currentViewRef.current, []);

  useEffect(() => {
    forgetLegacySidebarState();
  }, []);

  useLayoutEffect(() => {
    if (showManagement) managementPageRef.current?.focus({ preventScroll: true });
  }, [showManagement, currentPage]);

  useEffect(() => {
    if (showManagement) recordManagementPageVisit(currentPage);
  }, [showManagement, currentPage]);

  // 外壳快捷键：⌘G / Ctrl+G 打开面板跳转，⌘J / Ctrl+J 在工作区与管理中叫出或收起 Multivac 侧栏。
  // 模态层（确认卡、对话框、面板跳转本身）打开时按键只属于该层；首页不拦截 ⌘J，留给浏览器。
  const shortcutRef = useRef<(shortcut: ShellShortcut) => boolean>(() => false);
  shortcutRef.current = (shortcut) => {
    if (narrow) return false;
    if (shortcut === 'quick-switcher') {
      setPanelSwitcherOpen(false); setQuickSwitcherOpen(true); return true;
    }
    if (shortcut === 'panel-switcher') {
      setQuickSwitcherOpen(false); setPanelSwitcherOpen(true);
      return true;
    }
    if (!canToggleSidebar) return false;
    toggleSidebar();
    return true;
  };
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const shortcut = shellShortcut(event);
      if (!shortcut || event.defaultPrevented || document.querySelector('[aria-modal="true"]')) return;
      if (shortcutRef.current(shortcut)) event.preventDefault();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  // 工作区与管理中的 Esc：侧栏开着时先收起侧栏；在管理中再按一次回到进入管理前的面板（经过离开确认）。
  // 弹层、确认卡、输入框与菜单里的 Esc 只作用于自身，判定见 shellOwnsEscape。
  const escapeRef = useRef<() => boolean>(() => false);
  escapeRef.current = () => {
    if (sidebarVisible) collapseSidebar();
    else if (showManagement) void leaveManagement();
    else return false;
    return true;
  };
  useEffect(() => {
    if (!showManagement && !workspaceVisible) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (shellOwnsEscape(event) && escapeRef.current()) event.preventDefault();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [showManagement, workspaceVisible]);

  // 开始干活即收起：用户在工作区或管理页里点进、Tab 进输入框或编辑器时，如果 Multivac 已处理完、
  // 侧栏里也没有未发出的草稿或引用，侧栏随之收起；还在处理或有未发出的内容时保持展开，不打断用户。
  // 点选、滚动、查看都不收，“正在看…”跟着选中的对象变，方便接着说“这个”。
  useWorkStarted(
    () => [workspaceVisible ? workspaceSurfaceRef.current : null, showManagement ? managementShellRef.current : null],
    () => {
      if (sidebarVisible && global && sidebarCollapsesWhenWorking(global)) setSidebarOpen(false);
    },
  );

  /** 展开侧栏；记下展开前的焦点，在工作区里收起时还给它。 */
  function openSidebar(): void {
    const focused = document.activeElement;
    sidebarReturnFocusRef.current = focused instanceof HTMLElement && !focused.closest('.multivac-sidebar')
      ? captureFocusReturn(focused)
      : null;
    setSidebarMounted(true);
    setSidebarOpen(true);
  }

  /** 明确叫出侧栏（⌘J、“?”菜单、顶栏的授权提示）：展开并把焦点交给侧栏输入区，工作区与管理相同。 */
  function summonSidebar(): void {
    openSidebar();
    setSidebarFocusRequest((current) => current + 1);
  }

  /**
   * 收起侧栏。焦点在侧栏里（收起按钮、侧栏里按 ⌘J 或 Esc）时交还给当前面板，不随侧栏隐藏落到页面根上：
   * 管理中交给当前管理页；工作区里还给叫出侧栏前的位置，它已不在时交给工作区。
   */
  function collapseSidebar(): void {
    const focusInSidebar = document.activeElement?.closest('.multivac-sidebar');
    setSidebarOpen(false);
    if (!focusInSidebar) return;
    if (showManagement) {
      managementPageRef.current?.focus({ preventScroll: true });
      return;
    }
    const previous = sidebarReturnFocusRef.current;
    const surface = workspaceSurfaceRef.current;
    if (previous && surface?.contains(previous.element) && restoreFocusReturn(previous)) return;
    surface?.focus({ preventScroll: true });
  }

  /** 叫出或收起 Multivac 侧栏（⌘J 与“?”菜单）；只在工作区与管理中可用。 */
  function toggleSidebar(): void {
    if (!canToggleSidebar) return;
    if (sidebarVisible) collapseSidebar();
    else summonSidebar();
  }

  /** 交给 Multivac：展开侧栏，把引用写入侧栏输入区并聚焦；当前会话保持原样。 */
  function handToMultivac(quote: AssistantQuote): void {
    if (narrow) void goHome();
    else openSidebar();
    setHandoff((current) => ({ id: (current?.id ?? 0) + 1, quote }));
  }

  /** 切换并排 / 浮层：只记在本机，刷新后保持。 */
  function changeSidebarDock(dock: SidebarDock): void {
    rememberSidebarDock(dock);
    setSidebarDock(dock);
  }

  /** 新一次进入 Inbox 时收起已处理回执；保留仍在列表中的待处理项。 */
  function clearResolvedInboxSelection(): void {
    if (!inbox.visiblePending.some(value => value.id === inboxSelected)) {
      setInboxSelected(null);
      setInboxDetail(false);
    }
  }

  function openInboxDrawer(): void {
    clearResolvedInboxSelection();
    setQuickSwitcherOpen(false);
    setPanelSwitcherOpen(false);
    setMobileSettingsOpen(false);
    setInboxOpen(true);
  }

  /** 进入管理并打开指定页面；已在管理中时只切换页面。 */
  async function openManagementPage(page: ManagementPageIdValue, inboxItemId?: string | null): Promise<void> {
    if (page === 'inbox' && narrow) {
      openInboxDrawer();
      if (inboxItemId !== undefined) { setInboxSelected(inboxItemId); setInboxDetail(inboxItemId !== null); }
      return;
    }
    await navigate({ kind: 'management', id: resolveManagementPage(page) }, { page, inboxItemId });
  }

  function showPage(page: ManagementPageIdValue, inboxItemId?: string | null) {
    // 来源指定了通知时保留该选择；普通导航仍收起旧回执，抽屉展开保留原位现场。
    if (page === 'inbox') {
      if (inboxItemId !== undefined) { setInboxSelected(inboxItemId); setInboxDetail(inboxItemId !== null); }
      else if (!inboxOpen) clearResolvedInboxSelection();
    }
    // 运行与定时安排已并入任务页：旧入口落到任务页并把视线带到对应区域。
    if (page === 'runs' || page === 'schedules') {
      const target = page === 'runs' ? 'running' : 'schedules';
      setTaskPanelFocus((current) => ({ id: (current?.id ?? 0) + 1, target }));
    } else setTaskPanelFocus(null);
    // 兼容旧页面状态及历史回执；未知页回到注册表默认页，避免空白容器。
    const resolved = resolveManagementPage(page);
    setOpenedPages((current) => current.has(resolved) ? current : new Set(current).add(resolved));
    setCurrentPage(resolved);
    setMode('management');
    if (narrow) {
      setInboxOpen(false);
      setMobileSettingsOpen(false);
    }
  }

  /** 打开设置 · 项目并选中指定项目（默认工作区不属于项目时为 null，保留页面上的选择）；deleted 时直接显示已删除项目。 */
  function openProjectSettings(projectId: string | null, deleted = false): void {
    void navigate({ kind: 'management', id: 'projects' }, {
      select: () => setProjectSettingsRequest(current => ({ id: (current?.id ?? 0) + 1, projectId, deleted })),
    });
  }

  /** 从专注循环直达今日统计；离开当前页仍经确认，取消时不改页签。 */
  function openTodayTime(): void {
    const select = () => setStatistics(({ todayRequest }) => ({ tab: 'time', todayRequest: todayRequest + 1 }));
    // 已在统计页时导航会按同一目标忽略，直接切换。
    if (showManagement && currentPage === 'usage') { select(); managementPageRef.current?.focus({ preventScroll: true }); }
    else void navigate({ kind: 'management', id: 'usage' }, { select });
  }

  /** 离开管理，回到进入前的工作面；模型页有未保存的更改时先经确认卡确认，放弃后丢弃草稿。返回是否已离开。 */
  async function allowManagementChange(): Promise<boolean> {
    if (modelSettingsBusy || skillsBusy) return false;
    if (modelSettingsDirty || skillsDirty) {
      const discard = await confirm({
        title: '放弃未保存的更改？',
        description: '当前有未保存的更改，离开后这些更改会丢失。',
        tone: 'danger',
        confirmLabel: '放弃并离开',
        cancelLabel: '继续编辑',
      });
      if (!discard) return false;
      setSkillsDiscard(current => current + 1);
      setSkillsDirty(false);
      setModelSettingsDiscardSignal((current) => current + 1);
    }
    setModelSettingsDirty(false);
    return true;
  }

  const guard = useRef(allowManagementChange);
  guard.current = allowManagementChange;

  async function workspaceAvailable(id: string) {
    const listed = await workspaceStores.workspaces.ensureLoaded();
    return id === RECENT_WORKSPACE_ID ? (await getPreferences()).recentDays !== 0 : listed.some(item => item.workspaceId === id);
  }

  async function navigate(destination: Destination, options: {
    workspace?: Omit<WorkspaceTarget, 'workspaceId'>;
    page?: ManagementPageIdValue;
    inboxItemId?: string | null | undefined;
    select?: () => void | Promise<void>;
  } = {}): Promise<boolean> {
    try {
      return await history.navigate(destination, async (target, request) => {
        const leaving = managementMode && (target.kind !== 'management' || target.id !== currentPage);
        const allow = async () => request.lock() && (!leaving || await guard.current());
        if (target.kind === 'workspace') {
          const id = target.id;
          const [available] = await Promise.all([
            workspaceAvailable(id), workspaceStores.sessions.ensureLoaded(),
          ]);
          if (!request.current()) return 'cancelled';
          const missing = () => {
            setNavigationError('工作区已不存在。');
            return 'missing' as const;
          };
          if (!available) return missing();
          let prepared: import('@multivac/contracts').WorkspaceScene;
          try { prepared = await getWorkspaceScene(id); }
          catch (error) {
            if (request.current() && error instanceof AssistantApiError && error.status === 404) return missing();
            throw error;
          }
          if (prepared.workspaceId !== id) throw new Error('读取的工作区不匹配，请重试。');
          const task = workspaceView?.workspaceId === id ? workspaceView.taskSession : null;
          const restoreTask = task && workspaceStores.sessions.snapshot()?.some(item => item.sessionId === task.sessionId && !item.archivedAt);
          const focus = options.workspace ?? { sessionId: restoreTask ? task.sessionId : null, layout: 'keep' };
          const validateFocus = () => {
            if (focus.sessionId && !workspaceStores.sessions.snapshot()?.some(item => item.sessionId === focus.sessionId && !item.archivedAt)) {
              throw new Error('会话不存在或已归档。');
            }
          };
          validateFocus();
          if (!await allow()) return 'cancelled';
          validateFocus();
          const arrived = await new Promise<boolean>(resolve => {
            arrival.current = { id: request.id, resolve };
            setWorkspaceOpened(true);
            setWorkspaceOpenRequest({ ...focus, workspaceId: id, prepared, id: request.id });
          });
          if (!arrived) throw new Error('会话不存在或已归档。');
        } else {
          if (!await allow()) return 'cancelled';
          if (target.kind === 'management') {
            await options.select?.();
            showPage(options.page ?? target.id, options.inboxItemId);
          } else {
            setMode('work');
            setWorkSurface('assistant');
            if (narrow) { setInboxOpen(false); setMobileSettingsOpen(false); }
          }
        }
        setNavigationError('');
        return 'arrived';
      });
    } catch (error) {
      setNavigationError(error instanceof Error ? error.message : '页面打开失败，请重试。');
      return false;
    } finally {
      refreshHistory(value => value + 1);
    }
  }

  function moveHistory(step: Direction) { return navigate(step); }

  function goHome() { return navigate({ kind: 'home' }); }

  function resumeWorkspace() {
    const id = workspaceView?.workspaceId ?? rememberedWorkspaceId();
    return navigate(async () => ({ kind: 'workspace', id: await workspaceAvailable(id) ? id : DEFAULT_WORKSPACE_ID }));
  }

  function leaveManagement() { return workSurface === 'assistant' ? goHome() : resumeWorkspace(); }

  function goToPanel(panel: ShellPanel) {
    setPanelSwitcherOpen(false);
    if (panel === currentPanel) return;
    if (panel === 'management') void openManagementPage(currentPage);
    else if (panel === 'assistant') void goHome();
    else void resumeWorkspace();
  }

  function enterWorkspace({ workspaceId, ...workspace }: WorkspaceTarget) {
    return navigate({ kind: 'workspace', id: workspaceId }, { workspace });
  }

  /** 在工作区打开会话：切到会话所在的工作区并聚焦这个会话。 */
  function openSessionInWorkspace(session: { sessionId: string; workspaceId: string }): Promise<boolean> {
    return enterWorkspace({ workspaceId: session.workspaceId, sessionId: session.sessionId, layout: 'focus' });
  }

  async function openTask(taskId: string): Promise<void> {
    await navigate({ kind: 'management', id: 'tasks' }, { select: async () => { await taskState.store?.open(taskId); } });
  }
  async function openTaskSession(sessionId: string): Promise<void> {
    await navigate(async () => {
      await workspaceStores.sessions.ensureLoaded();
      const session = workspaceStores.sessions.snapshot()?.find(item => item.sessionId === sessionId);
      if (!session || session.archivedAt) throw new Error('执行会话不存在或已归档，请从归档页核对。');
      return { kind: 'workspace', id: session.workspaceId };
    }, { workspace: { sessionId, layout: 'focus' } });
  }

  /** 只知道终端 ID 时先查它属于哪个工作区，再切过去并聚焦这个终端。 */
  async function openTerminal(terminalId: string): Promise<void> {
    const terminal = terminals.terminals.find(item => item.terminalId === terminalId);
    if (!terminal) {
      setNavigationError('没有找到这个终端，列表已刷新，请重试。');
      void terminals.refresh();
      return;
    }
    const workspaceId = terminalWorkspaceId(terminal);
    if (await enterWorkspace({ workspaceId, sessionId: null, layout: 'keep' })) terminals.reveal(workspaceId, terminalId, null);
  }

  /** 切到某个工作区（对话中的工作区链接、回执上的“切到工作区”）：现场不变，与工作区切换菜单相同。 */
  async function openWorkspace(workspaceId: string): Promise<void> {
    await enterWorkspace({ workspaceId, sessionId: null, layout: 'keep' });
  }

  /** 打开管理中的某一页并选中对象（归档页的会话、项目页的项目）。 */
  function openManagementWithSelection(page: ManagementPageIdValue, selection: ManagementSelection): void {
    if (selection?.kind === 'book') {
      void navigate({ kind: 'management', id: 'reading' }, {
        select: () => setReadingRequest(r => ({ id: (r?.id ?? 0) + 1, bookId: selection.bookId, ...(selection.position ? { position: selection.position } : {}), ...(selection.version ? { version: selection.version } : {}) })),
      });
      return;
    }
    if (selection?.kind === 'task') { void openTask(selection.taskId); return; }
    if (selection?.kind === 'project') {
      openProjectSettings(selection.projectId);
      return;
    }
    if (selection?.kind === 'session') {
      const { sessionId } = selection;
      void navigate({ kind: 'management', id: resolveManagementPage(page) }, {
        select: () => setArchivePageRequest(current => ({ id: (current?.id ?? 0) + 1, sessionId })),
      });
      return;
    }
    openManagementPage(page);
  }

  /**
   * Multivac 应用户明确要求切换界面（只推给发起对话的本窗口）：与用户自己切换走同一条路径。
   * 现场（栏位、并排数、视图）已由服务端保存并随推送应用，这里只切换面板、工作区与管理页。
   * 窗口本来就在工作区面板时焦点不动（与别处改动现场一致，焦点通常在侧栏输入区）；从首页或管理切过来时，
   * 原来的焦点随面板隐藏，输入焦点交给切换后的当前会话（与“在工作区打开”一致）。窄屏时不切换。
   */
  function followNavigation(target: WindowNavigationTarget): void {
    if (target.kind === 'management') {
      openManagementWithSelection(target.page, target.selection);
      return;
    }
    if (target.kind === 'terminal') {
      // 终端占用栏位只在本窗口生效：切到所属项目后，由工作区放进指定的栏或单独查看。
      void enterWorkspace({ workspaceId: target.workspaceId, sessionId: null, layout: 'keep' })
        .then(arrived => arrived && terminals.reveal(target.workspaceId, target.terminalId, target.slot === null ? null : target.slot - 1));
      return;
    }
    void enterWorkspace({
      workspaceId: target.workspaceId,
      sessionId: workspaceVisible ? null : target.sessionId,
      layout: 'keep',
    });
  }
  useWorkbenchEvents((event) => {
    const target = navigationToFollow(event, { windowId: windowId(), narrow });
    if (target) followNavigation(target);
  });

  /**
   * 各管理页的内容；页头与挂载方式由 ManagementPageFrame 统一提供。
   * 新增页面在注册表登记后，在这里补上对应内容（类型保证不会遗漏）。
   * 归档页与项目页把选中的对象报告给外壳，作为发送时的当前视图。
   */
  const managementPageContent: Record<ManagementPageId, ReactNode> = {
    daily: <DailyApp active={showManagement && currentPage === 'daily' && !mobileInbox && !mobileSettings} onOpenTask={id => void openTask(id)}
      onOpenLinkedSession={(sessionId, archived) => archived
        ? openManagementWithSelection('archive', { kind: 'session', sessionId }) : void openTaskSession(sessionId)}
      onOpenTerminal={terminalId => void openTerminal(terminalId)}
      onOpenSession={session => {
        workspaceStores.sessions.upsert(session);
        return enterWorkspace({ workspaceId: session.workspaceId, sessionId: session.sessionId, layout: 'focus', draftCursorAtEnd: true });
      }} />,
    analysis: (
      <Suspense fallback={APP_PAGE_FALLBACK}>
        <AnalysisApp active={showManagement && currentPage === 'analysis'} />
      </Suspense>
    ),
    whiteboard: (
      <Suspense fallback={APP_PAGE_FALLBACK}>
        <WhiteboardApp active={showManagement && currentPage === 'whiteboard'} onShortcut={shortcut => shortcutRef.current(shortcut)} />
      </Suspense>
    ),
    notes: (
      <Suspense fallback={APP_PAGE_FALLBACK}>
        <NotesApp active={showManagement && currentPage === 'notes'} />
      </Suspense>
    ),
    reading: (
      <Suspense fallback={APP_PAGE_FALLBACK}>
        <ReadingApp onManageModels={() => void openManagementPage('models')} active={showManagement && currentPage === 'reading'} request={readingRequest} onReport={setReadingFocus} onHandover={handToMultivac} />
      </Suspense>
    ),
    inbox: <InboxView active={showManagement && currentPage === 'inbox' && !inboxOpen} selected={inboxSelected} onSelect={setInboxSelected} detailOpen={true} onDetail={setInboxDetail} scroll={inboxScroll} choices={inboxChoices} onClose={() => void openManagementPage('tasks')} onSource={(item) => { if (item.sessionId === 'global-coordinator') void goHome(); else if (item.sessionId) void openTaskSession(item.sessionId); }} />,
    skills: <CapabilitiesPage active={showManagement && currentPage === 'skills'} onDirtyChange={setSkillsDirty} onBusyChange={setSkillsBusy} discardSignal={skillsDiscard} onOpenSession={(id) => { if (id === 'global-coordinator') void goHome(); else void openTaskSession(id); }} />,
    tasks: <TaskPanel active={showManagement && currentPage === 'tasks'} focus={taskPanelFocus} onOpenSession={(id) => { if (id === 'global-coordinator') void goHome(); else void openTaskSession(id); }} onInbox={(notificationId) => { void openManagementPage('inbox', notificationId); }} />,
    archive: (
      <ArchivePage
        active={showManagement && currentPage === 'archive'}
        request={archivePageRequest}
        onOpenInWorkspace={(session) => void openSessionInWorkspace(session)}
        onOpenDeletedProjects={() => openProjectSettings(null, true)}
        onSelectionChange={setSelectedSession}
      />
    ),
    projects: (
      <ProjectsPage
        noticeHost={projectNoticeHost}
        active={showManagement && currentPage === 'projects'}
        request={projectSettingsRequest}
        onOpenSession={(session) => void openSessionInWorkspace(session)}
        onOpenTask={(id) => void openTask(id)}
        onOpenTerminal={(id) => void openTerminal(id)}
        onSelectionChange={setSelectedProject}
      />
    ),
    agents: (
      <AgentsPage
        active={showManagement && currentPage === 'agents'}
        onManageModels={() => void openManagementPage('models')}
      />
    ),
    models: (
      <ModelSettingsPage
        onDirtyChange={setModelSettingsDirty}
        onBusyChange={setModelSettingsBusy}
        discardSignal={modelSettingsDiscardSignal}
        active={showManagement && currentPage === 'models'}
      />
    ),
    preferences: <PreferencesPage active={showManagement && currentPage === 'preferences'} />,
    notifications: <NotificationChannelsPage active={showManagement && currentPage === 'notifications'} />,
    usage: <UsagePage active={showManagement && currentPage === 'usage'} tab={statistics.tab} todayRequest={statistics.todayRequest}
      onTabChange={(tab) => setStatistics((current) => ({ ...current, tab }))} timeAllowed={inbox.store?.readsClock ?? false} />,
  };

  return (
    <CurrentViewContext.Provider value={readCurrentView}>
      <ObjectLinkProvider
        openAssistant={goHome}
        openSession={openSessionInWorkspace}
        openProject={openProjectSettings}
        openWorkspace={openWorkspace}
        openManagementPage={openManagementPage}
        openInbox={async (id) => { await inbox.store?.refreshInbox(); setInboxSelected(id); setInboxDetail(true); setInboxOpen(true); }}
        openTask={openTask}
        openBook={(bookId, reference) => openManagementWithSelection('reading', {
          kind: 'book', bookId, ...(reference ? { position: bookLocation(reference).position, version: reference.version } : {}),
        })}
      >
        <div ref={shellRef} className={`app-shell ${showManagement ? 'management-mode' : 'work-mode'}${showManagement && !managementNavVisible ? ' management-nav-collapsed' : ''}${narrow ? ' narrow' : ''}`}>
          <span ref={historyEdge} aria-hidden="true" className="history-edge" />
          {/* 顶栏：桌面端保留 Logo、每日一句与操作；窄屏隐藏全局顶栏，直接呈现内容。 */}
          {!narrow && (
            <header className="shell-header">
              <div className="shell-brand-group">
                <Tooltip content="回到 Multivac">
                  <button
                    type="button"
                    className="logo-area"
                    data-shell-navigation
                    onClick={() => void goHome()}
                    aria-label="回到 Multivac"
                    disabled={managementMode && modelSettingsBusy}
                  >
                    <MultivacIcon aria-hidden="true" />
                    <span className="logo-copy">
                      <strong>Multivac</strong>
                    </span>
                  </button>
                </Tooltip>
                <div ref={setWorkspaceContextSlot} className="shell-context-slot" />
              </div>

              <DailyQuote />

              <div className="shell-actions">
                <div ref={setWorkspaceLayoutSlot} className="shell-layout-slot" />
                <RunIndicator onViewRuns={() => void openManagementPage('runs')} onOpenTask={(id) => void openTask(id)} onOpenSession={(id) => { if (id === 'global-coordinator') void goHome(); else void openTaskSession(id); }} />
                <FocusCycleButton onOpenTime={openTodayTime} />
                <InboxButton open={inboxOpen} inboxVisible={inboxOpen || (showManagement && currentPage === 'inbox')} visibleSessionIds={visibleSessionIds} onClick={openInboxDrawer} />
                {navigationError && <span role="alert" className="shell-navigation-error">{navigationError}</span>}
                {showAuthorizationAttention && (
                  <>
                    <Tooltip content="Multivac 等待你的授权：打开侧栏处理" shortcut={MULTIVAC_SIDEBAR_SHORTCUT.hint}>
                      <button
                        type="button"
                        className="shell-attention"
                        aria-label="Multivac 等待你的授权，打开侧栏处理"
                        onClick={summonSidebar}
                      >
                        <span className="shell-attention-dot" aria-hidden="true" />
                        <span>等待你的授权</span>
                      </button>
                    </Tooltip>
                    <span className="shell-divider" aria-hidden="true" />
                  </>
                )}
                {!showAuthorizationAttention && <span className="shell-divider" aria-hidden="true" />}
                <ShortcutHelp
                  sidebarOpen={sidebarVisible}
                  canToggleSidebar={canToggleSidebar}
                  onToggleSidebar={toggleSidebar}
                  onOpenPanelSwitcher={() => shortcutRef.current('panel-switcher')}
                  canQuickJump onQuickJump={() => shortcutRef.current('quick-switcher')}
                  canToggleRail={(workspaceVisible && !viewingTask) || (showManagement && !narrow)}
                  railVisible={showManagement ? managementNavVisible : railVisible}
                  railKind={showManagement ? 'management' : 'workspace'}
                  onToggleRail={() => { if (showManagement) toggleManagementNav(); else railToggleRef.current?.(); }}
                />
              </div>
            </header>
          )}

          <div className="shell-body" style={mobileInbox || mobileSettings ? { display: 'none' } : undefined}>
            {managementNavVisible && (
              <div className="management-sidebar-wrap">
                <ManagementNav current={currentPage} onNavigate={openManagementPage} />
                <div className="management-sidebar-footer">
                  <Tooltip content="取消固定管理侧栏" shortcut={`${MOD_KEY}B`} side="right">
                    <button
                      type="button"
                      className="icon-button management-sidebar-pin pinned"
                      aria-label="收起管理侧栏"
                      aria-pressed="true"
                      onClick={unpinManagementNav}
                    >
                      <Pin aria-hidden="true" />
                    </button>
                  </Tooltip>
                </div>
                <Tooltip content="点击收起管理侧栏" shortcut={`${MOD_KEY}B`} side="right">
                  <button
                    type="button"
                    className="management-sidebar-divider"
                    aria-label="收起管理侧栏"
                    onClick={toggleManagementNav}
                  />
                </Tooltip>
              </div>
            )}

            <div className="shell-content">
              {showManagement && !narrow && !managementNavVisible && (
                <>
                  <div className="management-nav-edge" aria-hidden="true" onMouseEnter={openPeek} />
                  {managementNavPeeking && (
                    <div
                      className={`management-sidebar-wrap overlay${managementNavPeek === 'hover' ? ' animated' : ''}`}
                      onMouseEnter={clearPeekClose}
                      onMouseLeave={scheduleClosePeek}
                    >
                      <ManagementNav
                        current={currentPage}
                        onNavigate={(page) => {
                          clearPeekClose();
                          setManagementNavPeek('closed');
                          void openManagementPage(page);
                        }}
                      />
                      <div className="management-sidebar-footer">
                        <Tooltip content="固定管理侧栏" shortcut={`${MOD_KEY}B`} side="right">
                          <button
                            type="button"
                            className="icon-button management-sidebar-pin"
                            aria-label="固定管理侧栏"
                            aria-pressed="false"
                            onClick={toggleManagementNav}
                          >
                            <Pin aria-hidden="true" />
                          </button>
                        </Tooltip>
                      </div>
                      <Tooltip content="点击固定管理侧栏" shortcut={`${MOD_KEY}B`} side="right">
                        <button
                          type="button"
                          className="management-sidebar-divider"
                          aria-label="固定管理侧栏"
                          onClick={toggleManagementNav}
                        />
                      </Tooltip>
                    </div>
                  )}
                </>
              )}
              {desktopOnly && (
                <DesktopOnlyNotice
                  ref={managementMode && currentPage === 'projects' ? setProjectNoticeHost : null}
                  surface={managementMode ? '管理' : '工作区'}
                  onGoHome={() => void goHome()}
                  goHomeDisabled={managementMode && modelSettingsBusy}
                />
              )}

              <div className="work-surface" hidden={!assistantVisible}>
                <AssistantView
                  incomingQuote={narrow ? handoff : null}
                  onIncomingQuoteHandled={() => setHandoff(null)}
                  active={assistantVisible && !mobileInbox && !mobileSettings}
                  focusOnActivate={!narrow}
                  mobileTaskPrompts={narrow}
                  onManageModels={() => openManagementPage('models')}
                />
              </div>

              {/* 工作区首次进入后保持挂载：来回切换不重建会话，也不丢草稿、阅读位置与焦点。 */}
              {workspaceOpened && (
                <div
                  ref={workspaceSurfaceRef}
                  className="work-surface"
                  hidden={!workspaceVisible}
                  tabIndex={-1}
                >
                  <WorkspaceShell
                    active={workspaceVisible}
                    railToggleRef={railToggleRef} onRailVisibleChange={setRailVisible}
                    resetRef={workspaceResetRef}
                    contextSlot={workspaceContextSlot}
                    layoutSlot={workspaceLayoutSlot}
                    onManageModels={() => openManagementPage('models')}
                    openRequest={workspaceOpenRequest}
                    onNavigate={enterWorkspace}
                    onOpenResult={onOpenResult}
                    onFocusChange={setWorkspaceFocus}
                    onHandToMultivac={handToMultivac}
                    onViewChange={setWorkspaceView}
                  />
                </div>
              )}

              <div
                ref={managementShellRef}
                className={`management-shell${sidebarPushes ? ' with-sidebar' : ''}`}
                hidden={!showManagement}
              >
                {MANAGEMENT_PAGES.filter((page) => openedPages.has(page.id)).map((page) => (
                  <ManagementPageFrame
                    key={page.id}
                    // 只有当前页接收焦点引用，进入管理或切换页面时由它接管焦点。
                    ref={page.id === currentPage ? managementPageRef : undefined}
                    page={page}
                    hidden={!showManagement || page.id !== currentPage}
                  >
                    {managementPageContent[page.id]}
                  </ManagementPageFrame>
                ))}
              </div>

              {/*
                Multivac 侧栏：工作区与管理共用同一个呈现实例，停靠在当前面板右侧；并排时挤压页面
                （管理页按自身可用宽度排版，工作区的并排栏不窄于 320px，放不下时工作区自己横向滚动），
                浮层时覆盖在页面右侧。首页本身就是 Multivac 对话，不显示侧栏。
              */}
              {sidebarMounted && (
                <MultivacSidebar
                  visible={sidebarVisible}
                  dock={effectiveSidebarDock}
                  dockLocked={sidebarMustFloat}
                  onDockChange={changeSidebarDock}
                  onCollapse={collapseSidebar}
                  onManageModels={() => openManagementPage('models')}
                  shortcut={MULTIVAC_SIDEBAR_SHORTCUT}
                  context={activeReadingFocus ? { ref: { kind: 'book', reference: activeReadingFocus.reference }, label: `书籍「${activeReadingFocus.title}」` } : sidebarContext}
                  incomingQuote={narrow ? null : handoff}
                  onIncomingQuoteHandled={() => setHandoff(null)}
                  focusRequest={sidebarFocusRequest}
                />
              )}
            </div>
          </div>

          {mobileInbox && <MobileInboxView active selected={inboxSelected} onSelect={setInboxSelected} detailOpen={inboxDetail} onDetail={setInboxDetail}
            scroll={inboxScroll} choices={inboxChoices} onClose={() => setInboxOpen(false)}
            onSource={(item) => { setInboxOpen(false); if (item.sessionId === 'global-coordinator') void goHome(); else if (item.sessionId) void openTaskSession(item.sessionId); }} />}
          {mobileSettings && <MobileSettingsView />}
          {narrow && (
            <MobileNavigation
              current={mobileTab}
              onConversation={() => {
                setMobileSettingsOpen(false);
                if (mobileInbox && assistantVisible) setInboxOpen(false);
                else void goHome();
              }}
              onDaily={() => {
                void openManagementPage('daily');
              }}
              onInbox={() => {
                setMobileSettingsOpen(false);
                if (!mobileInbox) openInboxDrawer();
              }}
              onSettings={() => {
                setInboxOpen(false);
                setMobileSettingsOpen(true);
              }}
            />
          )}
          {!narrow && <InboxDrawer onExpand={() => { setInboxOpen(false); void openManagementPage('inbox'); }} open={inboxOpen} active={inboxOpen} selected={inboxSelected} onSelect={setInboxSelected} detailOpen={inboxDetail} onDetail={setInboxDetail} scroll={inboxScroll} choices={inboxChoices} onClose={() => setInboxOpen(false)} onSource={(item) => { setInboxOpen(false); if (item.sessionId === 'global-coordinator') void goHome(); else if (item.sessionId) void openTaskSession(item.sessionId); }} />}
          {quickSwitcherOpen && !narrow && (
            <QuickSwitcher panel={currentPanel} page={currentPage} view={workspaceView}
              onTask={(id) => void openTask(id)}
              onResetSession={(sessionId) => workspaceResetRef.current?.(sessionId)}
              onSession={(workspaceId, sessionId) => void enterWorkspace({ workspaceId, sessionId, layout: 'navigate' })}
              onTerminal={(workspaceId, terminalId) => void enterWorkspace({ workspaceId, sessionId: null, layout: 'keep' }).then(arrived => arrived && terminals.select(workspaceId, { terminalId }))}
              onClose={() => setQuickSwitcherOpen(false)} />
          )}
          {panelSwitcherOpen && !narrow && (
            <PanelSwitcher
              back={history.target(-1)} forward={history.target(1)} onMove={moveHistory}
              current={currentPanel}
              currentPage={currentPage}
              onPick={(panel) => void goToPanel(panel)}
              onPickPage={(page) => void openManagementPage(page)}
              onClose={() => setPanelSwitcherOpen(false)}
            />
          )}
        </div>
      </ObjectLinkProvider>
    </CurrentViewContext.Provider>
  );
}
