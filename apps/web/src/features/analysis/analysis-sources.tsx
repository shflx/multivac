import { useEffect, useState } from 'react';
import { Ellipsis, Plus, Upload, X } from 'lucide-react';
import type { AnalysisNotebook, AnalysisSource } from '@multivac/contracts';
import { InfoTip } from '../../components/info-tip.js';
import { analysisRequest } from './analysis-api.js';

const tabs = [['upload', '上传文件'], ['paste', '粘贴文本'], ['web', '网页链接'], ['project', '从项目资料选择']] as const;
const support = [
  ['PDF', 'PDF', '提取文字，标出没有文字的页', 'pdf'], ['图片', '截图、图片', 'PNG、JPG、WebP', 'image'],
  ['MD', 'Markdown、TXT', '按原文保存', 'text'], ['网页', '公开网页', '保存正文快照', 'web'],
  ['DOC', 'Word（.docx）', '请先导出为 PDF', 'later'], ['登录', '飞书、语雀等在线文档', '请先导出为 PDF', 'later'],
];
const labels = { pdf: 'PDF', text: '文本', image: '图片', web: '网页', project: 'MD' };
type Options = { web: boolean; projects: { projectId: string; projectName: string; resourceId: string; name: string }[] };

function fileData(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1]!);
    reader.onerror = () => reject(new Error('无法读取所选文件。'));
    reader.readAsDataURL(file);
  });
}

export function AnalysisSourcesPanel({ book, onChange }: { book: AnalysisNotebook; onChange(book: AnalysisNotebook): void }) {
  const [add, setAdd] = useState(false);
  const [mode, setMode] = useState<(typeof tabs)[number][0]>('upload');
  const [file, setFile] = useState<File>();
  const [name, setName] = useState('');
  const [text, setText] = useState('');
  const [url, setUrl] = useState('');
  const [project, setProject] = useState('');
  const [options, setOptions] = useState<Options>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [edit, setEdit] = useState<AnalysisSource>();
  const [preview, setPreview] = useState<{ id: string; page: number }>();
  const base = `/${book.id}/sources`;

  function run(operation: () => Promise<AnalysisNotebook>, done?: () => void) {
    setError('');
    setBusy(true);
    void operation().then(book => { onChange(book); done?.(); }, reason => setError(reason.message)).finally(() => setBusy(false));
  }

  function selectFile(value?: File) {
    setError(value && value.size > 20 * 1024 * 1024 ? '单个文件不能超过 20 MB。' : '');
    setFile(value && value.size <= 20 * 1024 * 1024 ? value : undefined);
  }

  function openAdd() {
    setAdd(true); setMode('upload'); setFile(undefined); setName(''); setText(''); setUrl(''); setProject(''); setError('');
    setOptions(undefined);
    void analysisRequest<Options>(`${base}/options`).then(setOptions, reason => setError(reason.message));
  }

  const ref = options?.projects.find(item => `${item.projectId}/${item.resourceId}` === project);
  const canAdd = mode === 'upload' ? Boolean(file) : mode === 'paste' ? Boolean(name.trim() && text.trim()) : mode === 'web' ? Boolean(options?.web && url.trim()) : Boolean(ref);
  return <>
    <div className="an-section"><b>资料</b><span>{book.sourceCount}</span><InfoTip label="资料参考说明">勾选的资料作为本轮参考，助手按需读取。</InfoTip><button className="an-btn" disabled={busy} onClick={openAdd}><Plus />添加</button></div>
    {book.sources.map(source => <div className={`an-source${source.checked ? '' : ' off'}`} key={source.id}>
      <input type="checkbox" aria-label={`参考 ${source.name}`} checked={source.checked} disabled={busy} onChange={event => run(() => analysisRequest(`${base}/${source.id}`, 'PUT', { checked: event.target.checked }))} />
      <span className={`an-type ${source.kind}`}>{labels[source.kind]}</span>
      <button className="an-source-name" onClick={() => setPreview({ id: source.id, page: 1 })} title={source.name}>
        <b>{source.name}</b><small>{source.description}</small>
        {Boolean(source.emptyPages?.length) && <small className="warn">第 {pageRanges(source.emptyPages!)} 页没有可提取的文字</small>}
      </button>
      <button className="an-icon" aria-label={`管理 ${source.name}`} disabled={busy} onClick={() => { setError(''); setName(source.name); setEdit(source); }}><Ellipsis /></button>
    </div>)}
    {error && !add && !edit && <p role="alert" className="an-error">{error}</p>}
    {add && <div className="an-scrim"><form className="an-dialog" role="dialog" aria-modal="true" aria-label="添加资料" onSubmit={event => {
      event.preventDefault();
      if (!canAdd || busy) return;
      run(async () => {
        const input = mode === 'upload' ? { kind: mode, name: file!.name, data: await fileData(file!) }
          : mode === 'paste' ? { kind: mode, name, text } : mode === 'web' ? { kind: mode, url }
            : { kind: mode, projectId: ref?.projectId, resourceId: ref?.resourceId };
        return analysisRequest(base, 'POST', input);
      }, () => setAdd(false));
    }}>
      <header>添加资料<button type="button" className="an-icon" aria-label="关闭" disabled={busy} onClick={() => setAdd(false)}><X /></button></header>
      <div className="an-dialog-tabs" role="tablist">{tabs.map(([key, label]) => <button type="button" role="tab" aria-selected={mode === key} disabled={busy} key={key} onClick={() => { setError(''); setMode(key); }}>{label}</button>)}</div>
      <div className="an-dialog-body an-source-form">
        {mode === 'upload' && <>
          <label className="an-drop" onDragOver={event => event.preventDefault()} onDrop={event => { event.preventDefault(); if (!busy) selectFile(event.dataTransfer.files[0]); }}>
            <Upload /><b>{file?.name ?? '拖入文件，或点击选择'}</b><span>单个文件不超过 20 MB。资料保存在 Multivac 中。</span>
            <input type="file" aria-label="上传文件" accept=".pdf,.png,.jpg,.jpeg,.webp,.md,.txt" disabled={busy} onChange={event => selectFile(event.target.files?.[0])} />
          </label>
          <div className="an-support">{support.map(([type, label, detail, kind]) => <div className={kind} key={label}>
            <span className={`an-type ${kind}`}>{type}</span><span><b>{label}<em>{kind === 'later' ? '第二版' : '支持'}</em></b><small>{detail}</small></span>
          </div>)}</div>
        </>}
        {mode === 'paste' && <><input aria-label="资料名称" placeholder="资料名称" maxLength={200} value={name} onChange={event => setName(event.target.value)} /><textarea aria-label="资料正文" placeholder="粘贴原文" rows={8} value={text} onChange={event => setText(event.target.value)} /></>}
        {mode === 'web' && <><input type="url" aria-label="网页地址" placeholder="https://…" disabled={!options?.web} value={url} onChange={event => setUrl(event.target.value)} />{!options?.web && <p>请先在设置 → 能力 → 网页中启用并配置网页能力。</p>}</>}
        {mode === 'project' && (options?.projects.length ? <select aria-label="项目资料" value={project} onChange={event => setProject(event.target.value)}><option value="">选择资料</option>{options.projects.map(item => <option key={item.resourceId} value={`${item.projectId}/${item.resourceId}`}>{item.projectName} · {item.name}</option>)}</select> : <p>当前关联项目没有受支持的可读资料。</p>)}
        {error && <p role="alert" className="an-error">{error}</p>}
      </div>
      <footer><small>添加后默认勾选为本轮参考</small><button type="button" className="an-btn" disabled={busy} onClick={() => setAdd(false)}>取消</button><button className="an-btn primary" disabled={!canAdd || busy}>{busy ? '添加中…' : '添加'}</button></footer>
    </form></div>}
    {edit && <div className="an-scrim"><form className="an-dialog" role="dialog" aria-modal="true" aria-label="管理资料" onSubmit={event => { event.preventDefault(); run(() => analysisRequest(`${base}/${edit.id}`, 'PUT', { name }), () => setEdit(undefined)); }}>
      <header>管理资料</header>
      <div className="an-dialog-body"><input aria-label="资料名称" autoFocus required value={name} maxLength={200} onChange={event => setName(event.target.value)} />{error && <p className="an-error" role="alert">{error}</p>}</div>
      <footer><button type="button" className="an-btn" disabled={busy} onClick={() => { if (window.confirm(`删除「${edit.name}」及其文件？`)) run(() => analysisRequest(`${base}/${edit.id}`, 'DELETE'), () => setEdit(undefined)); }}>删除资料</button><button type="button" className="an-btn" disabled={busy} onClick={() => { setEdit(undefined); setError(''); }}>取消</button><button className="an-btn primary" disabled={busy}>保存</button></footer>
    </form></div>}
    {preview && <AnalysisSourcePreview key={`${preview.id}:${preview.page}`} bookId={book.id} sourceId={preview.id} page={preview.page} onClose={() => setPreview(undefined)} />}
  </>;
}

export function AnalysisSourcePreview({ bookId, sourceId, page, onClose }: { bookId: string; sourceId: string; page: number; onClose(): void }) {
  const base = `/${bookId}/sources/${sourceId}`;
  const [content, setContent] = useState<{ name: string; kind: AnalysisSource['kind']; text: string; truncated: boolean }>();
  const [error, setError] = useState('');
  useEffect(() => {
    let live = true;
    void analysisRequest<NonNullable<typeof content>>(`${base}/content?page=${page}`).then(value => { if (live) setContent(value); }, reason => { if (live) setError(reason.message); });
    return () => { live = false; };
  }, [base, page]);
  const file = `/api/analysis${base}/file`;
  return <div className="an-scrim"><section className="an-dialog an-preview" role="dialog" aria-modal="true" aria-label="资料预览">
    <header>{content ? `${content.name} · p${page}` : '资料预览'}<button className="an-icon" aria-label="关闭" onClick={onClose}><X /></button></header>
    <div className="an-dialog-body">{error ? <p role="alert" className="an-error">{error}</p> : !content ? '正在读取…' : content.kind === 'pdf'
      ? <iframe title={`${content.name} 第 ${page} 页`} src={`${file}#page=${page}`} />
      : content.kind === 'image' ? <img src={file} alt={content.name} /> : <><pre>{content.text}</pre>{content.truncated && <p>正文预览已截断。</p>}</>}</div>
  </section></div>;
}

function pageRanges(pages: number[]) {
  const ranges: { start: number; end: number }[] = [];
  for (const page of pages) {
    const last = ranges.at(-1);
    if (last && last.end + 1 === page) last.end = page;
    else ranges.push({ start: page, end: page });
  }
  return ranges.map(({ start, end }) => start === end ? String(start) : `${start}–${end}`).join('、');
}
