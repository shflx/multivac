import { type Workspace } from '@multivac/contracts';
import { WORKING_DIRECTORY_KINDS, workingDirectoryName } from './working-directory.js';
import { workspaceName } from './workspaces.js';

interface WorkspaceBreadcrumbProps {
  workspaceId: string;
  workspaces: readonly Workspace[] | null;
}

/**
 * 顶栏归属项目面包屑：紧随 Multivac 品牌名之后以纯文字展示当前工作区/项目名，
 * 完整路径通过原生悬停提示查看，不增加多余图标或弹层。
 */
export function WorkspaceBreadcrumb({ workspaceId, workspaces }: WorkspaceBreadcrumbProps) {
  const currentWorkspace = workspaces?.find((item) => item.workspaceId === workspaceId) ?? null;
  const primaryDirectory = currentWorkspace?.project?.directories[0] ?? null;
  const label = primaryDirectory ? workingDirectoryName(primaryDirectory.path) : workspaceName(workspaces, workspaceId);
  const kindLabel = primaryDirectory
    ? WORKING_DIRECTORY_KINDS[primaryDirectory.kind === 'managed' ? 'project-managed' : 'project-mounted'].label
    : null;
  const tooltip = primaryDirectory && kindLabel ? `${kindLabel} · ${primaryDirectory.path}` : label;

  return (
    <div className="workspace-breadcrumb">
      <span className="workspace-breadcrumb-sep" aria-hidden="true">/</span>
      <span className="workspace-breadcrumb-static" title={tooltip}>
        <span className="workspace-breadcrumb-name">{label}</span>
      </span>
    </div>
  );
}
