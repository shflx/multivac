import { useCallback, useEffect, useRef } from 'react';
import { useConfirm } from './confirm-card.js';

/**
 * 列表 + 详情页的切换拦截：详情按对象重新挂载，切走会丢掉输入中的草稿。
 * 详情报告是否有未保存的修改，切换前先经确认卡确认，放弃后才切换。
 */
export function useDiscardGuard(): { reportDirty: (dirty: boolean) => void; guard: (action: () => void) => Promise<void> } {
  const confirm = useConfirm();
  const dirtyRef = useRef(false);
  const reportDirty = useCallback((dirty: boolean) => { dirtyRef.current = dirty; }, []);
  const guard = useCallback(async (action: () => void) => {
    if (dirtyRef.current && !await confirm({
      title: '放弃未保存的更改？',
      description: '当前有未保存的更改，切换后这些更改会丢失。',
      tone: 'danger',
      confirmLabel: '放弃并切换',
      cancelLabel: '继续编辑',
    })) return;
    dirtyRef.current = false;
    action();
  }, [confirm]);
  return { reportDirty, guard };
}

/** 详情侧：把未保存状态报告给页面，卸载时撤回。 */
export function useReportDirty(dirty: boolean, report: (dirty: boolean) => void): void {
  useEffect(() => { report(dirty); }, [dirty, report]);
  useEffect(() => () => report(false), [report]);
}
