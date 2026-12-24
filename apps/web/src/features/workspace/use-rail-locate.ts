import { useCallback, useLayoutEffect, useRef, type RefObject } from 'react';
import { railLocateScrollTop } from './rail-layout.js';

interface RailLocateOptions {
  scrollRef: RefObject<HTMLElement | null>;
  /** 侧栏对用户是否可见；由假变真即一次“打开”。 */
  visible: boolean;
  /** 外壳当前的工作区；列表内容可能晚一拍才跟上。 */
  workspaceId: string;
  /** 列表已跟上外壳，且其中有当前工作区所属的项目。 */
  targetListed: boolean;
  targetExpanded: boolean;
  /** 会话与终端都已有结果，分组高度不再因首次加载变化。 */
  dataReady: boolean;
  expandTarget: () => void;
}

interface PendingLocate {
  workspaceId: string;
  /** 首次找到目标时记下它原本是否展开；找到之前为 null。 */
  wasExpanded: boolean | null;
  /** 最近一次已知的滚动位置，与它不符的滚动来自用户。 */
  scrollTop: number;
}

/**
 * 每次打开侧栏时展开并定位当前项目。数据未就绪时随内容增高反复校正，就绪后结束；
 * 用户滚动、点击侧栏、切换工作区或收起侧栏都会取消本次定位。
 */
export function useRailLocate(options: RailLocateOptions) {
  const { scrollRef, visible, workspaceId, targetListed, targetExpanded, dataReady, expandTarget } = options;
  const wasVisible = useRef(false);
  const pending = useRef<PendingLocate | null>(null);

  // 不设依赖：等待期间任何一次内容更新都可能改变目标位置，须在绘制前校正；没有待办时直接返回。
  useLayoutEffect(() => {
    const scroll = scrollRef.current;
    if (!scroll) return;

    if (wasVisible.current !== visible) {
      wasVisible.current = visible;
      pending.current = visible ? { workspaceId, wasExpanded: null, scrollTop: scroll.scrollTop } : null;
    }
    if (pending.current && pending.current.workspaceId !== workspaceId) pending.current = null;

    const current = pending.current;
    if (!current || !targetListed) return;

    current.wasExpanded ??= targetExpanded;
    if (!targetExpanded) {
      // 展开后的重新渲染会再次进入这里，届时按展开后的高度滚动。
      expandTarget();
      return;
    }

    const group = scroll.querySelector<HTMLElement>(`.rail-group[data-workspace-id="${CSS.escape(workspaceId)}"]`);
    if (!group) return;

    const viewport = scroll.getBoundingClientRect();
    const rect = group.getBoundingClientRect();
    const next = railLocateScrollTop({
      scrollTop: scroll.scrollTop,
      viewportHeight: scroll.clientHeight,
      groupTop: rect.top - viewport.top + scroll.scrollTop,
      groupHeight: rect.height,
      wasExpanded: current.wasExpanded,
    });
    if (next !== scroll.scrollTop) scroll.scrollTop = next;
    current.scrollTop = scroll.scrollTop;

    if (dataReady) pending.current = null;
  });

  const cancel = useCallback(() => { pending.current = null; }, []);
  const handleScroll = useCallback((scrollTop: number) => {
    if (pending.current && Math.abs(scrollTop - pending.current.scrollTop) > 1) pending.current = null;
  }, []);

  return { cancel, handleScroll };
}
