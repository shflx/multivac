import { Check, ChevronDown, Cloud, GitBranch, Search } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import type { GitBranches } from '@multivac/contracts';
import { currentRef, type useSessionGit } from './use-session-git.js';

type Browser = ReturnType<typeof useSessionGit>;
const detached = 'HEAD（分离）';
const short = (ref: string) => ref.replace(/^refs\/(heads|remotes)\//u, '');
const remote = (ref: string) => ref.startsWith('refs/remotes/');

function BranchName({ name }: { name: string }) {
  const prefix = name.startsWith('multivac-task-') ? 'multivac-task-' : '';
  const chars = Array.from(name.slice(prefix.length));
  const tail = chars.length > 12 ? chars.splice(-9).join('') : '';
  return <span className="git-ref-name" title={name}>
    <span><em>{prefix}</em>{chars.join('')}</span>{tail && <b>{tail}</b>}
  </span>;
}

export function BranchPicker({ browser, active }: { browser: Browser; active: string | null }) {
  const { catalog, filter, setFilter, options, choose, pickerError } = browser;
  const trigger = useRef<HTMLButtonElement>(null), menu = useRef<HTMLDivElement>(null);
  const open = filter !== null, id = useId();
  const [index, setIndex] = useState(-1);
  const close = () => { setFilter(null); trigger.current?.focus(); };
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !menu.current?.contains(event.target) && !trigger.current?.contains(event.target)) setFilter(null);
    };
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [open, setFilter]);
  useEffect(() => setIndex(-1), [options]);
  useEffect(() => { document.getElementById(`${id}-${index}`)?.scrollIntoView({ block: 'nearest' }); }, [id, index]);
  const name = active ? short(active) : catalog ? catalog.head.branch ?? detached : '选择分支';
  const tip = catalog?.selected?.tip ?? (catalog?.head.kind === 'commit' ? catalog.head.sha : '');
  const groups = [];
  if (options) {
    const { head, local, remote } = options;
    const virtual = head.kind === 'unborn' || !head.branch;
    const include = virtual && (head.branch ?? detached).toLowerCase().includes(filter?.toLowerCase() ?? '');
    groups.push({ label: '本地分支', total: local.total + Number(include), items: include ? [null, ...local.items].slice(0, 50) : local.items });
    groups.push({ label: '远程跟踪分支', ...remote });
  }
  const items = groups.flatMap(group => group.items);
  const pick = (row: GitBranches['selected']) => {
    if (options) choose(options, row);
    close();
  };
  return <>
    <button ref={trigger} className="git-ref-trigger" aria-expanded={open} aria-haspopup="dialog"
      title={`${name} · 只读查看，不切换分支`} aria-label={`查看分支：${name}`} onClick={() => setFilter(open ? null : '')}>
      {active && remote(active) ? <Cloud /> : <GitBranch />}<BranchName name={name} /><small>{tip.slice(0, 7)}</small><ChevronDown />
    </button>
    {open && <div ref={menu} className="git-ref-menu" role="dialog" aria-label="选择要查看的分支" onKeyDown={event => {
      if (event.nativeEvent.isComposing) return;
      if (event.key === 'Escape') { event.stopPropagation(); close(); }
      if (event.key === 'Enter' && items[index] !== undefined) pick(items[index]);
      if (items.length && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
        event.preventDefault();
        const step = event.key === 'ArrowDown' ? 1 : -1;
        setIndex(index < 0 && step < 0 ? items.length - 1 : (index + step + items.length) % items.length);
      }
    }}>
      <label><Search /><input autoFocus role="combobox" aria-expanded aria-controls={id} aria-label="筛选分支" placeholder="筛选分支"
        aria-activedescendant={index < 0 ? undefined : `${id}-${index}`} value={filter} maxLength={200} onChange={e => setFilter(e.target.value)} /></label>
      <div role="listbox" id={id} className="git-scroll">
        {!items.length && <div className="git-note">{pickerError || (options ? '没有匹配的分支' : '正在读取…')}</div>}
        {groups.map((group, i) => group.total > 0 && <section key={group.label}>
          <header>{group.label} {group.total}{i === 1 && <small>截至上次获取</small>}</header>
          {group.items.map(row => {
            const ref = row?.ref ?? null, selected = ref === active, position = items.indexOf(row);
            const label = ref ? short(ref) : options?.head.branch ?? detached;
            return <button role="option" tabIndex={-1} key={ref ?? 'HEAD'} id={`${id}-${position}`} aria-selected={selected}
              aria-label={label} title={label} data-active={position === index} onClick={() => pick(row)}>
              {i ? <Cloud /> : <GitBranch />}<BranchName name={label} />
              {options && (!row || ref === currentRef(options)) && <small>当前</small>}
              {row?.elsewhere && <small>其他工作树</small>}<span className="git-fill" />
              <small>{row?.tip.slice(0, 7)}</small>{selected && <Check />}
            </button>;
          })}
          {group.total > group.items.length && <div className="git-note">还有 {group.total - group.items.length} 个未显示，输入名称筛选</div>}
        </section>)}
      </div>
      <small>只读查看提交历史，不切换分支，不获取远程。</small>
    </div>}
  </>;
}

export function BranchContext({ browser }: { browser: Browser }) {
  const { catalog, history, choose } = browser;
  const row = catalog?.selected;
  if (!catalog || !row || currentRef(catalog) === row.ref) return null;
  const base = catalog.head.branch ?? detached;
  const comparison = history?.comparison;
  const back = () => {
    const { head } = catalog;
    const ref = currentRef(catalog);
    choose(catalog, head.kind === 'commit' && ref ? { ref, tip: head.sha, elsewhere: false } : null);
  };
  return <section className="git-ref-context" aria-label="正在查看的分支">
    <div>{remote(row.ref) ? <Cloud /> : <GitBranch />}<BranchName name={short(row.ref)} />
      <small>{remote(row.ref) ? '远程跟踪分支' : '本地分支'} · 非当前分支</small><span className="git-fill" />
      {comparison?.kind === 'exact' && <span>相对 <BranchName name={base} /> 领先 {comparison.ahead} · 落后 {comparison.behind}</span>}
      {comparison?.kind === 'limited' && <span>比较超过上限</span>}
      <button onClick={back}>回到 <BranchName name={base} /></button>
    </div>
    {row.elsewhere && <small>已在其他工作树检出，那里未提交的改动不在此显示。</small>}
    {remote(row.ref) && <small>截至上次获取。这里不会联网获取，远程之后的提交不在此显示。</small>}
  </section>;
}
