import { useEffect, useRef, useState, type ReactNode } from 'react';
import { CheckCircle2, Inbox, Info, ListChecks, MessageSquare } from 'lucide-react';
import { GLOBAL_ASSISTANT_SESSION_ID, type InboxDecision, type InboxItem } from '@multivac/contracts';
import { AssistantApiError } from '../../data/assistant-api.js';
import { MarkdownBody } from '../../features/assistant/markdown-body.js';
import { AUTHORIZATION_TOOL_ACTIONS, authorizationDeadline } from '../../features/assistant/tool-authorizations.js';
import { ReviewOpinion } from '../../features/authorizations/review-opinion.js';
import { ArtifactPreview } from '../../features/tasks/artifact-preview.js';
import { InboxPullButton } from '../../features/tasks/inbox-pull-button.js';
import { formatDelayedNote, formatInboxTitle, INBOX_LABELS, inboxReceipt } from '../../features/tasks/inbox-request-detail.js';
import { McpRequestEvidence } from '../../features/tasks/mcp-request-evidence.js';
import { plainSummary } from '../../features/tasks/task-panel-state.js';
import { useTaskRequests } from '../../features/tasks/task-requests-provider.js';
import { TaskReviewItems } from '../../features/tasks/task-review-items.js';
import '../../features/tasks/inbox.css';
import type { DeviceNav, LinkedPageProps } from './ports.js';
import { DetailHead, Empty, LinkRow, listTime, LoadError, RootHead, Skeleton } from './tasks-ui.js';

export function DeviceInbox({ active, nav, selected }: LinkedPageProps) {
  return <div className="dt-root">
    {selected === null ? <div className="dt-page"><InboxList nav={nav} /></div> : <InboxDetail key={selected} id={selected} active={active} nav={nav} />}
  </div>;
}

function InboxList({ nav }: { nav: DeviceNav }) {
  const { visiblePending, uncertainDecisions, loaded, inboxError, pullMeta, pullError, store } = useTaskRequests();
  const list = useRef<HTMLDivElement>(null);
  return <>
    <RootHead title="Inbox" note={!!visiblePending.length && `${visiblePending.length} 项待处理`} nav={nav}>
      {pullMeta?.enabled && nav.writable && <InboxPullButton list={list} />}
    </RootHead>
    <div className="dt-scroll" ref={list} tabIndex={-1}>
      {(inboxError || pullError) && <LoadError message={inboxError || pullError} onRetry={() => void store?.refreshInbox().catch(() => undefined)} />}
      {!loaded && !inboxError && <Skeleton label="正在读取 Inbox…" />}
      {loaded && !visiblePending.length && <Empty icon={<CheckCircle2 aria-hidden="true" />} title="全部处理完毕">会话、任务和提醒里需要你决定的事会出现在这里。</Empty>}
      <div className="dt-cards">{visiblePending.map(item => <button type="button" className="dt-inbox-card" key={item.id} onClick={() => nav.open({ kind: 'inbox', id: item.id })}>
        <span className="dt-inbox-kind"><i className={`dt-dot ${item.blocksWork ? 'warn' : 'muted'}`} aria-hidden="true" />{INBOX_LABELS[item.kind]}
          <time dateTime={item.createdAt}>{listTime(item.createdAt)}</time></span>
        <strong>{plainSummary(formatInboxTitle(item))}</strong>
        {(item.sourceLabel || uncertainDecisions.has(item.id)) && <small>{[item.sourceLabel, uncertainDecisions.has(item.id) && '结果待核对'].filter(Boolean).join(' · ')}</small>}
      </button>)}</div>
    </div>
  </>;
}

function InboxDetail({ id, active, nav }: { id: string; active: boolean; nav: DeviceNav }) {
  const { items, store } = useTaskRequests();
  const current = items.find(item => item.id === id);
  // 已在别处处理的条目会先从待处理列表移除，再补读结果；间隙内保留原文但不能操作。
  const last = useRef(current);
  if (current) last.current = current;
  const item = current ?? last.current;
  const present = current !== undefined;
  const [failure, setFailure] = useState<{ kind: 'missing' } | { kind: 'error'; message: string } | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!active || !nav.writable || !store) return;
    let stopped = false;
    void store.readDetail(id).then(() => {
      if (stopped) return;
      setFailure(null);
      void store.seen(id);
    }, (error: unknown) => {
      if (stopped) return;
      setFailure(error instanceof AssistantApiError && error.status === 404 ? { kind: 'missing' }
        : { kind: 'error', message: error instanceof AssistantApiError ? error.message : '事项未读取，请检查连接后重试。' });
    });
    return () => { stopped = true; };
  }, [active, nav.writable, store, id, present, attempt]);

  const missing = failure?.kind === 'missing' && !present;
  if (!item || missing) return <div className="dt-page"><DetailHead title="Inbox" nav={nav} /><div className="dt-scroll">
    {missing ? <Empty icon={<Inbox aria-hidden="true" />} title="这项请求已不存在">它可能已经失效，或随来源一起被删除。</Empty>
      : failure?.kind === 'error' ? <LoadError message={failure.message} onRetry={() => setAttempt(count => count + 1)} />
        : <Skeleton label="正在读取事项…" />}
  </div></div>;
  return <InboxRequest item={item} present={present} nav={nav} readError={failure?.kind === 'error' ? failure.message : ''}
    onReload={() => setAttempt(count => count + 1)} />;
}

function InboxRequest({ item, present, nav, readError, onReload }: {
  item: InboxItem; present: boolean; nav: DeviceNav; readError: string; onReload: () => void;
}) {
  const { store, drafts, errors, pending, uncertainDecisions, visiblePending } = useTaskRequests();
  const [choice, setChoice] = useState('');
  const [checking, setChecking] = useState(false);
  const [checkError, setCheckError] = useState('');
  const result = useRef<HTMLDivElement>(null);
  const answer = useRef<HTMLTextAreaElement>(null);
  const resolved = item.status !== 'pending';
  const uncertain = !resolved && uncertainDecisions.has(item.id) && !pending.has(item.id);
  const busy = !nav.writable || !present || pending.has(item.id) || checking;
  const draft = drafts[item.id] ?? '';
  const next = visiblePending.find(value => value.id !== item.id);
  const revising = item.kind === 'review' && choice === 'changes';
  useEffect(() => { if (resolved) result.current?.focus({ preventScroll: true }); }, [resolved]);
  useEffect(() => { if (revising) answer.current?.focus({ preventScroll: true }); }, [revising]);

  const decide = (decision: InboxDecision['decision']) => { if (!busy && !uncertain) void store?.decideItem(item, decision, true); };
  async function check() {
    if (!store || checking) return;
    setChecking(true);
    setCheckError('');
    try { await store.readDetail(item.id); }
    catch { setCheckError('暂时无法读取结果，请稍后再试。'); }
    finally { setChecking(false); }
  }

  const button = (label: string, onClick: () => void, { primary = false, disabled = busy } = {}) =>
    <button type="button" className={`dt-button${primary ? ' primary' : ''}`} disabled={disabled} onClick={onClick}>{label}</button>;
  const primary = { primary: true };
  let actions: ReactNode;
  if (resolved) actions = <>
    {button('返回列表', () => nav.back(), { primary: !next, disabled: false })}
    {next && button('处理下一项', () => nav.open({ kind: 'inbox', id: next.id }), { primary: true, disabled: false })}
  </>;
  else if (uncertain) actions = button(checking ? '正在核对…' : '核对结果', () => void check(), primary);
  else if (item.kind === 'notification') actions = button('知道了', () => decide('acknowledge'), primary);
  else if (item.kind === 'authorization' || item.kind === 'mcp') actions = <>
    {button('拒绝', () => decide('deny'))}{button('仅允许这一次', () => decide('once'), primary)}
  </>;
  else if (item.kind === 'recovery') actions = button('确认恢复方式', () => decide(choice as 'continue' | 'restart' | 'stop'),
    { primary: true, disabled: busy || !choice || choice !== 'stop' && !item.human?.recovery?.canResume });
  else if (revising) actions = <>
    {button('返回', () => setChoice(''))}{button('提交修改意见', () => decide('changes'), { primary: true, disabled: busy || !draft.trim() })}
  </>;
  else if (item.kind === 'review') actions = <>
    {button('提出修改', () => setChoice('changes'))}{button('接受成果', () => decide('accept'), primary)}
  </>;
  else actions = <>
    {button('不采用', () => decide('deny'))}{button('提交回应', () => decide('answer'), { primary: true, disabled: busy || !draft.trim() })}
  </>;

  const reply = resolved || uncertain ? null : revising ? { label: '修改意见', placeholder: '说明需要修改的内容和期望结果' }
    : item.kind === 'clarification' ? { label: '回应', placeholder: '输入你的决定或补充说明' } : null;
  const error = [resolved ? '' : errors[item.id], checkError, readError].filter(Boolean).join(' ');
  const { taskId } = item;
  // 全局 Agent 的会话不是工作会话，不提供来源跳转。
  const sessionId = item.sessionId === GLOBAL_ASSISTANT_SESSION_ID ? null : item.sessionId;
  return <div className="dt-page">
    <DetailHead title={INBOX_LABELS[item.kind]} subtitle={[item.sourceLabel, listTime(item.createdAt)].filter(Boolean).join(' · ')} nav={nav} />
    <div className="dt-scroll dt-detail">
      <div className="dt-request-title"><MarkdownBody identity={`inbox:${item.id}`} text={formatInboxTitle(item)} /></div>
      {resolved ? <div ref={result} className={`dt-receipt${item.status === 'answered' ? '' : ' muted'}`} role="status" tabIndex={-1}>
        {item.status === 'answered' ? <CheckCircle2 aria-hidden="true" /> : <Info aria-hidden="true" />}<span>{inboxReceipt(item)}</span></div>
        : <Evidence item={item} choice={choice} onChoose={setChoice} disabled={busy || uncertain} />}
      {(taskId || sessionId) && <section><h3>来源</h3><div className="dt-card">
        {taskId ? <LinkRow icon={<ListChecks />} label="任务" title={item.sourceLabel || '查看任务'} onOpen={() => nav.open({ kind: 'task', id: taskId })} />
          : sessionId && <LinkRow icon={<MessageSquare />} label="会话" title={item.sourceLabel || '查看会话'} onOpen={() => nav.open({ kind: 'work', id: sessionId })} />}
      </div></section>}
      {error && <div className="dt-note danger" role="alert"><span>{error}</span>
        {readError ? <button type="button" className="dt-link" onClick={onReload}>重试</button>
          : !uncertain && errors[item.id] && draft && <button type="button" className="dt-link" disabled={busy} onClick={() => void store?.retryDraft(item.id).catch(() => undefined)}>保存草稿</button>}
      </div>}
    </div>
    <footer className="dt-bar">
      {uncertain && <p role="alert">没有收到处理结果，请先核对，避免重复提交。</p>}
      {reply && <textarea ref={answer} aria-label={reply.label} placeholder={reply.placeholder} maxLength={4000} rows={3} value={draft}
        disabled={pending.has(item.id)} onChange={event => store?.draft(item.id, event.target.value)} />}
      <div className="dt-bar-buttons">{actions}</div>
    </footer>
  </div>;
}

function Facts({ entries }: { entries: readonly (readonly [string, ReactNode])[] }) {
  return <dl className="dt-facts">{entries.filter(([, value]) => value).map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>;
}

const ONCE_NOTE = '需要长期允许时，请在电脑上设置。';

/** 做决定所需的依据；澄清与普通提醒只有正文。 */
function Evidence({ item, choice, onChoose, disabled }: { item: InboxItem; choice: string; onChoose: (value: string) => void; disabled: boolean }) {
  const { authorization, human, mcp, notification } = item;
  if (authorization) return <section className="dt-evidence">
    <pre>{authorization.bash?.command ?? authorization.targetPath}</pre>
    <Facts entries={[
      ['操作', authorization.bash ? '执行命令（不在沙箱中运行）' : AUTHORIZATION_TOOL_ACTIONS[authorization.toolName]],
      ['启动目录', authorization.bash && <code>{authorization.targetPath}</code>],
      ['范围外路径', !!authorization.bash?.targets.length && authorization.bash.targets.map(target => <code key={target}>{target}</code>)],
      ['工作目录', <code>{authorization.workingDirectory.path}</code>],
      ['有效期', authorizationDeadline(authorization)],
    ]} />
    <ReviewOpinion review={authorization.review} />
    <p className="dt-muted">只对这一次{AUTHORIZATION_TOOL_ACTIONS[authorization.toolName]}有效。{ONCE_NOTE}</p>
  </section>;

  if (mcp) return <section className="dt-evidence"><McpRequestEvidence request={mcp} /><p className="dt-muted">只对这一次调用有效。{ONCE_NOTE}</p></section>;

  if (notification) return Date.parse(notification.createdAt) - Date.parse(notification.scheduledAt) > 30_000
    ? <div className="dt-note"><span>{formatDelayedNote(notification.localTime, notification.createdAt)}</span></div> : null;

  if (item.kind === 'review') return <section className="dt-evidence">
    {item.artifactVersionId && <ArtifactPreview versionId={item.artifactVersionId} url={`/api/inbox/${encodeURIComponent(item.id)}/artifact`} />}
    <TaskReviewItems request={human} inboxId={item.id} />
    {!item.artifactVersionId && !human?.reviewItems?.length && <p className="dt-muted">没有附带文件成果，请根据上方说明验收。</p>}
  </section>;

  if (item.kind !== 'recovery') return null;
  const recovery = human?.recovery;
  const blocked = !recovery?.canResume;
  return <section className="dt-evidence">
    <Facts entries={[
      ['中断原因', recovery?.reason],
      ['最后检查点', recovery?.checkpoint ?? '没有保存检查点'],
      ['未核对工具', recovery?.pendingTools ? `${recovery.pendingTools} 项` : '无'],
      ['工作目录', recovery?.directory && <code>{recovery.directory}</code>],
    ]} />
    {blocked ? <div className="dt-note warn"><span>还没有核实上次执行是否已停止，暂时只能保持停止。</span></div>
      : !!recovery?.pendingTools && <div className="dt-note warn"><span>有未核对的工具调用；恢复时保留现有目录，不回滚或重放旧操作。</span></div>}
    <fieldset className="dt-radios" disabled={disabled}><legend>选择恢复方式</legend>
      {([
        ['continue', '继续上次执行', '沿用原会话，核对遗留操作后继续', blocked],
        ['restart', '重新执行', '保留已有变更，在新会话中核对后执行', blocked],
        ['stop', '保持停止', '保留现场，不恢复任务', false],
      ] as const).map(([value, label, description, unavailable]) => <label key={value}>
        <input type="radio" name={`recovery-${item.id}`} value={value} checked={choice === value} disabled={unavailable} onChange={() => onChoose(value)} />
        <span><strong>{label}</strong><small>{description}</small></span>
      </label>)}
    </fieldset>
  </section>;
}
