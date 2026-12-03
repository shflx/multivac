import { useCallback, useSyncExternalStore } from 'react';

/**
 * 窄屏的判定（与原型一致）：视口不超过 760px。窄屏只保留 Multivac 首页，
 * 工作区与管理改为“请在桌面使用”的提示，不做窄屏自适应排版。
 */
export const NARROW_VIEWPORT_QUERY = '(max-width: 760px)';

/** 媒体查询当前是否命中，随窗口变化实时更新。 */
export function useMediaQuery(query: string): boolean {
  const subscribe = useCallback((onChange: () => void) => {
    const list = window.matchMedia(query);
    list.addEventListener('change', onChange);
    return () => list.removeEventListener('change', onChange);
  }, [query]);
  return useSyncExternalStore(subscribe, () => window.matchMedia(query).matches);
}

/** 当前视口是否为窄屏，随窗口宽度变化实时更新。 */
export function useNarrowViewport(): boolean {
  return useMediaQuery(NARROW_VIEWPORT_QUERY);
}
