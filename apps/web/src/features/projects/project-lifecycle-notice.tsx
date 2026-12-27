import { Check, Copy, X } from 'lucide-react';
import { useLayoutEffect, useRef, useState } from 'react';
import type { DeleteProjectResponse, Project, RestoreProjectResponse } from '@multivac/contracts';
import { Tooltip } from '../../components/tooltip.js';

export type LifecycleNotice =
  | { kind: 'deleted'; project: Project; response: DeleteProjectResponse }
  | { kind: 'restored'; response: RestoreProjectResponse };

const RETAINED_LABELS = { managed: '托管目录', resources: '资料目录' } as const;

/** 服务端确认后的结果：删除后给出保留目录，恢复后列出当前不可用的目录。 */
export function ProjectLifecycleNotice({ notice, onClose }: {
  notice: LifecycleNotice; onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  // 成功提示主动接管焦点，不依赖确认卡卸载时触发元素是否仍在页面上。
  useLayoutEffect(() => { ref.current?.focus(); }, []);

  return (
    <div ref={ref} className="workspace-notice project-lifecycle-notice" role="status" tabIndex={-1}>
      <div>{notice.kind === 'deleted' ? <DeletedNotice {...notice} /> : <RestoredNotice response={notice.response} />}</div>
      <button type="button" className="icon-button" aria-label="关闭提示" onClick={onClose}><X aria-hidden="true" /></button>
    </div>
  );
}

function DeletedNotice({ project, response }: { project: Project; response: DeleteProjectResponse }) {
  const retained = response.preview.retainedDirectories;
  const mounted = project.directories.some((directory) => directory.kind === 'mounted');
  return <>
    <p>
      已删除项目「{response.preview.name}」。
      {mounted && '挂载目录仍在原处，未作改动。'}
      {retained.length > 0 && '以下目录仍保留在磁盘上，不再需要时可自行清理：'}
    </p>
    {retained.length > 0 && (
      <ul aria-label="保留的目录">
        {retained.map(({ kind, path }) => <li key={path}><span>{RETAINED_LABELS[kind]}</span><code>{path}</code><CopyPath path={path} /></li>)}
      </ul>
    )}
  </>;
}

function RestoredNotice({ response: { project, unavailableDirectories } }: { response: RestoreProjectResponse }) {
  return <>
    <p>
      已恢复项目「{project.name}」。
      {unavailableDirectories.length > 0 && '以下目录当前不可用，请确认它们还在原处：'}
    </p>
    {unavailableDirectories.length > 0 && (
      <ul aria-label="不可用的目录">{unavailableDirectories.map(({ path }) => <li key={path}><code>{path}</code></li>)}</ul>
    )}
  </>;
}

function CopyPath({ path }: { path: string }) {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const label = state === 'copied' ? '已复制' : state === 'failed' ? '复制失败，请手动选中路径' : `复制路径 ${path}`;

  async function copy(): Promise<void> {
    try {
      await navigator.clipboard.writeText(path);
      setState('copied');
    } catch {
      setState('failed');
    }
  }

  return (
    <Tooltip content={label}>
      <button type="button" className="icon-button" aria-label={label} onClick={() => void copy()}>
        {state === 'copied' ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
      </button>
    </Tooltip>
  );
}
