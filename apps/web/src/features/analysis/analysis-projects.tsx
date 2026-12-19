import { createPortal } from 'react-dom';
import { useEffect, useState } from 'react';
import { ChevronRight, Folder, Plus, X } from 'lucide-react';
import type { AnalysisNotebook, AnalysisProject } from '@multivac/contracts';
import { InfoTip } from '../../components/info-tip.js';
import { analysisRequest } from './analysis-api.js';

export function AnalysisProjectPanel({ book, onChange }: { book: AnalysisNotebook; onChange(book: AnalysisNotebook): void }) {
  const [projects, setProjects] = useState<AnalysisProject[]>([]);
  const [selected, setSelected] = useState<string[]>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  async function load() { setProjects(await analysisRequest<AnalysisProject[]>(`/${book.id}/projects`)); }
  useEffect(() => { void load().catch(reason => setError(reason.message)); }, [book.id]);
  const linked = book.projectIds.map(id => projects.find(project => project.id === id)).filter(project => project !== undefined);
  return <>
    <div className="an-section"><b>关联项目</b><span className="an-count">{book.projectCount}</span><InfoTip label="关联项目权限说明">助手只读关联项目的文件和 Git 历史，不执行命令，不写文件，不读其他目录。</InfoTip><button type="button" className="an-section-add" onClick={() => { setError(''); setSelected(book.projectIds); void load().catch(reason => setError(reason.message)); }}><Plus size={13} strokeWidth={1.75} />关联</button></div>
    {linked.length === 0 && <p className="an-empty-mini">关联项目后，助手可只读项目代码与 Git 历史。</p>}
    {linked.map(project => <details className="an-project" key={project.id}>
      <summary><span className="an-project-icon">{project.name.slice(0, 1).toUpperCase()}</span><span><b>{project.name}</b><small>{projectMeta(project)}</small></span><ChevronRight className="an-project-chevron" size={14} strokeWidth={1.75} aria-hidden="true" /></summary>
      <div className="an-project-dirs">{project.directories.map(root => <div className="an-dir" key={root} title={root}><Folder size={13} strokeWidth={1.75} /><code>{root}</code></div>)}</div>
    </details>)}
    {error && !selected && <p className="an-error" role="alert">{error}</p>}
    {selected && createPortal(<div className="an-scrim" onClick={event => { if (event.target === event.currentTarget && !busy) setSelected(undefined); }}><form className="an-dialog" role="dialog" aria-modal="true" aria-label="关联项目" onSubmit={event => {
      event.preventDefault();
      setBusy(true);
      setError('');
      void analysisRequest<AnalysisNotebook>(`/${book.id}/projects`, 'PUT', { projectIds: selected.filter(id => projects.some(project => project.id === id)) })
        .then(value => { onChange(value); setSelected(undefined); }, reason => setError(reason.message)).finally(() => setBusy(false));
    }}>
      <header><span>关联项目</span><button type="button" className="an-icon" aria-label="关闭" disabled={busy} onClick={() => setSelected(undefined)}><X /></button></header>
      <div className="an-dialog-body">
        {projects.map(project => <label className={`an-option${selected.includes(project.id) ? ' on' : ''}`} key={project.id}>
          <input type="checkbox" checked={selected.includes(project.id)} onChange={event => setSelected(event.target.checked ? [...selected, project.id] : selected.filter(id => id !== project.id))} />
          <span><b>{project.name}</b><small><code>{project.directories[0]}</code> · {projectMeta(project)}</small></span>
        </label>)}
        <div className="an-permissions">分析助手对关联项目的权限<br />
          <b>可以</b> 读取项目当前目录内的文件，查看 Git 提交和分支，读取项目资料。<br />
          <b>不可以</b> 执行命令，写入或删除文件，读取项目目录以外的路径。<br />
          每次访问都核对当前挂载。卸载后无法再读取该目录。
        </div>
        {error && <p className="an-error" role="alert">{error}</p>}
      </div>
      <footer><small>已选 {selected.length} 个项目</small><button type="button" className="an-btn" disabled={busy} onClick={() => setSelected(undefined)}>取消</button><button className="an-btn primary" disabled={busy || Boolean(error)}>保存关联</button></footer>
    </form></div>, document.body)}
  </>;
}

function projectMeta(project: AnalysisProject) {
  return `${project.directories.length} 个目录 · ${project.resourceCount ? `${project.resourceCount} 份项目资料` : '无项目资料'}`;
}
