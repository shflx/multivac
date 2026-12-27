import { useColumnDrag } from './use-column-drag.js';
import { columnTerminalId, isTerminalKey, presentColumns, projectSwap, terminalKey } from './workspace-columns.js';
import { lazy, Suspense } from 'react';
import { Tooltip } from '../../components/tooltip.js';
import { useTerminals } from '../terminals/terminals-provider.js';
const LazyTerminalView = lazy(() => import('../terminals/terminal-view.js').then(module => ({ default: module.TerminalView })));
import {
  Folder,
  LoaderCircle,
  Maximize,
  MessageSquare,
  MessageSquarePlus,
  Pin,
  Plus,
  RefreshCw,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type RefObject, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import {
  assignSlotInScene,
  DEFAULT_WORKSPACE_ID,
  RECENT_WORKSPACE_ID,
  DEFAULT_RECENT_DAYS,
  recentSessions,
  isRecentTerminal,
  DEFAULT_WORKSPACE_SCENE,
  focusSessionInScene,
  normalizeWorkspaceSessionTitle,
  replaceInSlots,
  resizeParallelInScene,
  resolvedScene,
  switchViewModeInScene,
  terminalWorkspaceId,
  WORKSPACE_PARALLEL_OPTIONS,
  WORKSPACE_SESSION_TITLE_MAX_LENGTH,
  type AssistantQuote,
  type SessionResetResult,
  type Workspace,
  type WorkspaceScene,
  type WorkspaceSceneState,
  type WorkspaceSession,
  type WorkspaceViewMode,
} from '@multivac/contracts';
import { newCommandId } from '../../data/command-id.js';
import { AssistantApiError } from '../../data/assistant-api.js';
import { windowId } from '../../data/window-id.js';
import {
  createWorkspaceSession,
  getWorkspaceScene,
  putWorkspaceScene,
  resetWorkspaceSession,
} from '../../data/workspace-api.js';
import { ConfirmCard, useConfirm } from '../../components/confirm-card.js';
import { confirmArchive, confirmReset } from './archive-confirm.js';
import { ConversationOrderContext } from '../assistant/assistant-view.js';
import { ConversationPanel } from './conversation-panel.js';
import { MoveToProjectCard } from './move-to-project-card.js';
import { moveResultText } from './move-to-project.js';
import { ResizablePanes } from './resizable-panes.js';
import { returnableParent, stackPath, type StackPlace } from './session-stack.js';
import { useWorkbenchEvents } from '../workbench/workbench-sync-provider.js';
import type { WorkspaceOpenRequest } from './workspace-shell.js';
import type { WorkspaceViewReport } from '../assistant/current-view.js';
import { rebaseSceneChanges, sceneEventAction } from '../workbench/workbench-sync.js';
import { useWorkspaces, useWorkspaceSessions } from './workspace-sessions-provider.js';
import { validProjectWorkspaceId, workspaceIsGone, workspaceName } from './workspaces.js';
import { usePreferences } from '../preferences/use-preferences.js';
import { MOD_KEY } from '../../app/shortcut-help.js';
import { WorkspaceBreadcrumb } from './workspace-breadcrumb.js';
import { railFallbackFocus, type WorkspaceRailController } from './workspace-rail.js';

/** 现场变化后延迟保存，拖动分隔线等连续操作只写一次。 */
const SCENE_SAVE_DELAY_MS = 300;

type ViewMode = WorkspaceViewMode;

function errorText(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

interface WorkspaceViewProps {
  /** 当前工作区；切换工作区时外层以新的 key 重建本组件。 */
  workspaceId: string;
  onSwitchWorkspace: (workspaceId: string) => Promise<boolean>;
  /** 最后进入的项目工作区（含默认）：侧栏从最近返回、或最近被关闭时回到这里。 */
  lastProjectId: string;
  /** 应用顶栏中放置归属项目面包屑的位置；只在本工作区显示时放入。 */
  contextSlot: HTMLElement | null;
  /** 应用顶栏中放置布局控件的位置；只在本工作区显示时把控件放进去。 */
  layoutSlot: HTMLElement | null;
  /** 本页各工作区的最新现场（带服务端版本）：进入时优先使用，离开后切回来原样恢复。 */
  sceneCache: Map<string, WorkspaceScene>;
  /** 工作区是否正在显示；隐藏时会话保持挂载但不抢焦点。 */
  active: boolean;
  railRef: RefObject<HTMLDivElement | null>;
  railControllerRef: RefObject<WorkspaceRailController | null>;
  railPinned: boolean;
  railCrowded: boolean;
  onToggleRailPin: () => void;
  onCloseOverlay: () => void;
  onChooseLayout: (columns: number) => void;
  onManageModels: () => void;
  /** 从别处（设置 · 归档页、对话、Multivac 的导航）打开的本工作区会话；id 递增表示一次新的打开。 */
  openRequest: WorkspaceOpenRequest | null;
  /** 打开请求处理完成（已聚焦）。 */
  onOpenHandled: (id: number) => void;
  /** 当前焦点会话变化时通知外层（Multivac 侧栏据此解析“这个”）。 */
  onFocusChange?: (focus: { sessionId: string; title: string } | null) => void;
  /** 把会话中选中的内容交给 Multivac 侧栏。 */
  onHandToMultivac?: (quote: AssistantQuote) => void;
  /** 到另一个工作区中打开会话（切换工作区并聚焦它），如归入项目后跟过去。 */
  onOpenSession?: (workspaceId: string, sessionId: string) => void;
  /**
   * 本工作区与界面呈现的现场（并排数、视图、各栏会话、当前会话）变化时通知外层：
   * 向 Multivac 发送消息时作为当前视图带上，用来理解“第二栏那个”。现场读完之前 scene 为 null。
   */
  onViewChange?: (report: WorkspaceViewReport) => void;
  /** 外壳（快速跳转的「重置当前会话」）经此在本工作区发起重置，与标题栏菜单走同一套流程。 */
  resetRef?: RefObject<((sessionId: string) => void) | null>;
}

/** 工作区顶部的一条提示（如归入项目的结果），可带一个“到那里打开”的操作。 */
interface WorkspaceNotice {
  text: string;
  open: { workspaceId: string; workspaceName: string; sessionId: string } | null;
}

/**
 * 工作区：一个工作区中的工作会话，并排或聚焦查看与推进。
 *
 * 并排数决定同时展示几栏，栏位记录每一栏的会话；聚焦模式只展示当前会话。
 * 会话列表、现场与“已归档”区只看本工作区；项目工作区中新建的会话使用项目目录。
 */
export function WorkspaceView({
  workspaceId, onSwitchWorkspace, lastProjectId, contextSlot, layoutSlot, sceneCache, active, onManageModels, openRequest = null, onOpenHandled,
  onFocusChange, onHandToMultivac, onOpenSession, onViewChange, resetRef, railRef: pickerRef, railControllerRef, railPinned, railCrowded, onToggleRailPin, onCloseOverlay, onChooseLayout,
}: WorkspaceViewProps) {
  // 工作区与工作会话列表在应用内只有一份，其他界面的改名、归档、恢复在这里即时可见。
  const terminals = useTerminals();
  const selection = terminals.selectionOf(workspaceId);
  const terminalColumns = terminals.columnsOf(workspaceId);
  const workspaceSessions = useWorkspaceSessions();
  const { ensureLoaded, upsert } = workspaceSessions;
  const { workspaces, ensureLoaded: ensureWorkspacesLoaded } = useWorkspaces();
  const currentWorkspace = workspaces?.find((item) => item.workspaceId === workspaceId) ?? null;
  const name = workspaceName(workspaces, workspaceId);
  const { preferences } = usePreferences();
  const [clock, setClock] = useState(Date.now);
  const now = Math.max(clock, Date.now());
  useEffect(() => { const timer = window.setInterval(() => setClock(Date.now()), 30_000); return () => clearInterval(timer); }, []);
  const recentDays = preferences?.recentDays ?? DEFAULT_RECENT_DAYS;
  const recentTerminals = terminals.terminals.filter(item => isRecentTerminal(item, recentDays, now));
  const isRecent = workspaceId === RECENT_WORKSPACE_ID;
  // 归属项目已上提到顶栏面包屑；项目工作区内与主目录一致的栏位不再重复显示目录。
  const projectDirectoryPath = !isRecent ? (currentWorkspace?.project?.directories[0]?.path ?? null) : null;
  const liveTerminals = isRecent ? recentTerminals : terminals.terminals.filter(item => terminalWorkspaceId(item) === workspaceId && !item.closedAt);
  const selectedTerminal = liveTerminals.find(item => item.terminalId === selection?.terminalId);
  // 即使当前在别的工作区，也清除已关闭或超出最近窗口的栏位和焦点。
  useEffect(() => {
    if (!terminals.loaded || !preferences) return;
    const members = new Set(recentTerminals.map(item => item.terminalId));
    for (const id of Object.values(terminals.columnsOf(RECENT_WORKSPACE_ID))) {
      if (!members.has(id)) terminals.unplace(RECENT_WORKSPACE_ID, id);
    }
    const selected = terminals.selectionOf(RECENT_WORKSPACE_ID);
    if (selected && !members.has(selected.terminalId)) terminals.select(RECENT_WORKSPACE_ID, null);
  }, [terminals, recentTerminals, preferences]);
  // 关闭最近（时间范围为 0）时回到最后进入的项目；它已失效时回到默认工作区。
  const returnProjectId = validProjectWorkspaceId(workspaces, lastProjectId);
  useEffect(() => { if (active && workspaceId === RECENT_WORKSPACE_ID && preferences && !recentDays) void onSwitchWorkspace(returnProjectId); }, [active, workspaceId, preferences, recentDays, onSwitchWorkspace, returnProjectId]);
  // 本工作区的全部会话（含已归档），按创建时间升序；栏位、现场与计数只看未归档的。
  const sessions = workspaceSessions.sessions === null ? null : workspaceId === RECENT_WORKSPACE_ID
    ? recentSessions(workspaceSessions.sessions, recentDays, now).reverse()
    : workspaceSessions.sessions.filter((session) => session.workspaceId === workspaceId);
  const [loadError, setLoadError] = useState('');
  const [parallelCount, setParallelCount] = useState(DEFAULT_WORKSPACE_SCENE.parallelCount);
  // 已放置的栏位；空出的栏按会话列表顺序补位。
  const [storedSlots, setSlots] = useState<string[]>([]);
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<ViewMode>('parallel');
  const [readingFocus, setReadingFocus] = useState<import('@multivac/contracts').CurrentFileReading | null>(null);
  // 按并排数分别记住的各栏相对宽度。
  const [widths, setWidths] = useState<WorkspaceSceneState['widths']>({});
  const [barVisible, setBarVisible] = useState(true);
  const [creating, setCreating] = useState(false);
  const [creationWorkspaceId, setCreationWorkspaceId] = useState(workspaceId);
  const [actionError, setActionError] = useState('');
  // 正在归入项目的会话（确认卡打开期间）；记下会话本身，归入后它离开本工作区也不影响卡片收尾。
  const [moving, setMoving] = useState<WorkspaceSession | null>(null);
  const [notice, setNotice] = useState<WorkspaceNotice | null>(null);
  const noticeRef = useRef<HTMLDivElement>(null);
  const confirm = useConfirm();
  // 现场读取完成前不保存，避免用默认值覆盖服务端记住的现场。
  const [sceneLoaded, setSceneLoaded] = useState(false);
  // 本窗口所知的服务端现场版本：保存时经 If-Match 声明，别处推送来的现场只应用比它新的。
  const revisionRef = useRef(0);
  // 读取完成前推送来的别处改动：读取结果可能更早，读取落地后按版本取较新的一个。
  const earlyRemoteRef = useRef<WorkspaceScene | null>(null);
  // 本窗口上次与服务端一致的现场（读取、保存成功、应用别处的现场时）：应用别处的现场时据此判断本窗口改过什么。
  const baseSceneRef = useRef<WorkspaceSceneState>(DEFAULT_WORKSPACE_SCENE);
  // 当前会话由别处改变时（其他窗口、Multivac），新的当前会话不接住焦点；本窗口再切换当前会话后恢复。
  const [remoteCurrentId, setRemoteCurrentId] = useState<string | null>(null);

  /** 把现场各项写入本地状态（读取、或应用别处的改动时）。 */
  const setSceneState = useCallback((saved: WorkspaceSceneState) => {
    setParallelCount(saved.parallelCount);
    setSlots(saved.slots);
    setFocusedId(saved.focusedSessionId);
    setViewMode(saved.viewMode);
    setWidths(saved.widths);
    setBarVisible(saved.barVisible);
  }, []);

  const initializeScene = useCallback((loaded: WorkspaceScene) => {
    const early = earlyRemoteRef.current;
    earlyRemoteRef.current = null;
    const saved = early && early.revision > loaded.revision ? early : loaded;
    revisionRef.current = saved.revision;
    baseSceneRef.current = saved.scene;
    setSceneState(saved.scene);
    setSceneLoaded(true);
  }, [setSceneState]);

  // 只采用最近一次读取的结果：开发模式下 effect 会执行两次，较早的读取不得覆盖之后的现场与聚焦。
  const loadIdRef = useRef(0);
  const load = useCallback(async () => {
    const loadId = ++loadIdRef.current;
    setLoadError('');
    try {
      // 本页打开过的工作区直接用记下的最新现场；否则读取服务端保存的现场。
      const cached = sceneCache.get(workspaceId);
      const scenePromise = cached ? Promise.resolve(cached) : getWorkspaceScene(workspaceId);
      const [, listed] = await Promise.all([ensureLoaded(), ensureWorkspacesLoaded()]);
      if (loadId !== loadIdRef.current) {
        scenePromise.catch(() => undefined);
        return;
      }
      // 记住的工作区已不存在时回到默认工作区。
      if (workspaceId !== DEFAULT_WORKSPACE_ID && workspaceId !== RECENT_WORKSPACE_ID && !listed.some((item) => item.workspaceId === workspaceId)) {
        scenePromise.catch(() => undefined);
        onSwitchWorkspace(DEFAULT_WORKSPACE_ID);
        return;
      }
      const loaded = await scenePromise;
      if (loadId !== loadIdRef.current) return;
      initializeScene(loaded);
    } catch (error) {
      if (loadId === loadIdRef.current) setLoadError(errorText(error, '工作区读取失败。'));
    }
  }, [ensureLoaded, ensureWorkspacesLoaded, onSwitchWorkspace, sceneCache, initializeScene, workspaceId]);

  useEffect(() => {
    void load();
    return () => { loadIdRef.current++; };
  }, [load]);

  // 会话列表按创建时间倒序：新会话在前，空出的栏也按这个顺序补位。已归档的收在列表底部，可以恢复。
  const allSessions = sessions ?? [];
  const sceneIds = allSessions.filter((session) => session.archivedAt === null && !session.taskId).map((session) => session.sessionId).reverse();
  const archivedIds = allSessions.filter((session) => session.archivedAt !== null).map((session) => session.sessionId).reverse();
  // 界面实际呈现（也是保存）的现场：空出的栏按列表顺序补位，当前会话不在工作区中时取第一栏。
  const scene = resolvedScene({
    parallelCount, slots: storedSlots, focusedSessionId: focusedId, viewMode, widths, barVisible,
  }, sceneIds);
  const parallelIds = scene.slots;
  const currentId = scene.focusedSessionId;
  // 补位的结果一经呈现就固定下来（与保存到服务端的一致），之后别处新建或恢复的会话只补进空栏，不挤动正在显示的会话。
  // 否则本窗口按未补位的栏位重新补位，顺序与读取了已保存现场的窗口不同，各自保存时互相冲突。
  const filledKey = parallelIds.filter((id) => !storedSlots.includes(id)).join('\n');
  // 并排各栏实际显示的对象：放进栏位的终端占住那一栏（只在本窗口），会话按栏位顺序填入其余各栏。
  // 终端不写入工作区现场，现场仍只记录会话。
  // 会话之后仍有空栏时，按新建顺序（新的在前）自动放入本工作区未关闭的终端，与会话自动补位一致。
  const layout = { parallelCount, parallelIds, terminalColumns, liveTerminals, isRecent };
  const columnKeys = presentColumns(layout);
  // 选中的终端在并排栏位中且处于并排时只是选中；否则单独查看它。
  const terminalFocused = selectedTerminal !== undefined && (selection?.focused === true || viewMode !== 'parallel' || !columnKeys.includes(terminalKey(selectedTerminal.terminalId)));
  const visibleIds = terminalFocused ? [terminalKey(selectedTerminal!.terminalId)] : viewMode === 'parallel' ? columnKeys : currentId ? [currentId] : [];
  const terminalShown = visibleIds.some(isTerminalKey);
  // 选中的终端正在显示时它是当前对象，会话不再显示为当前。
  const currentTerminalId = selectedTerminal && visibleIds.includes(terminalKey(selectedTerminal.terminalId)) ? selectedTerminal.terminalId : null;
  const focusLabel = currentTerminalId || terminalFocused ? '聚焦当前终端' : '聚焦当前会话';
  const focusPressed = viewMode === 'focus' || terminalFocused;

  // Multivac 应用户要求打开终端：给出栏位时放进该栏并切回并排，否则单独查看。
  // 切换工作区时视图会重建，请求可能早于本视图挂载；只处理最近 10 秒内、尚未处理的请求。
  const handledRevealRef = useRef(0);
  useEffect(() => {
    const revealed = terminals.revealed;
    if (!revealed || revealed.sequence === handledRevealRef.current || revealed.workspaceId !== workspaceId || !sceneLoaded) return;
    if (Date.now() - revealed.at > 10_000) return;
    handledRevealRef.current = revealed.sequence;
    if (revealed.slot === null) terminals.select(workspaceId, { terminalId: revealed.terminalId, focused: true });
    else assignTerminal(revealed.terminalId, revealed.slot);
  }, [terminals.revealed, workspaceId, sceneLoaded]);

  // 并排时新建的终端放进第一栏，原有各栏依次后移；聚焦时单独查看它。
  const handledCreatedRef = useRef(terminals.created?.sequence ?? 0);
  useEffect(() => {
    const created = terminals.created;
    if (!created || created.sequence === handledCreatedRef.current) return;
    handledCreatedRef.current = created.sequence;
    if (created.workspaceId === workspaceId && viewMode === 'parallel') terminals.placeFirst(workspaceId, created.terminalId);
  }, [terminals.created, workspaceId, viewMode]);
  const titleOf = (id: string) => isTerminalKey(id)
    ? terminals.terminals.find((item) => terminalKey(item.terminalId) === id)?.title ?? '终端'
    : sessions?.find((session) => session.sessionId === id)?.title ?? '';
  const sessionOf = (id: string) => sessions?.find((session) => session.sessionId === id);
  // 栈式路径沿全部工作区的父会话链取名称：父会话归入了别的项目时注明它所在的工作区。
  const everySession = workspaceSessions.sessions ?? [];
  const parentOf = (id: string) => returnableParent(everySession, id, sessionOf(id)?.workspaceId ?? workspaceId);
  const place: StackPlace = { workspaceId, nameOf: (id) => workspaceName(workspaces, id) };

  useEffect(() => {
    if (!sceneLoaded || !filledKey) return;
    const filled = filledKey.split('\n');
    setSlots((current) => [...current, ...filled.filter((id) => !current.includes(id))]);
  }, [filledKey, sceneLoaded]);

  // 会话被归档（无论在哪里归档）后移出栏位与当前会话，空出的栏按列表顺序补位；
  // 之后恢复时只补进空栏，不会回到原来的栏位、替换正在展示的会话。
  const archivedKey = archivedIds.join('\n');
  useEffect(() => {
    const archived = new Set(archivedKey.split('\n'));
    setSlots((current) => current.some((id) => archived.has(id)) ? current.filter((id) => !archived.has(id)) : current);
    setFocusedId((current) => current && archived.has(current) ? null : current);
  }, [archivedKey]);

  // 现场变化后延迟保存；页面离开或卸载时立即以 keepalive 写出最后一次现场。
  // 保存基于本窗口所知的版本：别处已改过（版本冲突）时读回并应用最新现场，本窗口尚未保存的改动保存在新版本之上。
  const sceneJson = JSON.stringify(scene);
  const pendingSceneRef = useRef<string | null>(null);
  // 已与服务端一致的呈现结果（刚保存成功的、刚应用的别处现场）：与它相同时不必保存，也不会把别处的现场写回去。
  const syncedSceneJsonRef = useRef<string | null>(null);
  const savingRef = useRef(false);
  const resettingRef = useRef(false);
  // 应用别处的现场后仍有本窗口的改动要保存时递增，让保存重新排期（呈现可能没有变化）。
  const [rebaseCount, setRebaseCount] = useState(0);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  /**
   * 应用别处的现场：以服务端为准，本窗口尚未保存的改动按部分保留（见 rebaseSceneChanges），随后保存在新版本之上；
   * 当前会话由别处改变时不抢焦点。
   */
  const applyRemoteScene = (saved: WorkspaceScene): void => {
    drag.cancel();
    revisionRef.current = saved.revision;
    sceneCache.set(workspaceId, saved);
    const next = rebaseSceneChanges(baseSceneRef.current, scene, saved.scene, sceneIds);
    baseSceneRef.current = saved.scene;
    const remoteJson = JSON.stringify(resolvedScene(saved.scene, sceneIds));
    const nextScene = resolvedScene(next, sceneIds);
    const nextJson = JSON.stringify(nextScene);
    syncedSceneJsonRef.current = remoteJson;
    pendingSceneRef.current = nextJson === remoteJson ? null : nextJson;
    if (nextJson !== remoteJson) setRebaseCount((count) => count + 1);
    if (nextScene.focusedSessionId !== currentId) setRemoteCurrentId(nextScene.focusedSessionId);
    setSceneState(next);
  };
  const applyRemoteSceneRef = useRef(applyRemoteScene);
  applyRemoteSceneRef.current = applyRemoteScene;

  /** 记下服务端已有的新版本（本窗口保存成功，或收到本窗口保存的推送）；内容本窗口已有。 */
  const noteRevision = useCallback((revision: number) => {
    if (revision <= revisionRef.current) return false;
    revisionRef.current = revision;
    const cached = sceneCache.get(workspaceId);
    if (cached && cached.revision < revision) sceneCache.set(workspaceId, { ...cached, revision });
    return true;
  }, [sceneCache, workspaceId]);

  /** 读回服务端现场，比本窗口所知的新时应用（版本冲突后、事件流重连后）。 */
  const resyncScene = useCallback(async () => {
    try {
      const saved = await getWorkspaceScene(workspaceId);
      if (mountedRef.current && saved.revision > revisionRef.current) applyRemoteSceneRef.current(saved);
    } catch {
      // 读取失败时保留当前界面，下次重连或保存时再对齐。
    }
  }, [workspaceId]);

  const workspaceGoneRef = useRef(false);
  workspaceGoneRef.current = workspaceIsGone(workspaces, workspaceId);
  const flushScene = useCallback((keepalive: boolean) => {
    // 项目已删除：现场无处可存，离开时不再发出必然失败的保存。
    if (workspaceGoneRef.current) return;
    const flush = (keepalive: boolean): void => {
      const pending = pendingSceneRef.current;
      if (pending === null) return;
      // 同一时间只有一个保存在途，下一次保存基于上一次保存后的版本；页面离开时不再等待。
      // 重置进行中由服务端原位替换现场，结果落地前不保存，避免把中间状态（原会话已归档、栈位已补位）写回去。
      if ((savingRef.current || resettingRef.current) && !keepalive) return;
      pendingSceneRef.current = null;
      savingRef.current = true;
      // 保存在途时服务端的现场尚未确定，不再以“与服务端一致”为由跳过之后的变化。
      syncedSceneJsonRef.current = null;
      void putWorkspaceScene(workspaceId, JSON.parse(pending) as WorkspaceSceneState, {
        baseRevision: revisionRef.current, keepalive,
      }).then((saved) => {
        if (noteRevision(saved.revision)) syncedSceneJsonRef.current = pending;
        // 这次保存的就是服务端的最新内容（之后没有更新的版本）：以它为本窗口与服务端一致的现场。
        if (saved.revision === revisionRef.current) baseSceneRef.current = JSON.parse(pending) as WorkspaceSceneState;
      }).catch(async (error: unknown) => {
        // 版本冲突：别处已改过现场，读回并应用（本窗口尚未保存的改动随后保存在新版本之上）。
        // 其他失败时保留当前界面，下一次变化会再次保存。
        if (error instanceof AssistantApiError && error.code === 'WORKSPACE_SCENE_CONFLICT') await resyncScene();
      }).finally(() => {
        savingRef.current = false;
        if (mountedRef.current) flush(false);
      });
    };
    flush(keepalive);
  }, [noteRevision, resyncScene, workspaceId]);
  useEffect(() => {
    if (!sceneLoaded) return;
    sceneCache.set(workspaceId, { workspaceId, scene: JSON.parse(sceneJson) as WorkspaceSceneState, revision: revisionRef.current });
    // 与服务端一致（刚保存成功，或刚应用了别处的现场）时不保存：也就不会把收到的现场写回去。
    if (sceneJson === syncedSceneJsonRef.current) {
      pendingSceneRef.current = null;
      return;
    }
    pendingSceneRef.current = sceneJson;
    const timer = window.setTimeout(() => flushScene(false), SCENE_SAVE_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [flushScene, rebaseCount, sceneCache, sceneJson, sceneLoaded, workspaceId]);
  useEffect(() => {
    const onPageHide = () => flushScene(true);
    window.addEventListener('pagehide', onPageHide);
    return () => {
      window.removeEventListener('pagehide', onPageHide);
      flushScene(true);
    };
  }, [flushScene]);

  // 别处的改动推送到本窗口：本窗口直接发起的只记下新版本，其他（其他窗口、Multivac）按版本应用；
  // 事件流连上或重连后读回一次，补齐断线期间的改动。
  useWorkbenchEvents((event) => {
    if (event.type === 'workbench.connected') {
      if (sceneLoaded) void resyncScene();
      return;
    }
    if (event.type !== 'scene.changed') return;
    if (!sceneLoaded) {
      if (event.scene.workspaceId === workspaceId && event.scene.revision > (earlyRemoteRef.current?.revision ?? -1)) {
        earlyRemoteRef.current = event.scene;
      }
      return;
    }
    const action = sceneEventAction(event.scene, event.origin, {
      workspaceId, knownRevision: revisionRef.current, windowId: windowId(),
    });
    if (action === 'acknowledge') noteRevision(event.scene.revision);
    else if (action === 'apply') applyRemoteScene(event.scene);
  });

  // 本窗口切换了当前会话后，恢复“成为当前会话即接住焦点”。
  useEffect(() => {
    if (remoteCurrentId !== null && currentId !== remoteCurrentId) setRemoteCurrentId(null);
  }, [currentId, remoteCurrentId]);

  // Cmd/Ctrl+\ 显示或隐藏工作区条，只在工作区可见时生效。
  useEffect(() => {
    if (!active) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.key !== '\\') return;
      event.preventDefault();
      setBarVisible((current) => !current);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [active]);

  const currentTitle = currentId ? titleOf(currentId) : '';
  useEffect(() => {
    onFocusChange?.(!currentTerminalId && !terminalFocused && currentId ? { sessionId: currentId, title: currentTitle } : null);
  }, [currentId, currentTitle, onFocusChange, terminalFocused, currentTerminalId]);

  // 界面呈现的现场按内容比较。终端只报告当前可见且选中的对象，不把并排中其他终端当作焦点。
  const viewReportJson = sceneLoaded && !terminalShown
    ? JSON.stringify({ parallelCount, viewMode, slots: parallelIds, focusedSessionId: currentId })
    : null;
  useEffect(() => {
    onViewChange?.({ workspaceId, scene: viewReportJson ? JSON.parse(viewReportJson) as WorkspaceViewReport['scene'] : null, ...(active && currentTerminalId ? { terminalId: currentTerminalId } : {}), reading: !terminalShown && viewMode === 'focus' && readingFocus?.sessionId === currentId ? readingFocus : null });
  }, [workspaceId, viewReportJson, onViewChange, viewMode, readingFocus, currentId, active, currentTerminalId, terminalShown]);

  /**
   * 按现场操作（与 Multivac 的工作区工具同一套规则，见契约 workspace-scene）改本地现场：
   * 操作的输入是界面呈现的现场；栏位只在操作改变了它时写回（没改时空栏仍按会话列表补位），随后按常规保存。
   */
  function applyScene(next: WorkspaceSceneState): void {
    if (next.slots !== scene.slots) setSlots(next.slots);
    if (next.focusedSessionId !== focusedId) setFocusedId(next.focusedSessionId);
    if (next.parallelCount !== scene.parallelCount) setParallelCount(next.parallelCount);
    setViewMode(next.viewMode);
  }

  /** 从列表打开会话：聚焦查看，栏位不变。 */
  function focusSession(id: string): void {
    terminals.select(workspaceId, null);
    applyScene(focusSessionInScene(scene, id));
  }

  // 现场读取完成后再处理打开请求，否则读取到的现场会覆盖这次聚焦。
  // 打开的会话同时把焦点交给它的输入区：它本来就是当前会话时，成为当前会话不会再次接住焦点。
  // 焦点请求只随这一次渲染交给面板（面板在提交时处理），随后撤下，之后面板重新挂载也不会再抢焦点。
  const handledOpenRef = useRef(0);
  const openFocusCountRef = useRef(0);
  const [openedFocus, setOpenedFocus] = useState<{ sessionId: string; request: number; draftCursorAtEnd: boolean } | null>(null);
  useEffect(() => {
    if (!openRequest || openRequest.id === handledOpenRef.current) return;
    if (!sceneLoaded) {
      // 预读已经验证了列表和现场，不再等待恢复启动时在途或失败的旧读取。
      loadIdRef.current++;
      initializeScene(sceneCache.get(workspaceId) ?? openRequest.prepared);
      setLoadError('');
      return;
    }
    if (openRequest.prepared.revision > revisionRef.current) {
      applyRemoteScene(openRequest.prepared);
    }
    handledOpenRef.current = openRequest.id;
    const { sessionId } = openRequest;
    if (sessionId) {
      terminals.select(workspaceId, null);
      // focus：界面上的“在工作区打开”，聚焦查看它；keep：现场已由 Multivac 在服务端排好（随推送应用），只交出输入焦点。
      if (openRequest.layout === 'focus') focusSession(sessionId);
      else if (openRequest.layout === 'navigate') {
        if (viewMode === 'parallel' && columnKeys.includes(sessionId)) setFocusedId(sessionId);
        else focusSession(sessionId);
      }
      openFocusCountRef.current += 1;
      setOpenedFocus({ sessionId, request: openFocusCountRef.current, draftCursorAtEnd: openRequest.draftCursorAtEnd === true });
    }
    onOpenHandled(openRequest.id);
  }, [openRequest, sceneLoaded]);
  useEffect(() => {
    if (openedFocus) setOpenedFocus(null);
  }, [openedFocus]);

  /**
   * 由用户指定把会话放进第几栏：原来在这一栏的会话换下来；已在另一栏则两栏互换。
   * 聚焦模式下选栏会切回并排，放好后该会话成为当前会话。
   */
  function assignSlot(id: string, slot: number): void {
    onCloseOverlay();
    terminals.select(workspaceId, null);
    // 栏号按实际显示计：占住这一栏的终端让出位置；会话在现场中的位置不计终端所在的栏。
    const sessionsBefore = columnKeys.slice(0, slot).filter(key => key !== null && !isTerminalKey(key)).length;
    terminals.unplace(workspaceId, slot);
    applyScene(assignSlotInScene(scene, id, sessionsBefore));
  }

  /** 把终端放进第 slot + 1 栏（只在本窗口）：聚焦时切回并排。 */
  function assignTerminal(terminalId: string, slot: number): void {
    if (isRecent && !liveTerminals.some(item => item.terminalId === terminalId)) return;
    onCloseOverlay();
    terminals.place(workspaceId, terminalId, slot);
    terminals.select(workspaceId, { terminalId });
    if (viewMode === 'focus') applyScene(switchViewModeInScene(scene, 'parallel'));
  }

  const drilling = useRef(0);
  const drag = useColumnDrag({
    snapshot: active && sceneLoaded && !focusPressed && columnKeys.length > 1
      ? JSON.stringify([sceneJson, columnKeys, terminalColumns, sceneIds, liveTerminals.map(t => t.instanceId)]) : null,
    keys: columnKeys,
    onStart: onCloseOverlay,
    titleOf,
    activate(key) {
      const terminalId = columnTerminalId(key);
      terminals.select(workspaceId, terminalId ? { terminalId } : null);
      if (!terminalId) setFocusedId(key);
    },
    canDrop(key, index) {
      const from = columnKeys.indexOf(key);
      if (from >= 0) return projectSwap(layout, from, index) !== null;
      return !!columnKeys[index];
    },
    drop(key, index) {
      if (resettingRef.current || drilling.current) return;
      const from = columnKeys.indexOf(key);
      const terminalId = columnTerminalId(key);
      if (from < 0) {
        if (terminalId) assignTerminal(terminalId, index);
        else assignSlot(key, index);
        return;
      }
      const next = projectSwap(layout, from, index);
      if (!next) return;
      if (next.terminals !== terminalColumns) terminals.replaceColumns(workspaceId, next.terminals);
      terminals.select(workspaceId, terminalId ? { terminalId } : null);
      if (!terminalId || next.slots !== parallelIds) {
        applyScene({ ...scene, slots: next.slots, focusedSessionId: terminalId ? currentId : key });
      }
    },
  });

  /** 调整并排数：多出的会话退出显示但不关闭，当前会话始终保留在显示中。 */
  function changeParallelCount(count: number): void {
    onChooseLayout(count);
    terminals.select(workspaceId, null);
    for (const column of Object.keys(terminalColumns).map(Number)) if (column >= count) terminals.unplace(workspaceId, column);
    applyScene(resizeParallelInScene(scene, count));
  }

  /** 回到并排时，当前会话若不在并排位则改为聚焦并排的第一栏。 */
  function switchViewMode(mode: ViewMode): void {
    if (mode === 'focus' && currentTerminalId) {
      onChooseLayout(1);
      terminals.select(workspaceId, { terminalId: currentTerminalId, focused: true });
      return;
    }
    if (mode === 'parallel') terminals.select(workspaceId, null);
    onChooseLayout(mode === 'parallel' ? parallelCount : 1);
    applyScene(switchViewModeInScene(scene, mode));
  }

  function handleCreated(session: WorkspaceSession): void {
    terminals.select(workspaceId, null);
    upsert(session);
    if (session.workspaceId !== workspaceId) {
      setCreating(false);
      onOpenSession?.(session.workspaceId, session.sessionId);
      return;
    }
    // 新会话放进第一栏，原来的会话依次后移。
    setSlots([session.sessionId, ...parallelIds].slice(0, parallelCount));
    setFocusedId(session.sessionId);
    setViewMode('focus');
    setCreating(false);
  }

  /**
   * 深入一层：基于选中内容新建子会话，出现在父会话原来的位置（同一栏或聚焦位），
   * 视图模式、其他栏和列宽都不变；父会话保持原样，可逐层返回。
   */
  async function drillDown(parentId: string, quote: AssistantQuote): Promise<void> {
    setActionError('');
    drilling.current++;
    try {
      // 子会话由服务端放在父会话所在的工作区（即本工作区）。
      const child = await createWorkspaceSession(newCommandId(), stackChildTitle(quote.text), {
        parent: { sessionId: parentId, quote },
      });
      upsert(child);
      setSlots(replaceInSlots(parallelIds, parentId, child.sessionId));
      setFocusedId(child.sessionId);
      // 创建期间可能收到别处的现场更新；深入完成后沿用发起时的视图，避免聚焦被切回并排。
      setViewMode(viewMode);
    } catch (error) {
      setActionError(errorText(error, '深入一层失败，请重试。'));
    } finally {
      drilling.current--;
    }
  }

  /**
   * 返回父会话：父会话回到子会话所在的位置（同一栏或聚焦位）并成为当前会话，
   * 随后直接归档这个子会话（可在“已归档”中恢复）。归档失败（例如子会话仍在运行）时
   * 仍停在父会话，子会话保持未归档并给出提示。
   */
  async function backToParent(childId: string): Promise<void> {
    const parentId = parentOf(childId);
    if (!parentId) return;
    setActionError('');
    const parent = everySession.find((session) => session.sessionId === parentId);
    if (workspaceId === RECENT_WORKSPACE_ID && !sceneIds.includes(parentId) && parent) {
      onOpenSession?.(parent.workspaceId, parentId);
    } else {
      setSlots(replaceInSlots(parallelIds, childId, parentId));
      setFocusedId(parentId);
    }

    try {
      await workspaceSessions.archive(childId);
    } catch (error) {
      setActionError(`已返回父会话，但「${titleOf(childId)}」未能归档：${errorText(error, '请稍后在会话列表中归档。')}`);
    }
  }

  function openCreation(): void {
    setCreationWorkspaceId(workspaceId);
    setCreating(true);
  }

  /** 打开归入项目的确认卡；从会话列表打开时先收起列表。 */
  function startMove(id: string): void {
    const session = sessionOf(id);
    if (!session) return;
    setNotice(null);
    setMoving(session);
  }

  /**
   * 归入完成：会话已离开本工作区（栏位随之空出，按列表顺序补位），这里留一条结果提示，
   * 可以一键到项目工作区中打开它继续。
   */
  function handleMoved(session: WorkspaceSession, text: string, target: { workspaceId: string; name: string }): void {
    setMoving(null);
    setNotice({ text, open: { workspaceId: target.workspaceId, workspaceName: target.name, sessionId: session.sessionId } });
  }

  /** 标题栏菜单的归档：与会话列表同一张确认卡。 */
  async function archiveFromPanel(id: string): Promise<void> {
    await confirmArchive(confirm, {
      sessionId: id,
      title: titleOf(id),
      action: () => workspaceSessions.archive(id),
      // 会话随之离开栏位，焦点交给会话列表入口。
      fallbackFocus: () => railFallbackFocus(pickerRef.current),
    });
  }

  /**
   * 重置会话（标题栏菜单与快速跳转共用）：确认后由服务端新建同配置的会话并归档原会话，
   * 新会话在原位替换：工作区（含最近）、聚焦/并排、栏位、列宽与终端展示都不变，输入焦点交给新会话。
   * 同一张确认卡上的重试沿用同一个 commandId，结果未知时服务端返回同一结果。
   */
  async function resetSession(id: string): Promise<void> {
    const session = sessionOf(id);
    if (!session) return;
    const commandId = newCommandId();
    let nextId: string | null = null;
    setActionError('');
    await confirmReset(confirm, {
      sessionId: id,
      title: session.title,
      action: async () => {
        resettingRef.current = true;
        try {
          const result = await resetWorkspaceSession(id, commandId);
          nextId = result.session.sessionId;
          applyReset(id, result);
        } finally {
          resettingRef.current = false;
          // 结果落地后重新排期保存：本窗口呈现的现场与服务端不同时以本窗口为准写回。
          setRebaseCount((count) => count + 1);
        }
      },
      // 原会话面板随替换卸载，关闭确认卡后焦点交给新会话的输入区。
      fallbackFocus: () => (nextId
        ? document.querySelector<HTMLElement>(`.conversation-panel[data-session-id="${CSS.escape(nextId)}"] textarea`)
        : null) ?? railFallbackFocus(pickerRef.current),
    });
  }

  /**
   * 应用重置结果：会话快照与现场在同一次渲染中替换，归档移除不会先把原会话挤出栏位。
   * 本窗口呈现的现场就地把原会话换成新会话（并排数、视图与列宽不变）；服务端返回的现场只作版本基线，
   * 其他工作区的现场记入本页缓存，切回去时同样是替换后的。
   */
  function applyReset(sourceId: string, result: SessionResetResult): void {
    const nextId = result.session.sessionId;
    upsert(result.archived);
    upsert(result.session);
    for (const saved of result.scenes) {
      if (saved.workspaceId !== workspaceId) {
        const cached = sceneCache.get(saved.workspaceId);
        if (cached && cached.revision <= saved.revision) sceneCache.set(saved.workspaceId, saved);
        continue;
      }
      revisionRef.current = Math.max(revisionRef.current, saved.revision);
      baseSceneRef.current = saved.scene;
      syncedSceneJsonRef.current = null;
    }
    const replace = (id: string) => id === sourceId ? nextId : id;
    setSlots(parallelIds.map(replace));
    setFocusedId(currentId === null ? null : replace(currentId));
    setViewMode(viewMode);
    openFocusCountRef.current += 1;
    setOpenedFocus({ sessionId: nextId, request: openFocusCountRef.current, draftCursorAtEnd: false });
  }

  // 快速跳转经外壳在本工作区发起重置；仅在工作区显示时接受。
  const resetSessionRef = useRef(resetSession);
  resetSessionRef.current = resetSession;
  useEffect(() => {
    if (!resetRef || !active) return;
    const run = (id: string) => void resetSessionRef.current(id);
    resetRef.current = run;
    return () => { if (resetRef.current === run) resetRef.current = null; };
  }, [resetRef, active]);

  // 切换现场时保留侧边栏的 DOM；绘制前更新导航，点击过程不再重建容器或回写滚动位置。
  useLayoutEffect(() => {
    railControllerRef.current?.update({
      workspaces: workspaces ?? [], recentDays, clock: now, recentTerminals, lastProjectId, workspaceId, slots: columnKeys,
      currentId: currentTerminalId ? null : currentId, parallelCount,
      onSwitch: onSwitchWorkspace,
      onOpenTerminal: (target, terminalId) => {
        onCloseOverlay();
        void onSwitchWorkspace(target).then(arrived => { if (arrived) terminals.select(target, { terminalId }); });
      },
      onOpen: (target, id) => {
        if (target === workspaceId) terminals.select(target, null);
        onCloseOverlay();
        if (everySession.find(session => session.sessionId === id)?.taskId || target !== workspaceId) onOpenSession?.(target, id);
        else if (viewMode === 'parallel' && columnKeys.includes(id)) setFocusedId(id);
        else focusSession(id);
      },
      onCreate: (id) => { setCreationWorkspaceId(id); setCreating(true); },
      onColumnPointerDown: drag.start,
      onAssign: assignSlot, onAssignTerminal: assignTerminal, onMove: setMoving,
      children: (
        <Tooltip
          content={railPinned ? '取消固定工作区侧栏' : railCrowded ? '收起工作区侧栏' : '固定工作区侧栏'}
          shortcut={railCrowded ? undefined : `${MOD_KEY}B`}
          side="right"
        >
          <button
            type="button"
            className={`icon-button rail-pin-button${railPinned ? ' pinned' : ''}`}
            aria-label={railPinned ? '收起工作区侧栏' : railCrowded ? '收起工作区侧栏' : '固定工作区侧栏'}
            aria-pressed={railPinned}
            onClick={onToggleRailPin}
          >
            <Pin aria-hidden="true" />
          </button>
        </Tooltip>
      ),
    });
  });

  // 归属项目面包屑在应用顶栏：收起侧栏时仍能明确当前项目目录并查看完整路径。
  const workspaceBreadcrumb = active && contextSlot && createPortal(
    <WorkspaceBreadcrumb
      workspaceId={workspaceId}
      workspaces={workspaces}
    />,
    contextSlot,
  );

  // 布局控件在应用顶栏：侧栏隐藏时仍可用；聚焦按钮再按一次回到并排。
  const layoutSwitch = active && layoutSlot && createPortal(
    <div className="workspace-layout-switch" role="group" aria-label="工作区布局">
      <Tooltip content={focusPressed ? `返回并排 ${parallelCount} 栏` : focusLabel}>
        <button
          type="button"
          className="icon-button workspace-focus-button"
          aria-label={focusLabel}
          aria-pressed={focusPressed}
          disabled={!focusPressed && !currentId && !currentTerminalId}
          onClick={() => switchViewMode(focusPressed ? 'parallel' : 'focus')}
        >
          <Maximize aria-hidden="true" />
        </button>
      </Tooltip>
      <div className="workspace-layout-counts" role="radiogroup" aria-label="并排栏数">
        {WORKSPACE_PARALLEL_OPTIONS.map((count) => (
          <Tooltip key={count} content={`并排 ${count} 栏`}>
            <button type="button" role="radio" aria-label={`并排 ${count} 栏`} aria-checked={!focusPressed && count === parallelCount} onClick={() => count === parallelCount ? switchViewMode('parallel') : changeParallelCount(count)}>{count}</button>
          </Tooltip>
        ))}
      </div>
    </div>,
    layoutSlot,
  );

  return (
    <>
      {workspaceBreadcrumb}
      {layoutSwitch}
      <div className="workspace-main" ref={drag.main} onPointerDownCapture={drag.start}>

      {actionError && <p className="workspace-error" role="alert">{actionError}</p>}
      {notice && (
        <div className="workspace-notice" role="status" ref={noticeRef}>
          <p>{notice.text}</p>
          {notice.open && onOpenSession && (
            <button
              type="button"
              className="text-button"
              onClick={() => {
                const target = notice.open!;
                setNotice(null);
                onOpenSession(target.workspaceId, target.sessionId);
              }}
            >
              在「{notice.open.workspaceName}」中打开
            </button>
          )}
          <Tooltip content="关闭提示">
            <button type="button" className="icon-button" aria-label="关闭提示" onClick={() => setNotice(null)}>
              <X aria-hidden="true" />
            </button>
          </Tooltip>
        </div>
      )}

      {!terminalFocused && (sessions === null || !sceneLoaded) ? (
        <div className="workspace-empty" aria-live="polite">
          {loadError ? (
            <>
              <h2>工作区读取失败</h2>
              <p>{loadError}</p>
              <button type="button" className="secondary-button" onClick={() => void load()}>
                <RefreshCw aria-hidden="true" />
                重试
              </button>
            </>
          ) : (
            <>
              <LoaderCircle className="spin loading-reveal" aria-hidden="true" />
              <p className="loading-reveal">正在读取工作区会话</p>
            </>
          )}
        </div>
      ) : visibleIds.length === 0 ? (
        <div className="workspace-empty">
          <MessageSquare aria-hidden="true" />
          <h2>{isRecent ? '最近活动' : `${name}还没有会话`}</h2>
          <p>{workspaceId === RECENT_WORKSPACE_ID ? '当前没有活动会话或已打开的终端。' : '新建一个会话，在这里并排或聚焦推进工作。'}</p>
          {workspaceId !== RECENT_WORKSPACE_ID && <button type="button" className="secondary-button" onClick={openCreation}>
            <Plus aria-hidden="true" />
            新会话
          </button>}
        </div>
      ) : (
        <WorkspacePanels
          ids={visibleIds}
          widths={widths[visibleIds.length]}
          onWidthsChange={(next) => setWidths((current) => {
            const { [visibleIds.length]: _previous, ...rest } = current;
            return next ? { ...rest, [visibleIds.length]: next } : rest;
          })}
          renderPanel={(id, index) => id === null ? (
            <div key={`empty:${index}`} className="workspace-empty">
              <p>第 {index + 1} 栏为空</p>
              {!isRecent && <button type="button" className="secondary-button" onClick={openCreation}><Plus aria-hidden="true" />新建会话</button>}
            </div>
          ) : isTerminalKey(id) ? (() => {
            const record = liveTerminals.find((item) => terminalKey(item.terminalId) === id);
            return record ? (
              <Suspense key={id} fallback={<div className="workspace-empty loading-reveal"><LoaderCircle className="spin" aria-hidden="true" /><p>正在加载终端</p></div>}>
                <LazyTerminalView
                  record={record}
                  visible={active}
                  current={record.terminalId === currentTerminalId}
                  onActivate={() => { if (selection?.terminalId !== record.terminalId) terminals.select(workspaceId, { terminalId: record.terminalId }); }}
                  focused={terminalFocused}
                  slotLabel={!terminalFocused && viewMode === 'parallel' ? String(columnKeys.indexOf(id) + 1) : ''}
                  workspaceDirectoryPath={projectDirectoryPath}
                  onFocus={() => terminals.select(workspaceId, { terminalId: record.terminalId, focused: true })}
                  onReturnToParallel={() => switchViewMode('parallel')}
                  onClosed={() => {
                    for (const id of new Set([workspaceId, terminalWorkspaceId(record)])) {
                      terminals.unplace(id, record.terminalId);
                      if (terminals.selectionOf(id)?.terminalId === record.terminalId) terminals.select(id, null);
                    }
                  }}
                />
              </Suspense>
            ) : null;
          })() : (
            <ConversationPanel
              allowGit={sessionOf(id)?.kind === 'work' && !sessionOf(id)?.taskId && !sessionOf(id)?.host && !sessionOf(id)?.archivedAt}
              key={id}
              sessionId={id}
              workspaceId={workspaceId}
              projectId={workspaces?.find(item => item.workspaceId === (sessionOf(id)?.workspaceId ?? workspaceId))?.project?.projectId ?? null}
              onReadingFocus={setReadingFocus}
              title={titleOf(id)}
              workingDirectory={sessionOf(id)?.workingDirectory ?? null}
              visible={active}
              current={id === currentId && !currentTerminalId}
              // 刷新时，先保留待接回的终端选择，避免会话输入框抢走焦点。
              claimFocus={id !== remoteCurrentId && !selection}
              {...(openedFocus?.sessionId === id ? { focusRequest: openedFocus.request, draftCursorAtEnd: openedFocus.draftCursorAtEnd } : {})}
              focused={viewMode === 'focus'}
              slotLabel={viewMode === 'parallel' && columnKeys.includes(id) ? String(columnKeys.indexOf(id) + 1) : ''}
              workspaceDirectoryPath={projectDirectoryPath}
              collapseComposer={viewMode === 'parallel' && id !== currentId}
              onActivate={() => { if (selection) terminals.select(workspaceId, null); setFocusedId(id); }}
              onFocusMode={() => {
                terminals.select(workspaceId, null);
                setFocusedId(id);
                setViewMode('focus');
              }}
              onReturnToParallel={() => switchViewMode('parallel')}
              onManageModels={onManageModels}
              {...(onHandToMultivac ? { onHandToMultivac } : {})}
              onDrillDown={(quote) => void drillDown(id, quote)}
              stackPath={stackPath(everySession, id, place)}
              originText={sessionOf(id)?.originText ?? null}
              {...(parentOf(id) ? { onBackToParent: () => void backToParent(id) } : {})}
              onMoveToProject={() => startMove(id)}
              onArchive={() => void archiveFromPanel(id)}
              resetSession={sessionOf(id) ?? null}
              onReset={() => void resetSession(id)}
              toolReviewModel={preferences ? Boolean(preferences.toolReviewModelProfileId) : null}
            />
          )}
          titleOf={titleOf}
        />
      )}

      </div>
      {creating && (
        <CreationDialog
          workspaceId={creationWorkspaceId}
          project={workspaces?.find((item) => item.workspaceId === creationWorkspaceId)?.project ?? null}
          onCancel={() => setCreating(false)}
          onCreated={handleCreated}
        />
      )}

      {moving && (
        <MoveToProjectCard
          session={moving}
          onMoved={(result, { project, from }) => handleMoved(result.session, moveResultText({
            title: moving.title, projectName: project.name, from, result,
          }), { workspaceId: project.workspaceId, name: project.name })}
          onCancel={() => setMoving(null)}
          // 会话离开本工作区后打开卡片的按钮随之消失：焦点交给结果提示，或会话列表入口。
          fallbackFocus={() => noticeRef.current?.querySelector<HTMLElement>('button')
            ?? railFallbackFocus(pickerRef.current)}
        />
      )}
    </>
  );
}

/** 子会话标题取选中内容的开头；过长时截断。 */
function stackChildTitle(text: string): string {
  const normalized = text.replace(/\s+/gu, ' ').trim();
  return normalized.length > 22 ? `${normalized.slice(0, 22)}…` : normalized;
}

/** 多栏并排时带可拖动分隔线；单栏（聚焦或只有一个会话）直接铺满。 */
function WorkspacePanels({ ids, widths, onWidthsChange, renderPanel, titleOf }: {
  ids: readonly (string | null)[];
  widths: readonly number[] | undefined;
  onWidthsChange: (widths: number[] | undefined) => void;
  renderPanel: (id: string | null, index: number) => ReactNode;
  titleOf: (id: string) => string;
}) {
  const single = ids.length <= 1;
  const prevSingleRef = useRef(single);
  const transitionRef = useRef<'focus' | 'parallel' | undefined>(undefined);
  if (prevSingleRef.current !== single) {
    transitionRef.current = single ? 'focus' : 'parallel';
    prevSingleRef.current = single;
  }
  const layoutTransition = transitionRef.current;

  if (!single) {
    return (
      <ConversationOrderContext.Provider value={JSON.stringify(ids)}>
        <ResizablePanes
          widths={widths}
          onWidthsChange={onWidthsChange}
          labels={ids.map((id, index) => id === null ? `第 ${index + 1} 栏` : titleOf(id))}
          {...(layoutTransition ? { layoutTransition } : {})}
        >
          {ids.map(renderPanel)}
        </ResizablePanes>
      </ConversationOrderContext.Provider>
    );
  }
  return (
    <div className="workspace-panels single" data-layout-transition={layoutTransition}>
      {ids.map((id, index) => <div key={id} className="workspace-slot">{renderPanel(id, index)}</div>)}
    </div>
  );
}

/**
 * 新建会话对话框：输入名称后在当前工作区创建独立的工作会话，并说明它将使用的工作目录。
 * 复用确认卡的外框、键盘与焦点处理：Esc 或取消关闭并把焦点还给打开它的按钮；
 * 创建成功后焦点交给新会话的输入区。
 */
export function CreationDialog({ workspaceId, project, onCancel, onCreated }: {
  workspaceId: string;
  project: Workspace['project'];
  onCancel: () => void;
  onCreated: (session: WorkspaceSession) => void;
}) {
  const [name, setName] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  // 同一次填写的重试沿用同一个 id，服务端据此幂等，不会重复新建。
  const sessionIdRef = useRef(newCommandId());
  const inputId = useId();
  const hintId = useId();
  const title = normalizeWorkspaceSessionTitle(name);

  async function submit(): Promise<void> {
    if (!title || submitting) return;
    setSubmitting(true);
    setError('');
    try {
      onCreated(await createWorkspaceSession(sessionIdRef.current, title, { workspaceId }));
    } catch (cause) {
      setError(errorText(cause, '新建会话失败，请重试。'));
      setSubmitting(false);
    }
  }

  return (
    <ConfirmCard
      title="新建会话"
      description={project ? `属于项目「${project.name}」` : '属于日常，不归入任何项目'}
      icon={MessageSquarePlus}
      confirmLabel="创建"
      confirmDisabled={!title}
      busy={submitting}
      error={error}
      onConfirm={() => void submit()}
      onCancel={onCancel}
    >
      <div className="confirm-card-field">
        <label htmlFor={inputId}>会话名称</label>
        <input
          id={inputId}
          autoFocus
          value={name}
          maxLength={WORKSPACE_SESSION_TITLE_MAX_LENGTH}
          aria-describedby={hintId}
          onChange={(event) => setName(event.target.value)}
          placeholder="例如：梳理导航结构"
        />
        <small id={hintId}>
          {project
            ? <>在项目目录中工作：<code>{project.directories[0]?.path}</code></>
            : '在自己的临时目录里工作。'}
        </small>
      </div>
    </ConfirmCard>
  );
}
