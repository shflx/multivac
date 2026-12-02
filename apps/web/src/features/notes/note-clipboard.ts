/** 兼容 HTTP 与剪贴板 API 受限时的复制。选区放在编辑器外，避免正文复制规则改写内容。 */
export async function copyNoteText(text: string, anchor: HTMLElement, html?: string): Promise<boolean> {
  const document = anchor.ownerDocument;
  const data = { 'text/plain': text, ...(html === undefined ? {} : { 'text/html': html }) };
  try {
    const clipboard = document.defaultView?.navigator.clipboard;
    if (clipboard?.write && typeof ClipboardItem !== 'undefined') {
      const blobs = Object.fromEntries(Object.entries(data).map(([type, value]) => [type, new Blob([value], { type })]));
      await clipboard.write([new ClipboardItem(blobs)]);
      return true;
    }
  } catch {
    // 系统拒绝 Clipboard API 时，尝试同一次用户操作中的选区复制。
  }
  if (!anchor.isConnected) return false;
  const active = document.activeElement;
  const selection = document.getSelection();
  const ranges = Array.from({ length: selection?.rangeCount ?? 0 }, (_, index) => selection!.getRangeAt(index).cloneRange());
  const field = document.createElement('textarea');
  field.value = text || ' ';
  field.readOnly = true;
  field.style.cssText = 'position:fixed;inset:0 auto auto 0;opacity:0;pointer-events:none';
  field.addEventListener('copy', event => {
    if (!event.clipboardData) return;
    for (const [type, value] of Object.entries(data)) event.clipboardData.setData(type, value);
    event.preventDefault();
  });
  // 模态框外的元素无法聚焦。历史预览在同一个对话框内临时建立选区。
  (anchor.closest('dialog') ?? document.body).append(field);
  try {
    field.focus({ preventScroll: true });
    field.select();
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    field.remove();
    if (active instanceof HTMLElement && active.isConnected) active.focus({ preventScroll: true });
    selection?.removeAllRanges();
    for (const range of ranges) selection?.addRange(range);
  }
}
