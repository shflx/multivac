import { useEffect, useId, useRef, useState } from 'react';
import type { Project, ProjectDeletionPreview } from '@multivac/contracts';
import { previewProjectDeletion } from '../../data/project-lifecycle-api.js';

/** 概览底部的删除入口：先读取删除影响，再交给页面打开确认卡。 */
export function DeleteProjectSection({ project, onPreview }: {
  project: Project; onPreview: (preview: ProjectDeletionPreview) => void;
}) {
  const titleId = useId();
  const [state, setState] = useState<{ status: 'idle' | 'loading' } | { status: 'failed'; message: string }>({ status: 'idle' });
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  async function open(): Promise<void> {
    if (state.status === 'loading') return;
    setState({ status: 'loading' });
    try {
      const preview = await previewProjectDeletion(project.projectId);
      // 读取期间已切到别的项目时不再打开确认卡。
      if (!mounted.current) return;
      setState({ status: 'idle' });
      onPreview(preview);
    } catch (cause) {
      if (mounted.current) setState({ status: 'failed', message: cause instanceof Error ? cause.message : '删除影响读取失败，请重试。' });
    }
  }

  return (
    <section className="detail-section project-delete" aria-labelledby={titleId}>
      <div>
        <h3 id={titleId}>删除项目</h3>
        <p className="section-hint">会话会归档，未完成的任务会取消。磁盘上的文件不会删除，项目之后可以恢复。</p>
      </div>
      {/* 读取时不禁用按钮，保住焦点：确认卡关闭后回到这里。 */}
      <button type="button" className="secondary-button danger" aria-disabled={state.status === 'loading' || undefined} onClick={() => void open()}>
        {state.status === 'loading' ? '正在检查…' : '删除项目…'}
      </button>
      {state.status === 'failed' && <p className="form-error" role="alert">{state.message}</p>}
    </section>
  );
}
