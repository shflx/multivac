import { ChevronDown, ChevronRight, ChevronUp, Columns2, Copy, FileText, GitBranch, Maximize2, MessageSquare, PanelLeft, RefreshCw, Search, X } from 'lucide-react';
import { useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import type { GitDetail, GitFile, GitGroup } from '@multivac/contracts';
import type { GitScene } from './git-scene.js';
import { GitDiffView } from './git-diff.js';
import { useSessionGit, type UpdateGit } from './use-session-git.js';
import '../../styles/workspace-git.css';

const groups = [ ['unstaged', '未暂存', '暂存区 → 工作区'], ['staged', '已暂存', 'HEAD → 暂存区'], ['untracked', '未跟踪', '尚未纳入 Git'] ] as const;
function Stat({ file }: { file: GitFile }) {
  const s = file.stat;
  return s.kind === 'text' ? <span className="git-stat"><b>+{s.additions}</b> <em>−{s.deletions}</em></span> : <small>{s.kind === 'binary' ? '二进制' : s.reason === 'limit' ? '超限' : '统计不可用'}</small>;
}
function FileRow({ file, group, active, onClick }: { file: GitFile; group?: GitGroup; active: boolean; onClick: () => void }) {
  const status = group === 'untracked' ? 'U' : file.status;
  const label = file.status === 'R' ? `${file.from} → ${file.path}` : file.path;
  return <button className="git-file" title={label} aria-label={label} aria-current={active} onClick={onClick}>
    <span className={`git-badge ${status}`}>{status}</span><span className="git-name">{file.path.split('/').at(-1)}</span>
    <small className="git-dir">{file.status === 'R' ? `← ${file.from}` : file.path.split('/').slice(0, -1).join('/')}</small><Stat file={file} />
  </button>;
}
function Overview({ detail, open }: { detail: GitDetail; open: (path: string) => void }) {
  const [copied, setCopied] = useState('');
  const total = detail.files.reduce((sum, { stat }) => stat.kind === 'text' ? { additions: sum.additions + stat.additions, deletions: sum.deletions + stat.deletions } : sum, { additions: 0, deletions: 0 });
  return <section className="git-overview"><h3>{detail.subject}</h3><p>{detail.body}{detail.messageLimited && '…（正文已截断）'}</p>
    <dl><dt>作者</dt><dd>{detail.author} · {detail.email}</dd><dt>时间</dt><dd>{new Date(detail.authoredAt).toLocaleString()}</dd>
      <dt>提交</dt><dd title={detail.sha}>{detail.sha.slice(0, 7)} <button aria-label="复制完整 SHA" onClick={() => void navigator.clipboard.writeText(detail.sha).then(() => setCopied('已复制'), () => setCopied('复制失败'))}><Copy />{copied}</button></dd>
      <dt>比较</dt><dd>{detail.base.kind === 'emptyTree' ? '空树 · 根提交' : `${detail.base.sha.slice(0, 7)} · ${detail.base.kind === 'firstParent' ? '合并提交，仅比较第一父提交' : '父提交'}`}</dd></dl>
    <h4>{detail.files.length} 个文件 · 文本合计 <span className="git-stat"><b>+{total.additions}</b> <em>−{total.deletions}</em></span></h4>{detail.files.map(file => <FileRow key={file.path} file={file} active={false} onClick={() => open(file.path)} />)}
  </section>;
}
interface Props {
  id: string; root: string; scene: GitScene; update: UpdateGit; expanded: boolean; onExpand: () => void; onReturn: () => void; onClose: () => void; onOpen: (path: string) => void;
}
export function GitBrowser({ id, root, scene, update, expanded, onExpand, onReturn, onClose, onOpen }: Props) {
  const { scope } = scene, spot = scene[scope];
  const { work, history, detail, diff, pending, error, notice, refresh, more } = useSessionGit(id, root, scene, update);
  const box = useRef<HTMLDivElement>(null), list = useRef<HTMLDivElement>(null), reader = useRef<HTMLDivElement>(null), toggle = useRef<HTMLButtonElement>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const observer = new ResizeObserver(([entry]) => setWidth(entry!.contentRect.width));
    observer.observe(box.current!); return () => observer.disconnect();
  }, []);
  const narrow = width < 620, [overlay, setOverlay] = useState(false);
  const showList = !spot.selected || (narrow ? overlay : scene.listOpen);
  const wide = width - (showList && !narrow ? 272 : 0) >= 860;
  const set = (fields: Partial<GitScene>) => update(s => ({ ...s, ...fields }));
  const select = (path: string | null, group?: GitGroup, sha = scene.history.selected?.sha) => {
    setOverlay(false);
    if (group && path) set({ work: { ...scene.work, selected: { path, group }, top: 0, left: 0 } });
    else if (sha) set({ history: { ...scene.history, selected: { sha, path }, top: 0, left: 0 } });
  };
  const filter = (query: string) => update(s => ({ ...s, [scope]: { ...s[scope], query, listTop: 0 } }));
  const scroll = (fields: { listTop: number } | { top: number; left: number }) => update(s => ({ ...s, [scope]: { ...s[scope], ...fields } }));
  useLayoutEffect(() => {
    if (list.current && (work || history)) list.current.scrollTop = spot.listTop;
  }, [scope, work, history, detail, showList]);
  useLayoutEffect(() => {
    if (reader.current && !pending) reader.current.scrollTo(spot.left, spot.top);
  }, [scope, diff, detail, pending]);
  const query = scene.work.query.toLowerCase();
  const rows = (work?.rows ?? []).filter(({ file }) => [file.path, file.status === 'R' ? file.from : ''].some(path => path.toLowerCase().includes(query)));
  const navigation: { file: GitFile; group?: GitGroup }[] = scope === 'work' ? rows.filter(r => !scene.work.collapsed.includes(r.group)) : (detail?.files ?? []).map(file => ({ file }));
  const index = navigation.findIndex(row => row.file.path === spot.selected?.path && row.group === (scope === 'work' ? scene.work.selected?.group : undefined));
  const move = (delta: number) => { const next = navigation[index + delta]; if (index >= 0 && next) select(next.file.path, next.group); };
  const keyboard = (event: KeyboardEvent) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Escape' && overlay) { setOverlay(false); toggle.current?.focus(); return; }
    if (event.target instanceof HTMLInputElement) return;
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    const delta = event.key === 'ArrowDown' ? 1 : -1;
    if (event.altKey) { event.preventDefault(); move(delta); }
    else if (list.current?.contains(event.target as Node)) {
      const buttons = Array.from(list.current.querySelectorAll('button'));
      buttons[buttons.findIndex(b => b === event.target) + delta]?.focus(); event.preventDefault();
    }
  };
  const head = work?.head ?? history?.head;
  const coverage = work?.coverage ?? detail?.coverage;
  const commits = history?.kind === 'page' ? history.commits : [];
  const files = detail?.files.map(file => <FileRow key={file.path} file={file} active={scene.history.selected?.path === file.path} onClick={() => select(file.path)} />);
  const selectedGroup = scope === 'work' ? groups.find(([key]) => key === scene.work.selected?.group) : null;
  return <div ref={box} className="git-browser" role="region" aria-label="Git 浏览区" onKeyDown={keyboard}>
    <div className="git-bar">
      <button ref={toggle} aria-label="切换改动列表" aria-pressed={showList} onClick={() => narrow ? setOverlay(!overlay) : set({ listOpen: !scene.listOpen })}><PanelLeft /></button>
      <div className="git-switch">{(['work', 'history'] as const).map(key => <button key={key} aria-pressed={scope === key} onClick={() => { set({ scope: key }); setOverlay(false); }}>{key === 'work' ? `工作区${work ? ` ${work.rows.length}` : ''}` : '提交历史'}</button>)}</div>
      <span className="git-branch"><GitBranch /> {head?.branch} {head?.kind === 'commit' && head.sha.slice(0, 7)}</span><small>只读</small><span className="git-fill" />
      <button aria-label="刷新改动" onClick={refresh}><RefreshCw className={pending ? 'spin' : ''} /></button>
      <button aria-label={expanded ? '恢复并排' : '展开改动'} onClick={onExpand}>{expanded ? <Columns2 /> : <Maximize2 />}</button>
      {expanded && <button aria-label="返回讨论" onClick={onReturn}><MessageSquare /></button>}
      <button aria-label="关闭改动" onClick={onClose}><X /></button>
    </div>
    {coverage && coverage !== 'complete' && <div className="git-note">清单不完整：部分文件超过上限或不支持浏览。</div>}
    {error && <div role="alert" className="git-note">{error}<button onClick={refresh}>重试</button></div>}
    <div className="git-main">
      {showList && <div className={`git-list ${narrow ? 'floating' : ''}`}>
        <label><Search /><input aria-label="筛选改动" placeholder={scope === 'work' ? '筛选改动文件' : '筛选提交说明、SHA 或作者'} maxLength={200} value={spot.query} onChange={e => filter(e.target.value)} /></label>
        <div ref={list} className="git-scroll" onScroll={e => { if (!pending) scroll({ listTop: e.currentTarget.scrollTop }); }}>
          {head?.kind === 'unborn' && <p className="git-note">尚无提交</p>}
          {scope === 'work' && work && <>{!rows.length && work.coverage === 'complete' && <p className="git-note">{work.rows.length ? '没有匹配的文件' : '工作区干净，没有改动'}</p>}
            {groups.map(([key, name, hint]) => {
              const matches = rows.filter(r => r.group === key), collapsed = scene.work.collapsed.includes(key);
              if (!matches.length) return null;
              return <section key={key}><button className="git-group" aria-expanded={!collapsed} onClick={() => set({ work: { ...scene.work, collapsed: collapsed ? scene.work.collapsed.filter(g => g !== key) : [...scene.work.collapsed, key] } })}>
                {collapsed ? <ChevronRight /> : <ChevronDown />}{name} {matches.length}<small>{hint}</small></button>
                {!collapsed && matches.map(({ file }) => <FileRow key={file.path} file={file} group={key} active={scene.work.selected?.group === key && scene.work.selected.path === file.path} onClick={() => select(file.path, key)} />)}
              </section>;
            })}</>}
          {scope === 'history' && history?.kind === 'page' && <>
            {detail && !commits.some(c => c.sha === detail.sha) && <><button onClick={() => select(null)}>上次选择 · {detail.sha.slice(0, 7)}</button>{files}</>}
            {commits.map(c => <section key={c.sha}><button className="git-commit" aria-current={scene.history.selected?.sha === c.sha} onClick={() => select(null, undefined, c.sha)}>
              <span>{c.subject || '无标题'}{c.sha === history.head.sha && ' · HEAD'}</span><small>{c.sha.slice(0, 7)} · {c.author} · {new Date(c.authoredAt).toLocaleDateString()}</small></button>
              {c.sha === detail?.sha && files}</section>)}
            {history.next.kind === 'more' ? <button disabled={pending} onClick={more}>{commits.length ? '加载更多' : '继续查找'}</button> : <p className="git-note">{history.next.kind === 'limit' ? '已达到扫描上限' : commits.length ? '已到首个提交' : '没有匹配的提交'}</p>}
          </>}
        </div></div>}
      <div className="git-pane">
        {diff && <div className="git-tools"><div><span className={`git-badge ${diff.file.status}`}>{selectedGroup?.[0] === 'untracked' ? 'U' : diff.file.status}</span><strong title={diff.file.path}>{diff.file.path}</strong><Stat file={diff.file} /><span className="git-fill" />
          {scope === 'work' && <button aria-label="在文件浏览中打开" title="在文件浏览中打开当前文件" disabled={!diff.canOpenCurrent} onClick={() => onOpen(diff.file.path)}><FileText /></button>}
          <button aria-label="上一个文件" disabled={index <= 0} onClick={() => move(-1)}><ChevronUp /></button><small>{index < 0 ? '列表外' : `${index + 1} / ${navigation.length}`}</small>
          <button aria-label="下一个文件" disabled={index < 0 || index === navigation.length - 1} onClick={() => move(1)}><ChevronDown /></button></div>
          <div>{selectedGroup ? <><small title="读取期间文件可能变化">{selectedGroup[2]}</small>
            <div className="git-switch">{work?.rows.filter(r => r.file.path === diff.file.path).map(row =>
              <button key={row.group} aria-pressed={row.group === selectedGroup[0]} onClick={() => select(row.file.path, row.group)}>{groups.find(([group]) => group === row.group)?.[1]}</button>)}</div></> : <button onClick={() => select(null)}>返回提交说明 · {detail?.sha.slice(0, 7)}</button>}
            {diff.file.status === 'R' && <small>来自 {diff.file.from}</small>}{diff.file.status === 'D' && <small>已删除</small>}
            <span className="git-fill" />{wide && <div className="git-switch"><button aria-pressed={scene.mode === 'unified'} onClick={() => set({ mode: 'unified' })}>统一</button><button aria-pressed={scene.mode === 'split'} onClick={() => set({ mode: 'split' })}>左右对照</button></div>}</div>
        </div>}
        <div ref={reader} className="git-scroll" onScroll={e => { if (!pending) scroll({ top: e.currentTarget.scrollTop, left: e.currentTarget.scrollLeft }); }}>
          {diff ? <GitDiffView diff={diff} split={wide && scene.mode === 'split'} /> : detail && !spot.selected?.path ? <Overview key={detail.sha} detail={detail} open={path => select(path)} /> : !error && <p className="git-note">{pending ? '正在读取…' : notice ?? (scope === 'work' ? '选择文件查看差异' : '选择提交查看详情')}</p>}
        </div>
      </div>
    </div>
  </div>;
}
