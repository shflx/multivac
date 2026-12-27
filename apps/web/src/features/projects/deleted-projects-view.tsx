import { ArrowLeft } from 'lucide-react';
import type { DeletedProject } from '@multivac/contracts';
import { recordTime } from '../authorizations/authorization-view.js';

/** 已删除项目：名称、删除时间与仍在原处的目录，可逐个恢复。 */
export function DeletedProjectsView({ projects, onBack, onRestore }: {
  projects: readonly DeletedProject[];
  onBack: () => void;
  onRestore: (project: DeletedProject) => void;
}) {
  return (
    <section className="deleted-projects" aria-label="已删除项目">
      <button type="button" className="inline-link" autoFocus onClick={onBack}><ArrowLeft aria-hidden="true" />返回项目</button>
      <h2>已删除项目</h2>
      <p className="section-hint">项目目录中的文件都还在原处。恢复后，会话仍在归档中，定时安排仍是暂停状态。</p>
      <ul aria-label="已删除项目列表">
        {projects.map((project) => (
          <li key={project.projectId} data-project-id={project.projectId}>
            <div>
              <strong>{project.name}</strong>
              <small>删除于 <time dateTime={project.deletedAt}>{recordTime(project.deletedAt)}</time></small>
              {project.directories.map((directory) => <code key={directory.path}>{directory.path}</code>)}
            </div>
            <button type="button" className="secondary-button compact" aria-label={`恢复项目「${project.name}」`} onClick={() => onRestore(project)}>恢复</button>
          </li>
        ))}
      </ul>
    </section>
  );
}
