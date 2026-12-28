import { useCallback, useEffect, useLayoutEffect, useRef, useState, type MutableRefObject } from 'react';
import { DEFAULT_WORKSPACE_ID, RECENT_WORKSPACE_ID, type AssistantQuote, type WorkspaceScene } from '@multivac/contracts';
import { windowId } from '../../data/window-id.js';
import { useWorkbenchEvents } from '../workbench/workbench-sync-provider.js';
import { isOwnDirectChange } from '../workbench/workbench-sync.js';
import type { WorkspaceViewReport } from '../assistant/current-view.js';
import { railIsCrowded, rememberedRailOpen, RAIL_STORAGE_KEY } from './rail-layout.js';
import { WorkspaceView } from './workspace-view.js';
import { WorkspaceRailHost, type WorkspaceRailController } from './workspace-rail.js';
import { rememberedProjectWorkspaceId, rememberedWorkspaceId, rememberWorkspaceId, workspaceIsGone } from './workspaces.js';
import { useWorkspaces, useWorkspaceSessions } from './workspace-sessions-provider.js';
import { TaskSessionView, rememberedTaskSessionId, rememberTaskSessionId } from '../tasks/task-session-view.js';

interface WorkspaceShellProps {
  /** 工作区是否正在显示。 */
  active: boolean;
  onManageModels: () => void;
  /** 从别处（设置 · 归档页、对话、Multivac 的导航）打开的会话或工作区；id 递增表示一次新的打开。 */
  openRequest: WorkspaceOpenRequest | null;
  onNavigate: (target: WorkspaceTarget) => Promise<boolean>;
  onOpenResult: (id: number, arrived: boolean) => void;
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
  /** 应用顶栏中工作区归属项目面包屑的位置。 */
  contextSlot?: HTMLElement | null;
  /** 应用顶栏中工作区布局控件的位置。 */
  layoutSlot?: HTMLElement | null;
}

/**
 * 在工作区打开：切到 workspaceId 这个工作区，并把输入焦点交给 sessionId 这个会话（为 null 时只切换工作区）。
 * layout 为 focus 时聚焦查看这个会话（界面上的“在工作区打开”）；为 keep 时不改现场（Multivac 已在服务端排好，
 * 现场随推送应用）。
 */
export interface WorkspaceTarget {
  workspaceId: string;
  sessionId: string | null;
  layout: 'focus' | 'keep' | 'navigate';
  draftCursorAtEnd?: boolean;
}

export interface WorkspaceOpenRequest extends WorkspaceTarget {
  id: number;
  prepared: WorkspaceScene;
}

/**
 * 工作区外壳：当前工作区的会话区。Multivac 侧栏由应用外壳统一提供（工作区与管理共用），
 * 这里只报告当前焦点会话并转交“交给 Multivac”。
 *
 * 当前工作区记在本机，下次进入时回到这里。切换工作区时整个会话区按新工作区重建：
 * 离开的工作区先保存现场，进入的工作区读回自己的现场（本页已打开过的直接用本页记下的最新现场）。
 * 侧栏与全局 Multivac 不随工作区变化。
 */
export function WorkspaceShell({
  active, onManageModels, openRequest, onNavigate, onOpenResult, onFocusChange, onHandToMultivac, onViewChange, railToggleRef, onRailVisibleChange, resetRef, contextSlot = null, layoutSlot = null,
}: WorkspaceShellProps) {
  const { sessions } = useWorkspaceSessions();
  const { workspaces } = useWorkspaces();
  const [currentTaskSessionId, setCurrentTaskSessionId] = useState(rememberedTaskSessionId);
  const target = openRequest?.sessionId ? sessions?.find(item => item.sessionId === openRequest.sessionId && !item.archivedAt) : null;
  const missingSession = !!openRequest?.sessionId && !target;
  const taskSessionId = target?.taskId ? target.sessionId : currentTaskSessionId;
  const [taskView, setTaskView] = useState<WorkspaceViewReport | null>(null);
  const [workspaceView, setWorkspaceView] = useState<WorkspaceViewReport | null>(null);
  const [workspaceFocus, setWorkspaceFocus] = useState<{ sessionId: string; title: string } | null>(null);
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
    // 并排栏的标题拖拽会在工作区内部停止事件传播，浮层应先识别外部按下。
    document.addEventListener('pointerdown', dismiss, true);
    return () => { window.removeEventListener('keydown', keydown, true); document.removeEventListener('pointerdown', dismiss, true); };
  }, [active, railPeeking, taskSessionId, toggleRail, closePeek]);
  const [workspaceId, setWorkspaceId] = useState(() => {
    return openRequest && !missingSession && !target?.taskId ? openRequest.workspaceId : rememberedWorkspaceId();
  });
  // 启动时沿用记住的工作区，未经打开请求；这里补记最后的项目，保证从最近返回时回到它。
  useEffect(() => { if (workspaceId !== RECENT_WORKSPACE_ID) rememberWorkspaceId(workspaceId); }, [workspaceId]);
  // 本页各工作区的最新现场（带服务端版本）：切回来时直接恢复，不必等离开时的保存与重新读取往返。
  const [sceneCache] = useState(() => new Map<string, WorkspaceScene>());
  const [pendingOpen, setPendingOpen] = useState<WorkspaceOpenRequest | null>(null);
  const handledOpenRef = useRef(0);
  const navigateRef = useRef(onNavigate);
  navigateRef.current = onNavigate;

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

  // 正在看的项目被删除（可能来自其他窗口）时回到默认工作区。只换工作区内容，不经导航：窗口可能正停在管理页。
  useLayoutEffect(() => {
    if (!workspaceIsGone(workspaces, workspaceId)) return;
    sceneCache.delete(workspaceId);
    rememberWorkspaceId(DEFAULT_WORKSPACE_ID);
    setPendingOpen(null);
    setWorkspaceId(DEFAULT_WORKSPACE_ID);
  }, [workspaces, workspaceId, sceneCache]);
  // 正在看的任务会话随项目归档时同样回到工作区。
  const taskWorkspaceId = sessions?.find((session) => session.sessionId === currentTaskSessionId)?.workspaceId;
  useLayoutEffect(() => {
    if (taskWorkspaceId && workspaceIsGone(workspaces, taskWorkspaceId)) setCurrentTaskSessionId(null);
  }, [workspaces, taskWorkspaceId]);

  const switchWorkspace = useCallback((id: string) => navigateRef.current({ workspaceId: id, sessionId: null, layout: 'keep' }), []);

  useLayoutEffect(() => {
    if (!openRequest || openRequest.id <= handledOpenRef.current) return;
    handledOpenRef.current = openRequest.id;
    if (missingSession) {
      onOpenResult(openRequest.id, false);
      return;
    }
    // 任务视图已按同一份会话快照挂载；不以可能来自上次访问的侧栏报告作为回执。
    if (target?.taskId) {
      setCurrentTaskSessionId(target.sessionId);
      onOpenResult(openRequest.id, true);
      return;
    }
    const cached = sceneCache.get(openRequest.workspaceId);
    if (!cached || cached.revision < openRequest.prepared.revision) sceneCache.set(openRequest.workspaceId, openRequest.prepared);
    rememberWorkspaceId(openRequest.workspaceId);
    setWorkspaceId(openRequest.workspaceId);
    setCurrentTaskSessionId(null);
    setPendingOpen(openRequest);
  }, [openRequest, target, missingSession, sceneCache, onOpenResult]);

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
          <WorkspaceRailHost controllerRef={railControllerRef} visible={active && !taskSessionId && railVisible} shellWorkspaceId={workspaceId} />
        </div>
        {!railVisible && (
          <div className="workspace-rail-edge" onMouseEnter={openPeek} onClick={openPeek} aria-hidden="true" />
        )}
        <WorkspaceView
          key={workspaceId}
          workspaceId={workspaceId}
          onSwitchWorkspace={switchWorkspace}
          // 进入工作区时已记下最后的项目（见 rememberWorkspaceId），这里随工作区切换重新读取。
          lastProjectId={workspaceId === RECENT_WORKSPACE_ID ? rememberedProjectWorkspaceId() : workspaceId}
          contextSlot={contextSlot}
          layoutSlot={layoutSlot}
          sceneCache={sceneCache}
          active={active && !taskSessionId}
          railRef={railRef} railControllerRef={railControllerRef}
          railPinned={railPinned}
          railCrowded={crowded}
          onToggleRailPin={toggleRailPin}
          onCloseOverlay={closePeek}
          onChooseLayout={(count) => { if (railIsCrowded(width, count) && railVisible) setRailPeek('unpinned'); }}
          onManageModels={onManageModels}
          openRequest={!taskSessionId && pendingOpen?.workspaceId === workspaceId ? pendingOpen : null}
          onOpenHandled={(id) => { onOpenResult(id, true); setPendingOpen(null); }}
          onFocusChange={setWorkspaceFocus}
          onHandToMultivac={onHandToMultivac}
          onOpenSession={(workspaceId, sessionId) => void onNavigate({ workspaceId, sessionId, layout: 'navigate' })}
          onViewChange={reportView}
          {...(resetRef ? { resetRef } : {})}
        />
      </div>
      {taskSessionId && <TaskSessionView key={taskSessionId} sessionId={taskSessionId} active={active}
        onReturn={() => void switchWorkspace(workspaceId)} onManageModels={onManageModels} onHandToMultivac={onHandToMultivac} onViewChange={setTaskView} />}
    </div>
  );
}
