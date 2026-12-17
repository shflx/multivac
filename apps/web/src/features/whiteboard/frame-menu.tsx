import { MainMenu } from '@excalidraw/excalidraw';
import { Maximize, Search, SquareDashed } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Tooltip } from '../../components/tooltip.js';
import { filterFrames, label, type Frame } from './frame-index.js';

export function FrameMenu({ frames, current, go }: { frames: Frame[]; current: Frame | undefined; go: (id?: string) => void }) {
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [query, search] = useState('');
  useEffect(() => {
    if (!open) return;
    const outside = (e: PointerEvent) => { if (e.target instanceof Node && !root.current?.contains(e.target)) setOpen(false); };
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [open]);
  function close() { setOpen(false); button.current?.focus(); }
  const visible = filterFrames(frames, query);
  return <div ref={root} className="wb-float" onKeyDown={event => {
    event.stopPropagation();
    if (event.key === 'Escape') { event.preventDefault(); if (query) search(''); else close(); }
  }}>
    <Tooltip content="画框导航"><button ref={button} className="wb-toolbar-button" aria-expanded={open} aria-haspopup="dialog"
      onClick={() => { search(''); setOpen(!open); }}><SquareDashed size={15}/>
      <span className="wb-float-label">{current ? label(current) : '画框'}</span><small>{frames.length}</small>
    </button></Tooltip>
    {open && <div role="dialog" aria-label="画框导航" className="dropdown-menu wb-popover">
      <div className="Island dropdown-menu-container">
        <label className="wb-frames-search"><Search size={14}/><input autoFocus type="search" placeholder="搜索画框" aria-label="搜索画框名称"
          value={query} onChange={event => search(event.target.value)} /></label>
        {visible.map(f => <button key={f.id} title={label(f)} aria-current={current?.id === f.id ? 'location' : undefined}
          className="dropdown-menu-item dropdown-menu-item-base" onClick={() => { close(); go(f.id); }}>
          <span className="wb-float-label">{label(f)}</span></button>)}
        {!visible.length && <p>{frames.length ? '没有名称匹配的画框' : '还没有画框。用画框工具（F）圈出一块内容，它会自动出现在这里。'}</p>}
        <MainMenu.Separator />
        <button className="dropdown-menu-item dropdown-menu-item-base" onClick={() => { close(); go(); }}><Maximize size={14}/>查看全部内容</button>
      </div>
    </div>}
  </div>;
}
