import { AlertCircle, Archive, Folder, FolderKanban, LoaderCircle, RefreshCw, Search, ShieldCheck, X } from 'lucide-react';
import { TaskFilter } from '../tasks/task-filter.js';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { WorkspaceSession } from '@multivac/contracts';
import { Tooltip } from '../../components/tooltip.js';
import { SessionAuthorizationsDialog } from '../authorizations/session-authorizations-dialog.js';
import { recordTime } from '../authorizations/authorization-view.js';
import { stackPath } from '../workspace/session-stack.js';
import { restoreNoticeText } from '../workspace/temp-retention.js';
import { useDeletedProjects, useNamedWorkspaces, useWorkspaces, useWorkspaceSessions } from '../workspace/workspace-sessions-provider.js';
import { workspaceIsGone, workspaceName } from '../workspace/workspaces.js';
import { ArchivedSessionView } from './archived-session-view.js';
import { archiveWorkspaceFilter, DEFAULT_ARCHIVE_FILTER, filterArchives, projectFilterOptions } from './archive-filter.js';

export interface ArchivePageRequest {
  id: number;
  sessionId?: string;
  workspaceId?: string;
}

/**
 * 归档只是共享会话列表的视图，恢复结果留在页面上，不随列表项消失。
 * 单列列表按所在工作区分组，每行直接带授权与恢复操作；最近操作的一行作为当前选中交给侧栏上下文。
 */
export function ArchivePage({ active, request, onOpenInWorkspace, onOpenDeletedProjects, onSelectionChange }: {
  active: boolean;
  request: ArchivePageRequest | null;
  onOpenInWorkspace: (session: WorkspaceSession) => void;
  onOpenDeletedProjects: () => void;
  onSelectionChange: (session: WorkspaceSession | null) => void;
}) {
  const { sessions, ensureLoaded, restore } = useWorkspaceSessions();
  const { workspaces, ensureLoaded: loadWorkspaces } = useWorkspaces();
  const namedWorkspaces = useNamedWorkspaces();
  const deletedProjects = useDeletedProjects();
  const [filter, setFilter] = useState(DEFAULT_ARCHIVE_FILTER);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [loadError, setLoadError] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const [notice, setNotice] = useState<{ text: string; session: WorkspaceSession } | null>(null);
  const [authorization, setAuthorization] = useState<WorkspaceSession | null>(null);
  const [viewing, setViewing] = useState<WorkspaceSession | null>(null);
  const search = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const continueButton = useRef<HTMLButtonElement>(null);
  const handled = useRef(0);
  // 恢复期间切换面板或变为窄屏，不让完成回调抢走新面板的焦点或导航。
  const visible = useRef(active);
  visible.current = active;

  const load = useCallback(async () => {
    setLoadError('');
    try {
      await Promise.all([ensureLoaded(), loadWorkspaces()]);
    } catch (cause) {
      setLoadError(cause instanceof Error ? cause.message : '归档读取失败。');
    }
  }, [ensureLoaded, loadWorkspaces]);

  useEffect(() => { void load(); }, [load]);
  useEffect(() => { if (!active) { setAuthorization(null); setViewing(null); } }, [active]);
  useEffect(() => {
    if (!request || handled.current === request.id || !sessions || !workspaces) return;
    handled.current = request.id;
    const target = sessions.find((session) => session.sessionId === request.sessionId && session.archivedAt !== null);
    const workspaceId = target?.workspaceId ?? (request.workspaceId
      ? archiveWorkspaceFilter(workspaces, request.workspaceId)
      : DEFAULT_ARCHIVE_FILTER.workspaceId);
    setFilter({ query: '', workspaceId });
    setSelectedId(target?.sessionId ?? null);
    setError('');
  }, [request, sessions, workspaces]);

  const shown = filterArchives(sessions ?? [], filter);
  const selected = shown.find((session) => session.sessionId === selectedId) ?? shown[0] ?? null;
  const nameOf = (id: string) => workspaceName(namedWorkspaces, id);
  const options = projectFilterOptions(workspaces ?? [], deletedProjects ?? [], sessions ?? []);
  // 恢复后焦点落到当前行的“恢复”，没有剩余归档时回到搜索框。
  const fallbackFocus = () => list.current?.querySelector<HTMLElement>('[aria-current="true"] .archive-restore') ?? search.current;

  useEffect(() => { onSelectionChange(selected); }, [selected, onSelectionChange]);
  useLayoutEffect(() => {
    if (active && document.activeElement === document.body) search.current?.focus({ preventScroll: true });
  }, [active]);
  // 等提示的按钮挂载再交还焦点，避免恢复响应与列表刷新同帧时落到页面根节点。
  useLayoutEffect(() => {
    if (notice && visible.current) continueButton.current?.focus({ preventScroll: true });
  }, [notice]);
  // 从其他入口定位到某个归档时，把那一行滚到可见处。
  useEffect(() => {
    if (active && selectedId) list.current?.querySelector('[aria-current="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [active, selectedId]);

  async function restoreSession(selected: WorkspaceSession, open: boolean): Promise<void> {
    if (inFlight.current) return;
    setSelectedId(selected.sessionId);
    inFlight.current = true;
    setBusy(true);
    setError('');
    try {
      const result = await restore(selected.sessionId);
      const text = restoreNoticeText(selected.title, result);
      if (text) {
        setNotice({ text, session: result.session });
      } else if (open && visible.current) {
        onOpenInWorkspace(result.session);
      } else {
        // 完成时页面不可见仍保留继续入口，回来后能继续用户原先的打开意图。
        if (open) setNotice({ text: `已恢复「${selected.title}」，可以在原工作区继续。`, session: result.session });
        requestAnimationFrame(() => {
          if (visible.current) fallbackFocus()?.focus({ preventScroll: true });
        });
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '恢复失败，请重试。');
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  if (!sessions || !workspaces) {
    return (
      <div className="management-page-state" data-management-page="archive" aria-live="polite">
        {loadError ? (
          <>
            <AlertCircle aria-hidden="true" />
            <h2>归档读取失败</h2>
            <p role="alert">{loadError}</p>
            <button className="secondary-button" onClick={() => void load()}><RefreshCw aria-hidden="true" />重试</button>
          </>
        ) : (
          <><LoaderCircle className="spin loading-reveal" aria-hidden="true" /><p className="loading-reveal">正在读取归档</p></>
        )}
      </div>
    );
  }

  const parentOf = (session: WorkspaceSession) => {
    const path = stackPath(sessions, session.sessionId, { workspaceId: session.workspaceId, nameOf });
    return path.length > 1 ? path.at(-2) : undefined;
  };
  // 已按归档时间排序：分组顺序取各组最近一次归档，组内保持原顺序。
  const groups = new Map<string, WorkspaceSession[]>();
  for (const session of shown) groups.set(session.workspaceId, [...(groups.get(session.workspaceId) ?? []), session]);
  const hasArchives = sessions.some((session) => session.kind === 'work' && session.archivedAt !== null);

  return (
    <div className="archive-page" data-management-page="archive">
      <div className="archive-toolbar" role="search" aria-label="查找归档">
        <label className="search-field">
          <Search aria-hidden="true" />
          <input ref={search} type="search" aria-label="按标题搜索" placeholder="按标题搜索" value={filter.query}
            onChange={(event) => setFilter({ ...filter, query: event.target.value })} />
        </label>
        {options && (
          <div className="archive-filters">
            <TaskFilter label="项目" name="按项目筛选" icon={FolderKanban} floating portal value={filter.workspaceId}
              options={options.map((option) => ({ id: option.value, label: option.label }))}
              onChange={(workspaceId) => setFilter({ ...filter, workspaceId })} />
          </div>
        )}
      </div>

      {notice && (
        <div className="workspace-notice archive-notice" role="status">
          <p>{notice.text}</p>
          <button ref={continueButton} className="secondary-button" onClick={() => onOpenInWorkspace(notice.session)}>
            继续在工作区打开
          </button>
          <button className="icon-button" aria-label="关闭提示" onClick={() => { setNotice(null); fallbackFocus()?.focus(); }}>
            <X aria-hidden="true" />
          </button>
        </div>
      )}
      {error && <p className="session-detail-error" role="alert">{error}</p>}

      {!selected ? (
        <div className="empty-state archive-empty">
          <Archive aria-hidden="true" />
          <h2>{hasArchives ? '没有符合条件的归档' : '还没有归档会话'}</h2>
          <p>{hasArchives ? '换个关键词，或放宽工作区筛选。' : '工作区中归档的会话会出现在这里，可以恢复到原工作区。'}</p>
        </div>
      ) : (
        <div ref={list} className="archive-groups" role="region" aria-label="归档会话">
          {[...groups].map(([workspaceId, items]) => {
            const projectDeleted = workspaceIsGone(workspaces, workspaceId);
            return <section key={workspaceId} className="archive-group" aria-label={nameOf(workspaceId)}>
              <header><Folder aria-hidden="true" /><h2>{nameOf(workspaceId)}</h2>{projectDeleted && <em>项目已删除</em>}<span>{items.length} 个会话</span></header>
              {projectDeleted && (
                <p className="archive-group-note">
                  要恢复这些会话，请先恢复项目。
                  <button type="button" className="inline-link" onClick={onOpenDeletedProjects}>查看已删除项目</button>
                </p>
              )}
              <ul role="list">
                {items.map((session) => {
                  const current = session.sessionId === selected.sessionId;
                  const parent = parentOf(session);
                  return (
                    <li key={session.sessionId} className="archive-row" aria-current={current ? 'true' : undefined} data-session-id={session.sessionId}
                      onFocus={() => setSelectedId(session.sessionId)} onClick={() => setSelectedId(session.sessionId)}>
                      <div className="archive-row-copy">
                        <strong>{session.title}</strong>
                        <small>归档于 {recordTime(session.archivedAt!)}{parent && <> · 来自「{parent}」</>}</small>
                      </div>
                      <div className="archive-row-actions">
                        <Tooltip content="本会话的授权">
                          <button type="button" className="icon-button" aria-label="授权" disabled={busy} onClick={() => setAuthorization(session)}>
                            <ShieldCheck aria-hidden="true" />
                          </button>
                        </Tooltip>
                        {projectDeleted ? (
                          <button type="button" onClick={() => setViewing(session)}>查看历史</button>
                        ) : <>
                          <button type="button" className="archive-restore" disabled={busy} onClick={() => void restoreSession(session, false)}>恢复</button>
                          <button type="button" disabled={busy} onClick={() => void restoreSession(session, true)}>恢复并打开</button>
                        </>}
                      </div>
                    </li>
                  );
                })}
              </ul>
            </section>;
          })}
        </div>
      )}
      {viewing && active && (
        <ArchivedSessionView session={viewing} projectName={nameOf(viewing.workspaceId)} onClose={() => setViewing(null)} />
      )}
      {authorization && active && (
        <SessionAuthorizationsDialog key={authorization.sessionId} sessionId={authorization.sessionId}
          title={authorization.title} onClose={() => setAuthorization(null)} />
      )}
    </div>
  );
}
