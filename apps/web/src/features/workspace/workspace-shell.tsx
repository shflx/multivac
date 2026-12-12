import { useCallback, useEffect, useRef, useState, type MutableRefObject } from 'react';
import type { AssistantQuote, WorkspaceScene } from '@multivac/contracts';
import { windowId } from '../../data/window-id.js';
import { useWorkbenchEvents } from '../workbench/workbench-sync-provider.js';
import { isOwnDirectChange } from '../workbench/workbench-sync.js';
import type { WorkspaceViewReport } from '../assistant/current-view.js';
import { railIsCrowded, rememberedRailOpen, RAIL_STORAGE_KEY } from './rail-layout.js';
import { WorkspaceView } from './workspace-view.js';
import { WorkspaceRailHost, type WorkspaceRailController } from './workspace-rail.js';
import { rememberedWorkspaceId, rememberWorkspaceId } from './workspaces.js';
import { useWorkspaceSessions } from './workspace-sessions-provider.js';
import { TaskSessionView, rememberedTaskSessionId, rememberTaskSessionId } from '../tasks/task-session-view.js';

interface WorkspaceShellProps {
  /** 工作区是否正在显示。 */
  active: boolean;
  onManageModels: () => void;
  /** 从别处（设置 · 归档页、对话、Multivac 的导航）打开的会话或工作区；id 递增表示一次新的打开。 */
  openRequest?: WorkspaceOpenRequest | null;
  /** 当前焦点会话变化时报告给外壳：Multivac 侧栏据此提示“正在看”，并在发送时作为上下文。 */
  onFocusChange: (focus: { sessionId: string; title: string } | null) => void;
  /** 把会话中选中的内容交给 Multivac：外壳展开侧栏并把引用写入侧栏输入区。 */
  onHandToMultivac: (quote: AssistantQuote) => void;
  /** 当前工作区与界面呈现的现场变化时报告给外壳：向 Multivac 发送消息时作为当前视图带上。 */
  onViewChange?: (report: WorkspaceViewReport) => void;
  railToggleRef?: MutableRefObject<(() => void) | null>;
  onRailVisibleChange?: (visible: boolean) => void;
  /** 当前工作区发起重置会话的入口（快速跳转使用）；工作区显示时由工作区视图填入。 */
  resetRef?: MutableRefObject<((sessionId: string) => void) | null>;
}

/**
 * 在工作区打开：切到 workspaceId 这个工作区，并把输入焦点交给 sessionId 这个会话（为 null 时只切换工作区）。
 * layout 为 focus 时聚焦查看这个会话（界面上的“在工作区打开”）；为 keep 时不改现场（Multivac 已在服务端排好，
 * 现场随推送应用）。
 */
export interface WorkspaceOpenRequest {
  id: number;
  workspaceId: string;
  sessionId: string | null;
  layout: 'focus' | 'keep' | 'navigate';
  draftCursorAtEnd?: boolean;
}

/**
 * 工作区外壳：当前工作区的会话区。Multivac 侧栏由应用外壳统一提供（工作区与管理共用），
 * 这里只报告当前焦点会话并转交“交给 Multivac”。
 *
 * 当前工作区记在本机，下次进入时回到这里。切换工作区时整个会话区按新工作区重建：
 * 离开的工作区先保存现场，进入的工作区读回自己的现场（本页已打开过的直接用本页记下的最新现场）。
 * 侧栏与全局 Multivac 不随工作区变化。
 */
export function WorkspaceShell(props: WorkspaceShellProps) { return <WorkspaceShellContent {...props} />; }

function WorkspaceShellContent({
  active, onManageModels, openRequest = null, onFocusChange, onHandToMultivac, onViewChange, railToggleRef, onRailVisibleChange, resetRef,
}: WorkspaceShellProps) {
  const { sessions, ensureLoaded } = useWorkspaceSessions();
  const [taskSessionId, setTaskSessionId] = useState(rememberedTaskSessionId);
  const [taskView, setTaskView] = useState<WorkspaceViewReport | null>(null);
  const [workspaceView, setWorkspaceView] = useState<WorkspaceViewReport | null>(null);
  const [workspaceFocus, setWorkspaceFocus] = useState<{ sessionId: string; title: string } | null>(null);
  const [navigationError, setNavigationError] = useState('');
  const rootRef = useRef<HTMLDivElement>(null);
  const railRef = useRef<HTMLDivElement>(null);
  const railControllerRef = useRef<WorkspaceRailController>(null);
  const [width, setWidth] = useState(window.innerWidth);
  const [columns, setColumns] = useState(1);
  const [railOpen, setRailOpen] = useState(rememberedRailOpen);
  // 浮层展开来源：边缘悬停播放轻滑入场；点击取消固定则原地转为浮层，不重播入场动画避免闪烁。
  const [railPeek, setRailPeek] = useState<'closed' | 'hover' | 'unpinned'>('closed');
  const peekCloseTimer = useRef<number | null>(null);
  const crowded = railIsCrowded(width, columns);
  const railPinned = !crowded && railOpen;
  const railPeeking = !railPinned && railPeek !== 'closed';
  const railVisible = railPinned || railPeeking;

  const clearPeekClose = useCallback(() => {
    if (peekCloseTimer.current !== null) {
      window.clearTimeout(peekCloseTimer.current);
      peekCloseTimer.current = null;
    }
  }, []);

  const openPeek = useCallback(() => {
    clearPeekClose();
    setRailPeek('hover');
  }, [clearPeekClose]);

  const closePeek = useCallback(() => {
    clearPeekClose();
    setRailPeek('closed');
  }, [clearPeekClose]);

  const scheduleClosePeek = useCallback(() => {
    clearPeekClose();
    peekCloseTimer.current = window.setTimeout(() => {
      peekCloseTimer.current = null;
      // 浮层中打开了侧栏菜单或弹窗时暂不收起，避免鼠标移到浮层菜单后侧栏消失。
      if (document.querySelector('.rail-menu, .rail-create-menu, [aria-modal="true"]')) return;
      setRailPeek('closed');
    }, 160);
  }, [clearPeekClose]);

  const toggleRail = useCallback(() => {
    clearPeekClose();
    if (crowded) {
      setRailPeek((value) => (value === 'closed' ? 'hover' : 'closed'));
      return;
    }
    setRailPeek('closed');
    setRailOpen((value) => !value);
  }, [clearPeekClose, crowded]);

  const toggleRailPin = useCallback(() => {
    clearPeekClose();
    if (crowded) {
      setRailPeek('closed');
      return;
    }
    if (railOpen) {
      setRailOpen(false);
      setRailPeek('unpinned');
    } else {
      setRailOpen(true);
      setRailPeek('closed');
    }
  }, [clearPeekClose, crowded, railOpen]);

  useEffect(() => clearPeekClose, [clearPeekClose]);
  useEffect(() => {
    if (railToggleRef) railToggleRef.current = taskSessionId ? null : toggleRail;
    onRailVisibleChange?.(!taskSessionId && railVisible);
  }, [railVisible, railToggleRef, onRailVisibleChange, taskSessionId, toggleRail]);
  useEffect(() => {
    try { localStorage.setItem(RAIL_STORAGE_KEY, railOpen ? 'open' : 'closed'); } catch { /* 本机存储禁用时仍可使用。 */ }
  }, [railOpen]);
  useEffect(() => {
    if (!active || railPinned) {
      clearPeekClose();
      setRailPeek('closed');
    }
  }, [active, railPinned, clearPeekClose]);
  useEffect(() => {
    const node = rootRef.current;
    if (!node) return;
    const observer = new ResizeObserver(() => { if (node.clientWidth) setWidth(node.clientWidth); });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (!active || taskSessionId) return;
    const keydown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || [...document.querySelectorAll('[aria-modal="true"], .rail-menu, .rail-create-menu')].some((node) => node.checkVisibility())) return;
      if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'b') {
        event.preventDefault(); toggleRail();
      } else if (railPeeking && event.key === 'Escape'
        && !(event.target instanceof Element && event.target.closest('.workspace-rail input, .workspace-rail textarea'))
        && ![...document.querySelectorAll('[role="menu"], [role="dialog"]')].some((node) => node.checkVisibility())) {
        event.preventDefault(); event.stopPropagation(); closePeek();
      }
    };
    const dismiss = (event: PointerEvent) => {
      if (!railPeeking) return;
      const target = event.target;
      if (!(target instanceof Element) || target.closest('.workspace-rail-wrap, .rail-menu, .rail-create-menu, [role="dialog"], .workspace-rail-edge')) return;
      closePeek();
    };
    window.addEventListener('keydown', keydown, true);
    document.addEventListener('pointerdown', dismiss);
    return () => { window.removeEventListener('keydown', keydown, true); document.removeEventListener('pointerdown', dismiss); };
  }, [active, railPeeking, taskSessionId, toggleRail, closePeek]);
  const [workspaceId, setWorkspaceId] = useState(rememberedWorkspaceId);
  // 本页各工作区的最新现场（带服务端版本）：切回来时直接恢复，不必等离开时的保存与重新读取往返。
  const [sceneCache] = useState(() => new Map<string, WorkspaceScene>());
  // 尚未处理的打开请求：先切到会话所在的工作区，由该工作区读完现场后聚焦。
  const [pendingOpen, setPendingOpen] = useState<WorkspaceOpenRequest | null>(null);
  const handledOpenRef = useRef(0);
  // 工作区内发起的打开（如归入项目后到项目中打开）用负数 id，与外部打开请求的递增 id 互不冲突。
  const localOpenRef = useRef(0);

  // 不在显示的工作区也可能被别处改动：记下的现场随之更新（本窗口离开时自己保存的，只更新版本），
  // 切回来时看到的是最新现场；事件流重连后不再信任记下的现场，切回来时重新读取。当前工作区由视图自己处理。
  useWorkbenchEvents((event) => {
    if (event.type === 'workbench.connected') {
      for (const id of [...sceneCache.keys()]) if (id !== workspaceId) sceneCache.delete(id);
      return;
    }
    if (event.type !== 'scene.changed' || event.scene.workspaceId === workspaceId) return;
    const cached = sceneCache.get(event.scene.workspaceId);
    if (!cached || cached.revision >= event.scene.revision) return;
    sceneCache.set(event.scene.workspaceId, isOwnDirectChange(event.origin, windowId())
      ? { ...cached, revision: event.scene.revision }
      : event.scene);
  });

  /** 切换当前工作区并记在本机；会话区随之按新工作区重建。 */
  const switchWorkspace = useCallback((id: string) => {
    rememberWorkspaceId(id);
    setWorkspaceId(id);
  }, []);

  useEffect(() => {
    if (!openRequest || openRequest.id === handledOpenRef.current) return;
    if (!sessions) {
      void ensureLoaded().catch(reason => setNavigationError(reason instanceof Error ? reason.message : '会话读取失败。'));
      return;
    }
    handledOpenRef.current = openRequest.id;
    const target = sessions.find(session => session.sessionId === openRequest.sessionId);
    setNavigationError('');
    if (target?.taskId) {
      setTaskSessionId(target.sessionId);
      setPendingOpen(null);
      return;
    }
    setTaskSessionId(null);
    switchWorkspace(openRequest.workspaceId);
    setPendingOpen(openRequest);
  }, [openRequest, sessions, ensureLoaded, switchWorkspace]);

  /** 工作区列表与跨工作区入口共用导航，任务会话单独查看。 */
  const openSession = useCallback((targetWorkspaceId: string, sessionId: string) => {
    const target = sessions?.find(session => session.sessionId === sessionId);
    if (target?.taskId) {
      setTaskSessionId(sessionId);
      return;
    }
    setTaskSessionId(null);
    localOpenRef.current -= 1;
    switchWorkspace(targetWorkspaceId);
    setPendingOpen({ id: localOpenRef.current, sessionId, workspaceId: targetWorkspaceId, layout: 'navigate' });
  }, [sessions, switchWorkspace]);

  const reportView = useCallback((report: WorkspaceViewReport) => {
    if (report.scene) setColumns(report.scene.viewMode === 'parallel' ? report.scene.parallelCount : 1);
    setWorkspaceView(report);
  }, []);

  useEffect(() => {
    rememberTaskSessionId(active ? taskSessionId : null);
  }, [active, taskSessionId]);

  // 上报的是实际可见的会话；后台保留的工作区现场不冒充任务视图，也不写回任务布局。
  useEffect(() => {
    if (taskSessionId) {
      const task = sessions?.find(session => session.sessionId === taskSessionId && session.taskId && !session.archivedAt);
      onFocusChange(task ? { sessionId: task.sessionId, title: task.title } : null);
      onViewChange?.(task && taskView?.scene?.focusedSessionId === taskSessionId ? taskView : { workspaceId, scene: null });
    } else {
      onFocusChange(workspaceFocus);
      if (workspaceView) onViewChange?.(workspaceView);
    }
  }, [taskSessionId, taskView, workspaceView, workspaceFocus, workspaceId, sessions, onFocusChange, onViewChange]);

  return (
    <div className="workspace-shell" ref={rootRef}>
      <div className="workspace-page" hidden={!!taskSessionId}>
        <div
          className={`workspace-rail-wrap${railPeeking ? ' overlay' : ''}${railPeeking && railPeek === 'hover' ? ' animated' : ''}`}
          ref={railRef}
          hidden={!railVisible}
          onMouseEnter={railPeeking ? clearPeekClose : undefined}
          onMouseLeave={railPeeking ? scheduleClosePeek : undefined}
        >
          <WorkspaceRailHost controllerRef={railControllerRef} />
        </div>
        {!railVisible && (
          <div className="workspace-rail-edge" onMouseEnter={openPeek} onClick={openPeek} aria-hidden="true" />
        )}
        <WorkspaceView
          key={workspaceId}
          workspaceId={workspaceId}
          onSwitchWorkspace={switchWorkspace}
          sceneCache={sceneCache}
          active={active && !taskSessionId}
          railRef={railRef} railControllerRef={railControllerRef}
          railPinned={railPinned}
          railCrowded={crowded}
          onToggleRailPin={toggleRailPin}
          onCloseOverlay={closePeek}
          onChooseLayout={(count) => { if (railIsCrowded(width, count) && railVisible) setRailPeek('unpinned'); }}
          onManageModels={onManageModels}
          openRequest={pendingOpen?.workspaceId === workspaceId ? pendingOpen : null}
          onOpenHandled={() => setPendingOpen(null)}
          onFocusChange={setWorkspaceFocus}
          onHandToMultivac={onHandToMultivac}
          onOpenSession={openSession}
          onViewChange={reportView}
          {...(resetRef ? { resetRef } : {})}
        />
      </div>
      {navigationError && <p role="alert">{navigationError}</p>}
      {taskSessionId && <TaskSessionView key={taskSessionId} sessionId={taskSessionId} active={active}
        onReturn={() => setTaskSessionId(null)} onManageModels={onManageModels} onHandToMultivac={onHandToMultivac} onViewChange={setTaskView} />}
    </div>
  );
}
