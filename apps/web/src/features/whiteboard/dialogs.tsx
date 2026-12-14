import { useEffect, useRef, useState } from 'react';
import { exportToBlob } from '@excalidraw/excalidraw';
import type { WhiteboardPoints } from '@multivac/contracts';
import { points, type Content } from '../../data/whiteboard-api.js';
import { binary, download, restore, type Format } from './interchange.js';
import type { SaveController } from './save-controller.js';

const titles = { clear: '清空整个白板？', restore: '恢复点', privacy: '白板未加密', help: '白板快捷键',
  conflict: '白板已有更新', import: '导入到白板', export: '保存到…', image: '导出图片…' };
export type Dialog = keyof typeof titles;

function Preview({ content }: { content: Content }) {
  const [url, setUrl] = useState('');
  useEffect(() => {
    let active = true;
    let src = '';
    binary(content).then(files => exportToBlob({ elements: restore(content.scene), files, maxWidthOrHeight: 1000,
      appState: { viewBackgroundColor: content.scene.background } })).then(blob => {
      if (active) { src = URL.createObjectURL(blob); setUrl(src); }
    }).catch(() => setUrl('error'));
    return () => { active = false; URL.revokeObjectURL(src); };
  }, [content]);
  return url && url !== 'error' ? <img width="100%" src={url} alt="最新白板只读预览"/> : <p>{url ? '预览失败' : '正在生成预览…'}</p>;
}

export function Dialogs({ kind, board, close, incoming, append, selected }: {
  kind: Dialog; board: SaveController; close: () => void; incoming: Content | undefined;
  append: (content: Content) => Promise<void>; selected: string[];
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [list, setList] = useState<WhiteboardPoints>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [selection, setSelection] = useState(false);
  const [confirm, setConfirm] = useState<'adopt' | 'replace'>();
  const latest = board.sync.tag === 'conflict' ? board.sync.latest : null;
  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    el.querySelector<HTMLButtonElement>('.wb-dialog-actions button')?.focus();
    return () => el.close();
  }, []);
  useEffect(() => {
    if (kind === 'restore') points().then(setList, reason => setError(String(reason)));
  }, [kind]);
  async function run(action: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    try { await action(); close(); } catch (reason) { setError(String(reason)); }
    finally { setBusy(false); }
  }
  const save = (format: Format) => run(() => download(board.draft, format, selection ? new Set(selected) : undefined));
  return <dialog ref={dialog} className="wb-dialog" aria-modal="true" aria-label={titles[kind]}
    onCancel={e => { e.preventDefault(); if (!busy) close(); }} onKeyDown={e => e.stopPropagation()}>
    <h2>{titles[kind]}</h2>
    {kind === 'privacy' && <p>白板内容、图片、恢复点和本机草稿未加密，不受笔记密码保护。数据库备份也可能包含这些内容。</p>}
    {kind === 'help' && <p>F 创建画框，T 输入文字，空格拖动画布，Ctrl / ⌘ + F 搜索，Ctrl / ⌘ + Z 撤销。通过菜单导入 .excalidraw 文件。</p>}
    {kind === 'clear' && <p>白板上的全部内容都会被移除。清空前会自动创建恢复点，之后可在“恢复点”中找回。</p>}
    {kind === 'import' && <p>追加到当前视野中心，可撤销。替换整个白板会先创建恢复点。</p>}
    {kind === 'restore' && <><p>恢复点由系统自动创建，保留最近 30 天。恢复前，当前内容会先存为新的恢复点。</p>
      {!list && !error && '正在读取…'}{list && !list.items.length && <p>还没有恢复点</p>}
      <ul className="wb-restore">{list?.items.map(point => <li key={point.id}>
        <div><strong>{new Date(point.createdAt).toLocaleString()}</strong><span>{{ clear: '清空', restore: '恢复', replace: '替换' }[point.reason]}前自动创建 · {point.frames} 个画框 · {point.elements} 个元素</span></div>
        <button className="wb-button" disabled={busy} onClick={() => run(() => board.destructive({ kind: 'restore', pointId: point.id }))}>恢复</button>
      </li>)}</ul>
      {list?.nextBefore != null && <button className="wb-button" onClick={() => points(list.nextBefore!).then(next => setList({ ...next, items: [...list.items, ...next.items] }), e => setError(String(e)))}>更多</button>}
    </>}
    {kind === 'conflict' && latest && <>
      <p>本机基于 v{board.draft.revision} · {board.draft.scene.elements.length} 个元素<br/>最新 v{latest.revision} · {latest.scene.elements.length} 个元素 · {latest.updatedAt && new Date(latest.updatedAt).toLocaleString()}</p>
      {latest.scene.elements.length > 0 && <Preview content={latest}/>}
      {confirm && <p>{confirm === 'adopt' ? '确认放弃未同步的本机内容？' : '确认用本机替换最新内容？替换前将自动创建恢复点。'}</p>}
    </>}
    {(kind === 'export' || kind === 'image') && <label><input type="checkbox" checked={selection} disabled={!selected.length} onChange={e => setSelection(e.target.checked)}/>仅导出选区（默认全部）</label>}
    {error && <p role="alert">{error}</p>}
    <div className="wb-dialog-actions">
      <button className="wb-button" disabled={busy} onClick={close}>{kind === 'privacy' ? '我知道了' : kind === 'restore' || kind === 'help' ? '关闭' : '取消'}</button>
      {kind === 'clear' && <button className="wb-button danger" disabled={busy} onClick={() => run(() => board.destructive({ kind: 'clear' }))}>清空白板</button>}
      {kind === 'import' && incoming && <>
        <button className="wb-button" disabled={busy} onClick={() => confirm ? run(() => board.destructive({ kind: 'replace', ...incoming })) : setConfirm('replace')}>{confirm ? '确认替换' : '替换整个白板'}</button>
        <button className="wb-button" disabled={busy} onClick={() => run(() => append(incoming))}>追加到白板</button></>}
      {kind === 'export' && <button className="wb-button" disabled={busy} onClick={() => save('excalidraw')}>下载 .excalidraw</button>}
      {kind === 'image' && <>{(['png', 'svg', 'clipboard'] as const).map(format => <button key={format} className="wb-button" disabled={busy} onClick={() => save(format)}>{format === 'clipboard' ? '复制 PNG' : format.toUpperCase()}</button>)}</>}
      {kind === 'conflict' && latest && <>
        <button className="wb-button" disabled={busy} onClick={() => save('excalidraw')}>导出本机</button>
        <button className="wb-button" disabled={busy} onClick={() => confirm === 'adopt' ? run(() => board.adopt(latest)) : setConfirm('adopt')}>{confirm === 'adopt' ? '确认放弃本机' : '采用最新'}</button>
        <button className="wb-button" disabled={busy} onClick={() => confirm === 'replace' ? run(() => board.destructive({ kind: 'replace', scene: board.draft.scene, files: board.draft.files }, latest)) : setConfirm('replace')}>{confirm === 'replace' ? '确认替换' : '用本机替换最新'}</button>
      </>}
    </div>
  </dialog>;
}
