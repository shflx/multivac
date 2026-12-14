import { useEffect, useId, useRef, useState, type MutableRefObject, type ReactNode } from 'react';
import { ArrowRight, CheckCircle2, Clock, ShieldCheck } from 'lucide-react';
import { Type } from 'typebox';
import { InboxItemSchema, type InboxDecision, type InboxItem } from '@multivac/contracts';
import { fetchJson } from '../../data/assistant-api.js';
import { useRemoteConversation } from '../assistant/remote-context.js';
import { approvedDetail, authorizationDeadline, AUTHORIZATION_OUTCOMES, AUTHORIZATION_TOOL_ACTIONS, GRANT_REVOKE_PLACES } from '../assistant/tool-authorizations.js';
import { TaskReviewItems } from './task-review-items.js';
import { ArtifactPreview } from './artifact-preview.js';
import { McpRequestEvidence } from './mcp-request-evidence.js';
import { ExpandableContent } from '../../components/expandable-content.js';
import { MarkdownBody } from '../assistant/markdown-body.js';
import { useTaskRequests } from './task-requests-provider.js';
import { ReviewOpinion } from '../authorizations/review-opinion.js';

export const INBOX_LABELS: Record<InboxItem['kind'], string> = { clarification: '澄清', authorization: '工具授权', external: '外发授权', review: '成果验收', recovery: '恢复确认', notification: '提醒通知', mcp: 'MCP 调用授权' };

/** 清理通知文本里后端拼接的英文运行状态码，保留人类可读的中文表达。 */
export function formatInboxTitle(item: InboxItem): string {
  if (!item.notification) return item.title;
  return item.title
    .replace(/\s*·\s*succeeded\b\s*/u, ' · ')
    .replace(/\s*·\s*failed\b/u, ' · 失败')
    .replace(/\s*·\s*stopped\b/u, ' · 已停止')
    .replace(/\s*·\s*cancelled\b/u, ' · 已取消');
}

function Facts({ entries }: { entries: [string, ReactNode][] }) {
  return <dl className="inbox-fact-card">{entries.filter(([, value]) => value !== null && value !== undefined && value !== '').map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>;
}

interface Choice { value: string; label: string; description: string; disabled?: boolean }
function DecisionOptions({ legend, choices, value, onChange, disabled }: { legend: string; choices: Choice[]; value: string; onChange: (value: string) => void; disabled: boolean }) {
  const name = useId();
  return <fieldset className="inbox-decision-options" disabled={disabled}><legend className="inbox-section-label">{legend}</legend>{choices.map(choice => <label key={choice.value} className={`inbox-decision-option${value === choice.value ? ' selected' : ''}${choice.disabled ? ' unavailable' : ''}`}>
    <input type="radio" name={name} value={choice.value} checked={value === choice.value} disabled={choice.disabled} onChange={() => onChange(choice.value)} /><span><strong>{choice.label}</strong><small>{choice.description}</small></span>
  </label>)}</fieldset>;
}

function formatDelayedNote(localTime: string, createdAt: string) {
  const pad = (n: number) => String(n).padStart(2, '0');
  const delivered = new Date(createdAt);
  const deliveredStr = Number.isNaN(delivered.getTime())
    ? createdAt
    : `${delivered.getFullYear()}-${pad(delivered.getMonth() + 1)}-${pad(delivered.getDate())} ${pad(delivered.getHours())}:${pad(delivered.getMinutes())}`;
  const scheduled = localTime.replace('T', ' ').slice(0, 16);
  const sameDay = scheduled.slice(0, 10) === deliveredStr.slice(0, 10);
  return `原定 ${scheduled}，服务重启后于 ${sameDay ? deliveredStr.slice(11) : deliveredStr} 送达`;
}

export function inboxReceipt(item: InboxItem): string {
  if (item.scheduleInput) return `回应已保存：${item.scheduleInput.answer}`;
  if (item.notification) return '已知道，通知处理结束。';
  if (item.mcp?.revokedAt) return '本次 MCP 许可已撤销；这不代表已开始的远端操作已停止。';
  if (item.mcp) return item.mcp.status === 'allowed' ? '已允许本次 MCP 调用，实际执行结果请在来源会话核对。' : item.mcp.status === 'denied' ? '已拒绝本次 MCP 调用。' : 'MCP 请求已过期、取消或失效，未因此取得许可。';
  if (item.authorization) return item.authorization.status === 'approved' ? approvedDetail(item.authorization) : item.authorization.status === 'pending' ? '' : AUTHORIZATION_OUTCOMES[item.authorization.status].detail;
  if (item.external) return item.external.result || '发布请求已处理。';
  if (item.human) return item.human.status === 'answered' ? `回应已保存${item.human.answer ? `：${item.human.answer}` : ''}` : item.human.reason || '请求已失效。';
  return '本项已处理。';
}

/** Inbox 采用证据、决定和固定操作栏；仍通过共享请求存储提交原业务决定。 */
export function InboxRequestDetail({ item, titleId, active, onRetainSelection, next, onNext, onReturn, onFinish, compact, mobile = false, scroll, choices }: {
  item: InboxItem;
  /** 请求原文作为本项标题放在滚动区顶部，供详情区域引用。 */
  titleId: string;
  active: boolean; onRetainSelection: () => void;
  next: InboxItem | undefined; onNext: (id: string) => void; onReturn: () => void; onFinish: () => void; compact: boolean; mobile?: boolean;
  scroll: MutableRefObject<Record<string, number>>; choices: MutableRefObject<Record<string, string>>;
}) {
  const { store, drafts, errors, pending, uncertainDecisions } = useTaskRequests();
  // 远程入口不产生长期授权，服务端同样拒绝记住范围；这里只展示可用选项。
  const remote = useRemoteConversation();
  const [choice, setChoice] = useState(() => choices.current[item.id] ?? (item.kind === 'authorization' || item.kind === 'mcp' ? 'once' : ''));
  const [checking, setChecking] = useState(false);
  const [checkError, setCheckError] = useState('');
  const body = useRef<HTMLDivElement>(null);
  const result = useRef<HTMLDivElement>(null);
  const answer = useRef<HTMLTextAreaElement>(null);
  const human = item.human;
  const authorization = item.authorization;
  const external = item.external;
  const mcp = item.mcp;
  const notification = item.notification;
  const draft = drafts[item.id] ?? '';
  const busy = pending.has(item.id) || checking;
  const resolved = item.status !== 'pending' && item.status !== 'unknown';
  const uncertain = mobile && item.status === 'pending' && uncertainDecisions.has(item.id);
  const remember = remote ? undefined : authorization?.remember;
  const safeChoice = authorization && (choice === 'project' && !remember?.projectId || choice === 'session' && !remember) ? 'once' : choice;
  useEffect(() => { if (active) setChoice(choices.current[item.id] ?? (item.kind === 'authorization' || item.kind === 'mcp' ? 'once' : '')); }, [active, item.id, item.kind, choices]);
  useEffect(() => { if (active && resolved) result.current?.focus({ preventScroll: true }); }, [active, resolved]);
  useEffect(() => { if (active && (choice === 'changes' || choice === 'answer')) answer.current?.focus({ preventScroll: true }); }, [active, choice]);
  useEffect(() => { if (active && body.current) body.current.scrollTop = scroll.current[item.id] ?? 0; }, [active, item.id, scroll]);
  function choose(value: string) { choices.current[item.id] = value; setChoice(value); }
  function decide(value: InboxDecision['decision']) {
    if (!store || busy || uncertain) return;
    // 管理页默认显示首项；提交前固定选中项，让回执保留在原位。
    onRetainSelection();
    void store.decideItem(item, value, mobile);
  }
  async function checkDecision() {
    if (!store || checking) return;
    setChecking(true);
    setCheckError('');
    try { await store.refreshInbox(); }
    catch { setCheckError('暂时无法读取结果，请稍后再试。'); }
    finally { setChecking(false); }
  }
  async function reconcile() {
    if (!store || checking) return;
    onRetainSelection();
    setChecking(true); setCheckError('');
    try {
      const response = await fetchJson(`/api/inbox/${encodeURIComponent(item.id)}/reconcile`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }, Type.Object({ item: InboxItemSchema }));
      store.applyInbox(response.item);
    } catch { setCheckError('远端核对失败，请稍后重试；没有再次执行发布。'); }
    finally { setChecking(false); }
  }
  const mcpChoices: Choice[] = [
    { value: 'once', label: '允许本次', description: '执行当前调用。' },
    { value: 'deny', label: '拒绝', description: '终止当前调用。' },
    ...(!remote ? [
      { value: 'always-tool', label: '总是允许此工具', description: '为此工具保存允许策略。' },
      { value: 'always-service', label: '总是允许此服务', description: '将服务默认策略改为允许。保留其他工具的覆盖。' },
    ] : []),
  ];
  const safeMcpChoice = mcpChoices.some(option => option.value === choice) ? choice : 'once';
  const finishLabel = compact ? '关闭 Inbox' : '返回任务面板';
  const replyInput = resolved ? null
    : item.scheduleInput ? { label: '回应', placeholder: '填写对本问题的回应；不扩大原执行权限' }
    : item.kind === 'review' && choice === 'changes' ? { label: '修改意见', placeholder: '说明需要修改的内容和期望结果' }
    : !notification && !mcp && !authorization && !external && item.kind !== 'recovery' && item.kind !== 'review' ? { label: '回应', placeholder: '输入你的决定或补充说明…' }
    : null;
  let actions: ReactNode;
  if (resolved) actions = next ? <>{compact && <button className="secondary-button" onClick={onReturn}>返回列表</button>}<button className="primary-button inbox-next" aria-label={`处理下一项：${next.title}`} title={`处理下一项：${formatInboxTitle(next)}`} onClick={() => onNext(next.id)}><span>处理下一项</span><ArrowRight aria-hidden="true" /></button></> : <button className="primary-button" onClick={onFinish}>{finishLabel}</button>;
  else if (uncertain) actions = <button className="secondary-button" disabled={busy} onClick={() => void checkDecision()}>刷新核对结果</button>;
  else if (notification) actions = <>{compact && <button className="secondary-button" onClick={onReturn}>返回列表</button>}<button className="primary-button" disabled={busy} onClick={() => decide('acknowledge')}>知道了</button></>;
  else if (external) actions = item.status === 'unknown' ? external.status === 'unknown' ? <button className="secondary-button" disabled={busy} onClick={() => void reconcile()}>只读核对远端结果</button> : <span className="inbox-action-note">正在发布，等待服务端核对结果。</span> : <><button className="secondary-button" disabled={busy} onClick={() => decide('deny')}>拒绝发布</button><button className="primary-button" disabled={busy} onClick={() => decide('once')}>允许本次发布</button></>;
  else if (mcp) actions = <button className="primary-button" disabled={busy || !mcpChoices.some(option => option.value === safeMcpChoice)} onClick={() => decide(safeMcpChoice as InboxDecision['decision'])}>确认决定</button>;
  else if (authorization) actions = <><button className="secondary-button" disabled={busy} onClick={() => decide('deny')}>拒绝</button><button className="primary-button" disabled={busy} onClick={() => decide(safeChoice as 'once' | 'session' | 'project')}>允许并继续</button></>;
  else if (item.kind === 'recovery') actions = <>{compact && <button className="secondary-button" onClick={onReturn}>返回列表</button>}<button className="primary-button" disabled={busy || !choice || choice !== 'stop' && !human?.recovery?.canResume} onClick={() => decide(choice as 'continue' | 'restart' | 'stop')}>确认恢复方式</button></>;
  else if (item.kind === 'review') actions = choice === 'changes' ? <><button className="secondary-button" disabled={busy} onClick={() => choose('')}>返回</button><button className="primary-button" disabled={busy || !draft.trim()} onClick={() => decide('changes')}>提交修改意见</button></> : <><button className="secondary-button" disabled={busy} onClick={() => choose('changes')}>提出修改</button><button className="primary-button" disabled={busy} onClick={() => decide('accept')}>接受成果</button></>;
  else actions = <><button className="secondary-button" disabled={busy} onClick={() => decide('deny')}>不采用</button><button className="primary-button" disabled={busy || !draft.trim()} onClick={() => decide('answer')}>提交回应</button></>;
  const hasEvidenceBelow = !resolved && Boolean(mcp || authorization || external || item.kind === 'recovery' || item.kind === 'review');
  const titleBody = <MarkdownBody identity={`inbox:${item.id}`} text={formatInboxTitle(item)} />;
  const notificationDelayed = notification ? Date.parse(notification.createdAt) - Date.parse(notification.scheduledAt) > 30_000 : false;
  const hasReviewContent = Boolean(item.artifactVersionId || human?.reviewItems?.length);
  return <>
    <div className="inbox-detail-scroll" ref={body} onScroll={event => { if (active) scroll.current[item.id] = event.currentTarget.scrollTop; }}>
      <div className="inbox-detail-inner">
        {/* 仅当下方还有结构化证据/选项时折叠超长正文；纯阅读的澄清与通知直接完整铺开自然滚动。 */}
        <div id={titleId} className="inbox-request-title">
          {hasEvidenceBelow ? <ExpandableContent maxHeight={180}>{titleBody}</ExpandableContent> : titleBody}
        </div>
        {notification && notificationDelayed && <div className="inbox-delayed-note" role="note">
          <Clock aria-hidden="true" />
          <span><strong>延迟补发</strong> · {formatDelayedNote(notification.localTime, notification.createdAt)}</span>
        </div>}
        {resolved ? <div ref={result} className="inbox-decision-result" role="status" tabIndex={-1}>
          <div className="inbox-decision-receipt">
            <CheckCircle2 aria-hidden="true" />
            <div>
              <h3>{inboxReceipt(item)}</h3>
              {human?.reason && <p>{human.reason}</p>}
            </div>
          </div>
          {!next && <div className="inbox-completion inline"><h3>全部处理完毕</h3><p>新的决策请求会显示在这里。</p></div>}
        </div> : <>
          {item.scheduleInput ? null : notification ? null : mcp ? <><McpRequestEvidence request={mcp} /><DecisionOptions legend="调用决定" choices={mcpChoices} value={safeMcpChoice} onChange={choose} disabled={busy} /></> : authorization ? <section className="inbox-evidence">
            <Facts entries={authorization.bash ? [
              ['操作', '执行命令'],
              ['启动目录', <code>{authorization.targetPath}</code>],
              ...(authorization.bash.targets.length ? [['范围外路径', <>{authorization.bash.targets.map((target, index) => <span key={target}>{index > 0 && '、'}<code>{target}</code></span>)}</>] as [string, ReactNode]] : []),
              ['工作目录', <code>{authorization.workingDirectory.path}</code>],
              ['有效期', authorizationDeadline(authorization)],
            ] : [
              ['操作', AUTHORIZATION_TOOL_ACTIONS[authorization.toolName]],
              ['目标路径', <code>{authorization.targetPath}</code>],
              ['工作目录', <code>{authorization.workingDirectory.path}</code>],
              ['有效期', authorizationDeadline(authorization)],
            ]} />
            <ReviewOpinion review={authorization.review} />
            {authorization.bash && <div className="inbox-block">
              <div className="inbox-section-label">命令全文（不在沙箱中运行）</div>
              <pre className="inbox-output-preview">{authorization.bash.command}</pre>
            </div>}
            <DecisionOptions legend="允许范围" value={safeChoice} onChange={choose} disabled={busy} choices={[
              { value: 'once', label: '仅这一次', description: authorization.bash ? '只放行这条命令的这次执行' : '再次执行相同操作时仍需确认' },
              ...(remember ? [{ value: 'session', label: '当前会话', description: `允许本会话中${AUTHORIZATION_TOOL_ACTIONS[authorization.toolName]}「${remember.directory}」及其子目录` }] : []),
              ...(remember?.projectId ? [{ value: 'project', label: '当前项目', description: `允许当前项目中的会话${AUTHORIZATION_TOOL_ACTIONS[authorization.toolName]}「${remember.directory}」及其子目录` }] : []),
            ]} />
            {remote && (mobile || authorization.remember) && <p className="inbox-hint">远程入口只能授权本次；记住授权请在本机处理。</p>}
            {safeChoice !== 'once' && <p className="inbox-grant-note"><ShieldCheck aria-hidden="true" /><span>记住的授权可在{safeChoice === 'project' ? GRANT_REVOKE_PLACES.project : GRANT_REVOKE_PLACES.session}中撤销。</span></p>}
          </section> : external ? <section className="inbox-evidence">
            <Facts entries={[
              ['目标仓库', external.target],
              ['远端分支', <code>{external.ref}</code>],
              ['固定提交', <code>{external.commit}</code>],
              ['认证方式', external.account],
            ]} />
            <div className="inbox-block">
              <div className="inbox-section-label">待发布内容</div>
              <pre className="inbox-output-preview">{external.summary}</pre>
            </div>
            {external.result && <p role="status">{external.result}</p>}
            <p className="inbox-hint">仅推送到上述新分支；拒绝不会丢失已有本地成果。</p>
          </section> : item.kind === 'recovery' ? <section className="inbox-evidence">
            <Facts entries={[
              ['中断原因', human?.recovery?.reason],
              ['最后检查点', human?.recovery?.checkpoint ?? '无持久化检查点'],
              ['未核对工具', human?.recovery?.pendingTools ? `${human.recovery.pendingTools} 项` : '无'],
              ['工作目录', human?.recovery?.directory ? <code>{human.recovery.directory}</code> : '尚无执行目录'],
            ]} />
            {(Boolean(human?.recovery?.pendingTools) || !human?.recovery?.canResume) && <p className="inbox-operation-effect">
              {!human?.recovery?.canResume ? '停止状态或副作用尚未核实，继续和重做暂不可用。' : '存在未核对的工具调用；恢复时会保留现有目录，不回滚或重放旧操作。'}
            </p>}
            <DecisionOptions legend="选择恢复方式" value={choice} onChange={choose} disabled={busy} choices={[
              { value: 'continue', label: '继续上次执行', description: '复用原会话，核对遗留命令后继续', disabled: !human?.recovery?.canResume },
              { value: 'restart', label: '从安全起点重新执行', description: '保留已有变更，从新会话核对后执行', disabled: !human?.recovery?.canResume },
              { value: 'stop', label: '保持停止', description: '保留现场，不恢复任务' },
            ]} />
          </section> : item.kind === 'review' ? <section className="inbox-evidence">
            {hasReviewContent ? <>
              <div className="inbox-section-label">交付成果</div>
              {item.artifactVersionId && <ArtifactPreview versionId={item.artifactVersionId} url={`/api/inbox/${encodeURIComponent(item.id)}/artifact`} />}
              <TaskReviewItems request={human} inboxId={item.id} />
            </> : <p className="inbox-empty-artifact">无附带文件成果，请根据上方说明直接确认验收。</p>}
          </section> : null}
        </>}
        {(!mobile || !resolved) && (errors[item.id] || checkError) && <p className="inbox-error" role="alert">{[errors[item.id], checkError].filter(Boolean).join("。")}{!uncertain && errors[item.id] && draft && <button className="inline-link" onClick={() => void store?.retryDraft(item.id)}>保留本窗口草稿并重试保存</button>}</p>}
      </div>
    </div>
    <footer className={`inbox-action-bar${replyInput ? ' with-reply' : ''}`}>
      {replyInput && <textarea ref={answer} className="inbox-reply-input" aria-label={replyInput.label} maxLength={4000} rows={3} value={draft} placeholder={replyInput.placeholder} disabled={busy} onChange={event => store?.draft(item.id, event.target.value)} />}
      {replyInput ? <div className="inbox-action-buttons">{actions}</div> : actions}
    </footer>
  </>;
}
