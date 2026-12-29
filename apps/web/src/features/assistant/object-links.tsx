import { mobileStorage } from '../../data/mobile-runtime.js';
import { useRemoteConversation } from './remote-context.js';
import { useTaskRequests } from '../tasks/task-requests-provider.js';
import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import type {
  AssistantQuote,
  AssistantToolObjectRef,
  ManagementPageIdValue,
  MultivacObjectKind,
  WorkspaceSession,
} from '@multivac/contracts';
import { useConfirm } from '../../components/confirm-card.js';
import { Tooltip } from '../../components/tooltip.js';
import { restoreNoticeText } from '../workspace/temp-retention.js';
import { useWorkspaceSessions, useWorkspaceStores, useWorkspaces } from '../workspace/workspace-sessions-provider.js';
import { TASK_STATUS_LABELS } from '../tasks/task-event-presentation.js';
import type { ToolExecution } from './tool-executions.js';
import { useTasks } from '../tasks/tasks-provider.js';
import { GLOBAL_ASSISTANT_SESSION_ID, validBookLocation, validBookReference, type BookReference, type BookLocation } from '@multivac/contracts';
import { getBook } from '../../data/reading-api.js';
import { DeviceNavContext, type Target } from '../../app/device/ports.js';

/**
 * 对话中的对象链接：Multivac 回复里的 `[名称](multivac://session|project|workspace/<id>)`，
 * 以及运行轨迹工具行上内部工具结果涉及的会话、项目与工作区。点开是用户操作，复用界面已有的打开方式：
 * 会话在工作区打开（切到它所在的工作区并聚焦），项目打开“设置 · 项目”并选中它，工作区切到它
 * （与 Multivac 切换工作区的导航同一路径）。
 *
 * 对象按 id 从应用内共享的会话与工作区列表核对：核对不到（不存在、列表还没读到）时只显示文字，不给入口；
 * 已归档的会话先说明需要恢复，由用户在确认卡上选择“恢复并打开”，不自动恢复。
 */

export type ObjectLinkTarget = { kind: MultivacObjectKind; id: string };
export type MessageQuote = Extract<AssistantQuote, { sourceRuntimeEntryId: string }>;
type QuoteLocation = MessageQuote & { sourceSessionId: string };

/** 外壳提供的打开方式（与设置 · 归档页的“在工作区打开”、工作区菜单的“项目设置”、面板跳转同一路径）。 */
export interface ObjectLinkOpeners {
  openBook?: (bookId: string, reference?: BookReference | BookLocation) => void | Promise<void>;
  openAssistant: () => Promise<boolean>;
  openSession: (session: WorkspaceSession) => Promise<boolean>;
  openProject: (projectId: string) => void;
  openWorkspace: (workspaceId: string) => void | Promise<void>;
  openManagementPage: (page: ManagementPageIdValue) => void;
  openInbox?: (id: string) => void | Promise<void>;
  openTask?: (taskId: string) => void | Promise<void>;
}

interface ObjectLinkContextValue {
  openBook: (reference: BookReference | BookLocation) => Promise<void>;
  open: (target: ObjectLinkTarget) => Promise<void>;
  openPage: (page: ManagementPageIdValue) => void;
  openQuoteLocation: (location: QuoteLocation) => Promise<void>;
  quoteLocation: QuoteLocation | null;
  clearQuoteLocation: (location: QuoteLocation) => void;
}

const ObjectLinkContext = createContext<ObjectLinkContextValue | null>(null);

/** 由应用外壳挂在对话之上：提供打开会话与项目的方式；已归档会话的恢复确认在这里统一处理。 */
export function ObjectLinkProvider({
  openAssistant, openSession, openProject, openWorkspace, openManagementPage, openTask, openBook, openInbox, children,
}: ObjectLinkOpeners & { children: ReactNode }) {
  const confirm = useConfirm();
  const { sessions } = useWorkspaceStores();

  const [quoteLocation, setQuoteLocation] = useState<QuoteLocation | null>(null);

  function showSession(session: WorkspaceSession, location?: QuoteLocation) {
    return openSession(session).then(opened => {
      if (opened && location) setQuoteLocation(location);
    });
  }

  async function open(target: ObjectLinkTarget, location?: QuoteLocation): Promise<void> {
    if (target.kind === 'book') { try { await getBook(target.id); await openBook?.(target.id); } catch { /* 失效对象保留文字，不伪造新的来源。 */ } return; }
    if (target.kind === 'inbox') { await openInbox?.(target.id); return; }
    if (target.kind === 'task') { await openTask?.(target.id); return; }
    if (target.kind === 'project') {
      openProject(target.id);
      return;
    }
    if (target.kind === 'workspace') {
      await openWorkspace(target.id);
      return;
    }
    if (location && target.id === GLOBAL_ASSISTANT_SESSION_ID) {
      if (await openAssistant()) setQuoteLocation(location);
      return;
    }
    if (location) await sessions.ensureLoaded();
    const session = sessions.snapshot()?.find((candidate) => candidate.sessionId === target.id);
    if (!session) {
      if (location) throw new Error('找不到来源会话。');
      return;
    }
    if (session.archivedAt === null) {
      await showSession(session, location);
      return;
    }
    // 已归档：先说明需要恢复，用户确认后才恢复；恢复失败时原因留在卡上。
    let restoredNotice: string | null = null;
    const restored = await confirm({
      title: `「${session.title}」已归档`,
      description: '需要先恢复，才能在工作区打开。',
      details: ['恢复后它回到原来的工作区，对话历史、工作目录与父子关系照旧。'],
      confirmLabel: '恢复并打开',
      action: async () => {
        restoredNotice = restoreNoticeText(session.title, await sessions.restore(session.sessionId));
      },
    });
    if (!restored) return;
    // 临时目录在归档期间已移到废纸篓：先让人看到说明，再决定是否过去。
    if (restoredNotice && !await confirm({
      title: `已恢复「${session.title}」`,
      description: restoredNotice,
      confirmLabel: '在工作区打开',
      cancelLabel: '留在这里',
    })) return;
    await showSession({ ...session, archivedAt: null }, location);
  }

  return <ObjectLinkContext.Provider value={{
    open, openPage: openManagementPage,
    openQuoteLocation: location => open({ kind: 'session', id: location.sourceSessionId }, location),
    quoteLocation,
    clearQuoteLocation: location => setQuoteLocation(current => current === location ? null : current),
    openBook: async reference => {
      const book = await getBook(reference.bookId);
      if ('position' in reference ? validBookLocation(book, reference) : validBookReference(book, reference)) await openBook?.(book.id, reference);
    },
  }}>{children}</ObjectLinkContext.Provider>;
}

/**
 * 对话中打开对象的方式（与对象链接同一路径，已归档的会话先在确认卡上说明需要恢复）；
 * 不在 ObjectLinkProvider 内时为 null，调用方不给入口。
 */
export function useObjectOpener(): ((target: ObjectLinkTarget) => Promise<void>) | null {
  return useContext(ObjectLinkContext)?.open ?? null;
}

/** 跨会话引用跟随原有会话跳转；来源会话的主视图接收一次定位请求。 */
export function useQuoteLocation() {
  return useContext(ObjectLinkContext);
}

/** 对话中打开管理页的方式（回执上的“打开设置 · 模型”等）；不在 ObjectLinkProvider 内时为 null。 */
export function usePageOpener(): ((page: ManagementPageIdValue) => void) | null {
  return useContext(ObjectLinkContext)?.openPage ?? null;
}

/** 按 id 从共享列表核对对象：会话（含已归档）、项目或工作区；列表还没读到或找不到时为 null。 */
function useLinkedObject(target: ObjectLinkTarget): { title: string; archived: boolean } | null {
  const [bookTitle, setBookTitle] = useState<string | null>(null);
  const inbox = useTaskRequests();
  const { store, tasks } = useTasks();
  const { sessions, ensureLoaded } = useWorkspaceSessions();
  const { workspaces, ensureLoaded: ensureWorkspacesLoaded } = useWorkspaces();
  useEffect(() => {
    if (target.kind === 'book') { void getBook(target.id).then(book => setBookTitle(book.title)).catch(() => setBookTitle(null)); return; }
    if (target.kind === 'inbox') {
      const read = mobileStorage() ? inbox.store?.readDetail(target.id) : inbox.store?.refreshInbox();
      void read?.catch(() => undefined);
      return;
    }
    if (target.kind === 'task') { if (!tasks.some((task) => task.taskId === target.id)) void store?.load(target.id).catch(() => undefined); return; }
    if (target.kind === 'session') void ensureLoaded().catch(() => undefined);
    else void ensureWorkspacesLoaded().catch(() => undefined);
  }, [target.kind, target.id, ensureLoaded, ensureWorkspacesLoaded, store]);
  if (target.kind === 'book') return bookTitle ? { title: bookTitle, archived: false } : null;
  if (target.kind === 'inbox') { const item = inbox.items.find((value) => value.id === target.id); return item ? { title: item.title, archived: false } : null; }
  if (target.kind === 'task') { const task = tasks.find((task) => task.taskId === target.id); return task ? { title: task.title, archived: false } : null; }
  if (target.kind === 'session') {
    const session = sessions?.find((candidate) => candidate.sessionId === target.id);
    return session ? { title: session.title, archived: session.archivedAt !== null } : null;
  }
  if (target.kind === 'workspace') {
    const workspace = workspaces?.find((candidate) => candidate.workspaceId === target.id);
    return workspace ? { title: workspace.name, archived: false } : null;
  }
  const project = workspaces?.find((candidate) => candidate.project?.projectId === target.id)?.project;
  return project ? { title: project.name, archived: false } : null;
}

/**
 * 一个对象链接。能核对到对象时是按钮（样式像链接），否则只显示文字。
 * variant：inline 用在回复正文里；chip 用在运行轨迹工具行上。
 */
type TaskReference = Extract<AssistantToolObjectRef, { kind: 'task' }>;
const RemoteTaskReferenceContext = createContext<ReadonlyMap<string, TaskReference> | null>(null);

/** 只使用对话内已返回的任务事实，不读取任务接口。状态是最近一次工具查询或操作的快照。 */
export function RemoteTaskReferences({ records, children }: { records: readonly ToolExecution[] | undefined; children: ReactNode }) {
  const references = useMemo(() => {
    const latest = new Map<string, { cursor: number; ref: TaskReference }>();
    for (const record of records ?? []) {
      const cursor = Number(record.cursor);
      for (const ref of record.result?.refs ?? []) {
        if (ref.kind === 'task' && ref.status && cursor >= (latest.get(ref.taskId)?.cursor ?? 0)) latest.set(ref.taskId, { cursor, ref });
      }
    }
    return new Map([...latest].map(([id, entry]) => [id, entry.ref]));
  }, [records]);
  return <RemoteTaskReferenceContext.Provider value={references}>{children}</RemoteTaskReferenceContext.Provider>;
}

/** 手机页面能打开的对象；其余对象只显示文字。 */
function deviceTarget({ kind, id }: ObjectLinkTarget): Target | null {
  if (kind === 'session') return id === GLOBAL_ASSISTANT_SESSION_ID ? null : { kind: 'work', id };
  return kind === 'task' || kind === 'inbox' ? { kind, id } : null;
}

export function ObjectLink(props: { target: ObjectLinkTarget; children: ReactNode; variant?: 'inline' | 'chip' }) {
  const remote = useRemoteConversation();
  const references = useContext(RemoteTaskReferenceContext);
  const deviceNav = useContext(DeviceNavContext);
  if (!remote) return <LocalObjectLink {...props} />;
  const task = props.target.kind === 'task' ? references?.get(props.target.id) : undefined;
  const content = task?.status ? `${task.label}（${TASK_STATUS_LABELS[task.status]}）` : props.children;
  const destination = deviceNav ? deviceTarget(props.target) : null;

  if (deviceNav && destination) return (
    <button type="button" className={`object-link ${props.variant ?? 'inline'}`} onClick={() => deviceNav.open(destination)}>{content}</button>
  );
  return <span className="object-link unavailable">{content}</span>;
}

function LocalObjectLink({ target, children, variant = 'inline' }: {
  target: ObjectLinkTarget;
  children: ReactNode;
  variant?: 'inline' | 'chip';
}) {
  const context = useContext(ObjectLinkContext);
  const object = useLinkedObject(target);
  const className = `object-link ${variant}${object?.archived ? ' archived' : ''}`;
  if (!context || !object) return <span className={`${className} unavailable`} title="来源不存在或尚未读取，暂不可打开">{children}</span>;
  const title = target.kind === 'inbox' ? `在 Inbox 查看「${object.title}」` : target.kind === 'task' ? `打开任务「${object.title}」` : target.kind === 'project'
    ? `打开设置 · 项目「${object.title}」`
    : target.kind === 'workspace'
      ? `切到工作区「${object.title}」`
      : object.archived ? `「${object.title}」已归档，恢复后才能在工作区打开` : `在工作区打开「${object.title}」`;
  return (
    <Tooltip content={title}>
      <button
        type="button"
        className={className}
        data-object-kind={target.kind}
        data-object-id={target.id}
        onClick={() => void context.open(target)}
      >
        {children}
        {object.archived && <span className="object-link-mark">已归档</span>}
      </button>
    </Tooltip>
  );
}

export function BookReferenceLink(props: { reference: BookReference | BookLocation }) {
  const remote = useRemoteConversation();
  return remote ? <span>书籍引用</span> : <LocalBookReferenceLink {...props} />;
}

function LocalBookReferenceLink({ reference }: { reference: BookReference | BookLocation }) {
  const context = useContext(ObjectLinkContext);
  const [available, setAvailable] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => { let cancelled = false; void getBook(reference.bookId).then(book => { if (!cancelled) setAvailable('position' in reference ? validBookLocation(book, reference) : validBookReference(book, reference)); }).catch(() => { if (!cancelled) setAvailable(false); }); return () => { cancelled = true; }; }, [reference]);
  return <><button className="object-link inline" disabled={!context || !available} onClick={() => void context?.openBook(reference).catch(e => setError((e as Error).message))}>{available ? '定位书籍原文' : '原位置已失效'}</button>{error && <small role="alert">{error}</small>}</>;
}

/** 工具行上最多直接列出的对象数；更多的只写数量（完整结果在回复正文里）。 */
export const TOOL_ROW_MAX_OBJECT_LINKS = 6;

/** 内部工具结果涉及的会话、项目与工作区：工具行上的一排可以点开的标签。 */
export function ObjectRefLinks({ refs }: { refs: readonly AssistantToolObjectRef[] }) {
  const targets = refs.map((ref): { target: ObjectLinkTarget; label: string } =>
    ref.kind === 'session' ? { target: { kind: 'session', id: ref.sessionId }, label: ref.label }
      : ref.kind === 'project' ? { target: { kind: 'project', id: ref.projectId }, label: ref.label }
        : ref.kind === 'task' ? { target: { kind: 'task', id: ref.taskId }, label: ref.label }
        : { target: { kind: 'workspace', id: ref.workspaceId }, label: ref.label });
  if (targets.length === 0) return null;
  const shown = targets.slice(0, TOOL_ROW_MAX_OBJECT_LINKS);
  return (
    <div className="run-trace-refs">
      {shown.map(({ target, label }) => (
        <ObjectLink key={`${target.kind}:${target.id}`} target={target} variant="chip">{label}</ObjectLink>
      ))}
      {targets.length > shown.length && <small>等 {targets.length} 个</small>}
    </div>
  );
}
