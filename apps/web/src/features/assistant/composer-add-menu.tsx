import { useEffect, useRef, useState } from 'react';
import { ImageIcon, FilePlus, Plus } from 'lucide-react';
import { ImageInput } from './image-input.js';
import type { useImageDraft } from './image-draft.js';
import './composer-add-menu.css';

type ImageDraft = ReturnType<typeof useImageDraft>;

/**
 * 输入区“+”：只负责添加图片和文件。只有图片时保持一次点击直接选图；
 * 可附加文件时展开为两项菜单。
 */
export function ComposerAddMenu({ draft, files }: { draft: ImageDraft; files?: { disabled: boolean; add(files: File[]): void } }) {
  const [open, setOpen] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const input = useRef<HTMLInputElement>(null), root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    root.current?.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')?.focus();
    const close = (event: PointerEvent) => { if (!root.current?.contains(event.target as Node)) setOpen(false); };
    document.addEventListener('pointerdown', close);
    return () => document.removeEventListener('pointerdown', close);
  }, [open]);
  if (!files) return <ImageInput draft={draft} />;

  return <div className="composer-add" ref={root}>
    <input ref={fileInput} type="file" multiple hidden aria-label="选择附件文件" disabled={files.disabled} onChange={event => { files.add(Array.from(event.currentTarget.files ?? [])); event.currentTarget.value = ''; }} />
    <input ref={input} type="file" accept="image/png,image/jpeg,image/webp,image/gif" multiple hidden aria-label="选择图片文件" onChange={event => { draft.add(Array.from(event.currentTarget.files ?? [])); event.currentTarget.value = ''; }} />
    <button ref={trigger} type="button" className="icon-button composer-image-add" title="添加图片或文件" aria-label="添加图片或文件" aria-expanded={open} onClick={() => setOpen(value => !value)}><Plus aria-hidden="true" /></button>
    {open && <div className="composer-add-menu" role="menu" aria-label="添加图片或文件" onKeyDown={event => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); setOpen(false); trigger.current?.focus(); }
      if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
        event.preventDefault();
        const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)'));
        const index = items.findIndex(item => item === document.activeElement);
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : (index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
        items[next]?.focus();
      }
    }}>
      <button type="button" role="menuitem" onClick={() => { setOpen(false); input.current?.click(); }}><ImageIcon aria-hidden="true" /><span><strong>添加图片</strong><small>PNG、JPEG、WebP、GIF</small></span></button>
      <button type="button" role="menuitem" disabled={files.disabled} onClick={() => { setOpen(false); fileInput.current?.click(); }}><FilePlus aria-hidden="true" /><span><strong>添加文件</strong><small>作为任务输入附件</small></span></button>
    </div>}
  </div>;
}
