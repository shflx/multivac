import { useEffect, useRef, useState } from 'react';
import { ImageIcon, FilePlus, Folder, Hash, Plus } from 'lucide-react';
import { Tooltip } from '../../components/tooltip.js';
import { ImageInput } from './image-input.js';
import type { useImageDraft } from './image-draft.js';
import './composer-add-menu.css';

type ImageDraft = ReturnType<typeof useImageDraft>;

export function ComposerAddMenu({ draft, files, daily, project }: {
  draft: ImageDraft;
  files?: { disabled: boolean; add(files: File[]): void };
  daily?: { disabled: boolean; open(): void } | undefined;
  project?: { disabled: boolean; status: string; open(): void } | undefined;
}) {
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
  if (!files && !daily && !project) return <ImageInput draft={draft} />;
  const label = daily ? '添加材料' : '添加图片或文件';

  return <div className="composer-add" ref={root}>
    {files && <input ref={fileInput} type="file" multiple hidden aria-label="选择附件文件" disabled={files.disabled} onChange={event => { files.add(Array.from(event.currentTarget.files ?? [])); event.currentTarget.value = ''; }} />}
    <input ref={input} type="file" accept="image/png,image/jpeg,image/webp,image/gif" multiple hidden aria-label="选择图片文件" onChange={event => { draft.add(Array.from(event.currentTarget.files ?? [])); event.currentTarget.value = ''; }} />
    <Tooltip content={label} side="top">
      <button ref={trigger} type="button" className="icon-button composer-image-add" aria-label={label} aria-expanded={open} onClick={() => setOpen(value => !value)}><Plus aria-hidden="true" /></button>
    </Tooltip>
    {open && <div className="composer-add-menu" role="menu" aria-label={label} onKeyDown={event => {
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
      {files && <button type="button" role="menuitem" disabled={files.disabled} onClick={() => { setOpen(false); fileInput.current?.click(); }}><FilePlus aria-hidden="true" /><span><strong>添加文件</strong><small>作为任务输入附件</small></span></button>}
      {daily && <button type="button" role="menuitem" disabled={daily.disabled} onClick={() => { setOpen(false); daily.open(); }}><Hash aria-hidden="true" /><span><strong>关联开发事项</strong><small>用作本轮消息的上下文</small></span></button>}
      {project && <button type="button" role="menuitem" disabled={project.disabled} onClick={() => { setOpen(false); project.open(); }}><Folder aria-hidden="true" /><span><strong>关联项目</strong><small>{project.status}</small></span></button>}
    </div>}
  </div>;
}
