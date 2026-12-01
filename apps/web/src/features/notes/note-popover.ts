/**
 * 浮层在正文滚动区内选择空间较充足的一侧，过长时自身滚动。
 * align 决定浮层与触发器的左边缘还是右边缘对齐。
 */
export function fitNotePopover(trigger: HTMLElement, items: HTMLElement, align: 'start' | 'end' = 'end') {
  // 先让浮层脱离文档流，避免首次展开时以 static 撑偏触发按钮导致锚点坐标错位。
  items.style.position = 'fixed';
  items.style.top = '0'; items.style.left = '0';
  items.style.right = 'auto'; items.style.bottom = 'auto';
  const regions = ['.note-document-scroll', '.notes-detail'].map(selector => trigger.closest(selector)?.getBoundingClientRect());
  const top = Math.max(0, ...regions.map(rect => rect?.top ?? 0)) + 8;
  const bottom = Math.min(window.innerHeight, ...regions.map(rect => rect?.bottom ?? window.innerHeight)) - 8;
  const anchor = trigger.getBoundingClientRect();
  const below = Math.max(0, bottom - anchor.bottom - 4), above = Math.max(0, anchor.top - top - 4);
  const upward = below < items.scrollHeight && above > below;
  const height = Math.min(items.scrollHeight + 2, upward ? above : below);
  const origin = items.getBoundingClientRect();
  const left = align === 'start' ? anchor.left : anchor.right - origin.width;
  items.style.top = `${(upward ? anchor.top - 4 - height : anchor.bottom + 4) - origin.top}px`;
  items.style.left = `${Math.max(8, Math.min(left, window.innerWidth - origin.width - 8)) - origin.left}px`;
  items.style.maxHeight = `${height}px`;
  items.style.overflowY = 'auto';
}
