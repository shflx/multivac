/** 每栏至少留 360px 阅读空间，停靠导航占 220px。 */
export const WORKSPACE_RAIL_WIDTH = 220;
export const WORKSPACE_READABLE_COLUMN_WIDTH = 360;
export function railIsCrowded(width: number, columns: number): boolean {
  return (width - WORKSPACE_RAIL_WIDTH) / columns < WORKSPACE_READABLE_COLUMN_WIDTH;
}
export const RAIL_STORAGE_KEY = 'multivac.workspace.rail';
export function rememberedRailOpen(): boolean {
  try { return localStorage.getItem(RAIL_STORAGE_KEY) !== 'closed'; }
  catch { return true; }
}

export interface RailLocateGeometry {
  scrollTop: number;
  viewportHeight: number;
  /** 项目分组（标题与内容）在滚动内容中的位置。 */
  groupTop: number;
  groupHeight: number;
  /** 打开侧栏前项目是否已经展开。 */
  wasExpanded: boolean;
}

/** 定位项目分组所需的最小滚动：尽量露出整组，放不下时标题对齐顶部。 */
export function railLocateScrollTop({ scrollTop, viewportHeight, groupTop, groupHeight, wasExpanded }: RailLocateGeometry): number {
  const groupBottom = groupTop + groupHeight;
  const viewportBottom = scrollTop + viewportHeight;

  // 原本就展开并占据大部分视口时，用户正在其中阅读，保持原位。
  const visibleHeight = Math.min(groupBottom, viewportBottom) - Math.max(groupTop, scrollTop);
  if (wasExpanded && visibleHeight > viewportHeight / 2) return scrollTop;

  if (groupHeight >= viewportHeight || groupTop < scrollTop) return groupTop;
  if (groupBottom > viewportBottom) return groupBottom - viewportHeight;
  return scrollTop;
}
