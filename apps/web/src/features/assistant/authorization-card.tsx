import { useEffect, useState } from 'react';
import { ObjectLink } from './object-links.js';
import { useRemoteConversation } from './remote-context.js';
import { useTaskRequests } from '../tasks/task-requests-provider.js';
import {
  ChevronRight,
  CircleAlert,
  CircleSlash,
  CircleStop,
  LoaderCircle,
  ScanEye,
  Shield,
  ShieldCheck,
  ShieldX,
  TimerOff,
} from 'lucide-react';
import {
  GLOBAL_ASSISTANT_SESSION_ID,
  type ToolAuthorizationDecision,
  type ToolAuthorizationRequest,
} from '@multivac/contracts';
import type { AuthorizationDecisionState } from './assistant-session.js';
import {
  AUTHORIZATION_OUTCOMES,
  AUTHORIZATION_TOOL_ACTIONS,
  GRANT_REVOKE_PLACES,
  approvedDetail,
  authorizationDeadline,
  rememberedScopeText,
} from './tool-authorizations.js';
import { WORKING_DIRECTORY_KINDS } from '../workspace/working-directory.js';
import { ReviewOpinion, hasReviewOpinion } from '../authorizations/review-opinion.js';
import { useWorkspaces } from '../workspace/workspace-sessions-provider.js';

import { mobileStorage, useMobileWritable } from '../../data/mobile-runtime.js';

interface AuthorizationCardProps {
  request: ToolAuthorizationRequest;
  decision?: AuthorizationDecisionState | undefined;
  onDecide: (decision: ToolAuthorizationDecision) => void;
}

const OUTCOME_ICONS = {
  approved: ShieldCheck,
  denied: ShieldX,
  cancelled: CircleStop,
  expired: TimerOff,
  invalidated: CircleSlash,
} as const;

interface DecisionOption {
  decision: ToolAuthorizationDecision;
  label: string;
  className: string;
}

/**
 * 待授权卡上的选项，按原型从窄到宽排列，最宽的可用范围作为主按钮：
 * 有可记住的范围且会话属于项目时是“本项目内始终允许”，只能记在会话上时是“本会话内允许”，
 * 不能记住（目录范围过大，或是全局 Multivac 的对话）时只有“仅这一次”。不属于项目的会话不出现“本项目内”。
 */
export function decisionOptions(request: ToolAuthorizationRequest, device = false): DecisionOption[] {
  const remember = request.remember;
  const widest = 'once';
  const option = (decision: ToolAuthorizationDecision, label: string): DecisionOption => ({
    decision, label, className: decision === widest ? 'primary-button' : 'secondary-button',
  });
  const deny: DecisionOption = { decision: 'deny', label: '拒绝', className: 'secondary-button danger' };
  // 手机只处理这一次的决定，会话与项目范围的长期允许留在电脑上设置。
  if (device) return [deny, option('once', '仅允许这一次')];

  return [
    deny,
    option('once', '仅这一次'),
    ...(remember ? [option('session', '本会话内允许')] : []),
    ...(remember?.projectId ? [option('project', '本项目内始终允许')] : []),
  ];
}

/**
 * 就地授权卡：Agent 要访问会话工作目录之外的路径时，出现在该轮运行轨迹之后。
 *
 * 写明具体操作（动作 + 解析后的目标路径）、工作目录的类型与路径，以及选择记住时的具体范围
 * （服务端随请求给出的放行目录，含子目录；读取与修改分开）。待授权时提供“拒绝 / 仅这一次 /
 * 本会话内允许 / 本项目内始终允许”，离开待授权后只显示结果，不再可操作。卡片状态全部来自服务端的请求记录。
 */
export function AuthorizationCard(props: AuthorizationCardProps) {
  const remote = useRemoteConversation();
  if (remote && mobileStorage()) return <MobileAuthorizationCard {...props} />;
  return remote ? <AuthorizationContent {...props} /> : <LocalAuthorizationCard {...props} />;
}

function MobileAuthorizationCard(props: AuthorizationCardProps) {
  const shared = useTaskRequests();
  const id = `authorization:${props.request.requestId}`;
  const item = shared.items.find(value => value.id === id);
  const writable = useMobileWritable();
  const { store } = shared;
  const [readFailed, setReadFailed] = useState(false);
  const missing = !item && props.request.status === 'pending';

  async function check() {
    try {
      await store?.readDetail(id);
      setReadFailed(false);
    } catch { setReadFailed(true); }
  }

  // 对话事件可能早于 Inbox 轮询到达，先按编号读取事项，拿到版本后才能决定。
  useEffect(() => {
    if (missing && writable) void check();
  }, [id, missing, writable, store]);

  return <AuthorizationContent {...props} request={item?.authorization ?? props.request} device
    unavailable={!item || shared.pending.has(id)}
    onCheck={shared.uncertainDecisions.has(id) || missing && readFailed ? () => void check() : undefined}
    decision={{ submitting: null, error: shared.errors[id] ?? '' }}
    onDecide={value => { if (item) void shared.store?.decideItem(item, value, true); }} />;
}

function LocalAuthorizationCard({ request: original, decision: originalDecision, onDecide: originalDecide }: AuthorizationCardProps) {
  const shared = useTaskRequests();
  const id = `authorization:${original.requestId}`;
  const item = shared.items.find((value) => value.id === id);
  const request = item?.authorization ?? original;
  const decision = item ? { submitting: shared.pending.has(id) ? 'once' as const : null, error: shared.errors[id] ?? '' } : originalDecision;
  const onDecide = (value: ToolAuthorizationDecision) => {
    if (item && shared.store) void shared.store.decideItem(item, value);
    else originalDecide(value);
  };
  const { workspaces } = useWorkspaces();
  const projectName = request.remember?.projectId
    ? workspaces?.find(workspace => workspace.project?.projectId === request.remember?.projectId)?.project?.name
    : undefined;
  return <AuthorizationContent request={request} decision={decision} onDecide={onDecide} projectName={projectName} />;
}

function AuthorizationContent({ request, decision, onDecide, projectName, unavailable, device, onCheck }: AuthorizationCardProps & {
  projectName?: string | undefined;
  unavailable?: boolean;
  device?: boolean;
  /** 决定结果未知或事项未读到时只允许核对，不再提交。 */
  onCheck?: (() => void) | undefined;
}) {
  const writable = useMobileWritable();
  const remote = useRemoteConversation();
  const action = AUTHORIZATION_TOOL_ACTIONS[request.toolName];
  const directory = WORKING_DIRECTORY_KINDS[request.workingDirectory.kind];
  const pending = request.status === 'pending';
  const submitting = decision?.submitting ?? null;
  const deadline = pending ? authorizationDeadline(request) : null;
  const outcome = request.status === 'pending' ? null
    : request.status === 'approved' ? approvedDetail(request) : AUTHORIZATION_OUTCOMES[request.status].detail;
  const OutcomeIcon = pending ? null : OUTCOME_ICONS[request.status as keyof typeof OUTCOME_ICONS];
  const remember = request.remember;
  const bash = request.bash;
  const [reviewOpen, setReviewOpen] = useState(false);
  const showReviewToggle = hasReviewOpinion(request.review);
  const operationSummary = bash
    ? bash.command.split('\n')[0]?.trim() || request.targetPath
    : `${action} ${request.targetPath}`;

  if (!pending) {
    const hasExtraNotes = request.status === 'expired' || request.status === 'invalidated' || Boolean(decision?.error);
    return (
      <section
        className={`authorization-card resolved ${request.status}`}
        role="region"
        aria-label={bash ? `工具授权：在 ${request.targetPath} 执行命令` : `工具授权：${action} ${request.targetPath}`}
        data-request-id={request.requestId}
        data-tool-call-id={request.toolCallId}
      >
        <div className="authorization-resolved">
          {OutcomeIcon && <OutcomeIcon className="authorization-outcome-icon" aria-hidden="true" />}
          <span className="authorization-outcome-text">{outcome}</span>
          <span className="authorization-resolved-sep" aria-hidden="true">·</span>
          <span className="authorization-resolved-target" title={bash ? bash.command : request.targetPath}>
            {operationSummary}
          </span>
          {showReviewToggle && (
            <button
              type="button"
              className={`authorization-review-toggle${reviewOpen ? ' open' : ''}`}
              aria-expanded={reviewOpen}
              onClick={() => setReviewOpen((value) => !value)}
            >
              <ScanEye aria-hidden="true" />
              <span>审核意见</span>
              <ChevronRight className="authorization-review-chevron" aria-hidden="true" />
            </button>
          )}
        </div>
        {reviewOpen && showReviewToggle && <ReviewOpinion review={request.review} variant="inline" />}
        {hasExtraNotes && (
          <div className="authorization-resolved-extra">
            {(request.status === 'expired' || request.status === 'invalidated') && (
              <p className="authorization-remember">原调用未执行。请返回来源会话核对当前上下文，再明确要求重新发起；旧请求不能再次批准。</p>
            )}
            {decision?.error && (
              <p className="authorization-error" role="alert">
                <CircleAlert aria-hidden="true" />
                <span>{decision.error}</span>
              </p>
            )}
          </div>
        )}
      </section>
    );
  }

  return (
    <section
      className={`authorization-card ${request.status}`}
      role="region"
      aria-label={bash ? `工具授权：在 ${request.targetPath} 执行命令` : `工具授权：${action} ${request.targetPath}`}
      data-request-id={request.requestId}
      data-tool-call-id={request.toolCallId}
    >
      <div className="authorization-card-head">
        <Shield className="authorization-head-icon" aria-hidden="true" />
        <strong>{bash ? '允许执行涉及范围外目录的命令？' : `允许${action}工作目录外的文件？`}</strong>
        <span className="request-type">{bash ? 'Shell 命令' : '工具授权'}</span>
        {(deadline || !remote) && (
          <div className="authorization-card-head-meta">
            {deadline && <span>{deadline}</span>}
            {!remote && <ObjectLink target={{ kind: 'inbox', id: `authorization:${request.requestId}` }}>在 Inbox 中查看原请求</ObjectLink>}
          </div>
        )}
      </div>

      <div className="authorization-card-body">
        {bash ? (
          <pre className="authorization-command"><code>{bash.command}</code></pre>
        ) : (
          <div
            className="authorization-command authorization-operation"
            title={request.requestedPath === request.targetPath ? undefined : `Agent 给出的路径：${request.requestedPath}`}
          >
            <span className="authorization-action-verb">{action}</span>{' '}
            <code>{request.targetPath}</code>
          </div>
        )}

        <dl className="authorization-facts">
          {bash && (
            <>
              <dt>启动目录</dt>
              <dd className="authorization-operation"><code>{request.targetPath}</code></dd>
              {bash.targets.length > 0 && (
                <>
                  <dt>范围外路径</dt>
                  <dd className="authorization-operation">
                    {bash.targets.map((target, index) => <span key={target}>{index > 0 && '、'}<code>{target}</code></span>)}
                  </dd>
                </>
              )}
            </>
          )}
          <dt>工作目录</dt>
          <dd className="dir-rule">
            本会话的工作目录是{directory.label} <code>{request.workingDirectory.path}</code>：
            {directory.rule}{bash
              ? '这条命令的启动目录或声明路径超出会话目录与当前项目目录，需要你确认。命令不在沙箱中运行，请核对全文。'
              : `这次${action}的路径在目录之外，需要你确认。`}
          </dd>
          <dt>授权范围</dt>
          <dd className="authorization-remember">
            {bash ? (
              '批准只对这一条命令的这一次执行有效，不会记住，也不授予后续文件或命令访问。'
            ) : device ? (
              '只对这一次有效。需要长期允许时，请在电脑上设置。'
            ) : remember ? (
              <>
                选择记住时，之后{rememberedScopeText(request.toolName, remember.directory)}（含子目录）不再确认：
                “本会话内允许”只作用于这个会话
                {remember.projectId && <>，“本项目内始终允许”作用于项目{projectName ? `「${projectName}」` : ''}中的全部会话</>}
                。
                {remember.projectId
                  ? `本会话内的可在${GRANT_REVOKE_PLACES.session}中撤销，本项目内的在${GRANT_REVOKE_PLACES.project}中撤销。`
                  : `可在${GRANT_REVOKE_PLACES.session}中撤销。`}
              </>
            ) : (
              request.sessionId === GLOBAL_ASSISTANT_SESSION_ID
                ? 'Multivac 的对话不记住授权决定，只能单次批准。'
                : '目标所在的目录范围过大（或涉及 Multivac 自身的目录），不能记住，只能单次批准。'
            )}
          </dd>
        </dl>

        <ReviewOpinion review={request.review} />
        {decision?.error && (
          <p className="authorization-error" role="alert">
            <CircleAlert aria-hidden="true" />
            <span>{decision.error}</span>
          </p>
        )}
      </div>

      <div className="authorization-actions">
        {onCheck ? (
          <button type="button" className="secondary-button" disabled={!writable || unavailable && submitting !== null} onClick={onCheck}>核对结果</button>
        ) : decisionOptions(request, device).map((option) => (
          <button
            key={option.decision}
            type="button"
            className={option.className}
            disabled={!writable || unavailable || submitting !== null}
            onClick={() => onDecide(option.decision)}
          >
            {submitting === option.decision && <LoaderCircle className="spin" aria-hidden="true" />}
            {option.label}
          </button>
        ))}
      </div>
    </section>
  );
}
