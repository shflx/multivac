import {
  toolAuthorizationAccess,
  type AssistantPublicEvent,
  type ToolAuthorizationAccess,
  type ToolAuthorizationApproval,
  type ToolAuthorizationRequest,
  type ToolAuthorizationReview,
  type ToolAuthorizationScope,
  type ToolAuthorizationStatus,
  type ToolAuthorizationToolName,
} from '@multivac/contracts';
import { AssistantApiError } from '../../data/assistant-api.js';

/**
 * 会话内的目录外访问授权请求。
 *
 * 状态以服务端请求记录为准：进入会话时经查询接口读取全部请求（含历史），之后由
 * assistant.authorization.requested / resolved 事件增量更新。请求只有“待授权”一个非终态，
 * 离开后不会再变化，所以合并时终态总是优先于待授权，查询结果与事件先后到达都不会回退。
 * 同为待授权时，已转人工（有审核意见或未经审核）优先于审核中，慢查询不会把已出现的卡片收回。
 */
export type ToolAuthorizationRecords = readonly ToolAuthorizationRequest[];

function byCreation(left: ToolAuthorizationRequest, right: ToolAuthorizationRequest): number {
  return left.createdAt.localeCompare(right.createdAt);
}

/** 写入一条请求快照；已记录终态的请求不会被较早的待授权快照覆盖。 */
export function upsertAuthorization(
  records: ToolAuthorizationRecords,
  request: ToolAuthorizationRequest,
): ToolAuthorizationRequest[] {
  const index = records.findIndex((record) => record.requestId === request.requestId);
  if (index < 0) return [...records, request].sort(byCreation);
  const current = records[index]!;
  if (current.status !== 'pending' && request.status === 'pending') return [...records];
  if (current.status === 'pending' && !underReview(current) && underReview(request)) return [...records];
  return records.map((record, position) => position === index ? request : record);
}

/** 合并查询接口返回的全部请求（与已有记录按同一规则合并，期间到达的事件不会丢失）。 */
export function mergeAuthorizations(
  records: ToolAuthorizationRecords,
  fetched: readonly ToolAuthorizationRequest[],
): ToolAuthorizationRequest[] {
  return fetched.reduce<ToolAuthorizationRequest[]>(
    (current, request) => upsertAuthorization(current, request),
    [...records],
  );
}

export function applyAuthorizationEvent(
  records: ToolAuthorizationRecords,
  event: AssistantPublicEvent,
): ToolAuthorizationRequest[] {
  if (event.type !== 'assistant.authorization.requested' && event.type !== 'assistant.authorization.resolved') {
    return [...records];
  }
  return upsertAuthorization(records, event.data.request);
}

/** 审核模型正在判断的请求：仍是持久的待授权，但尚未交给人工，不出卡片、不计入待处理。 */
export function underReview(request: Pick<ToolAuthorizationRequest, 'status' | 'review'>): boolean {
  return request.status === 'pending' && request.review?.state === 'reviewing';
}

/** 需要你处理的待授权请求：审核中的不算，转人工后才出现。 */
export function pendingAuthorizations(records: ToolAuthorizationRecords): ToolAuthorizationRequest[] {
  return records.filter((record) => record.status === 'pending' && !underReview(record));
}

/**
 * 是否有人工阶段（与服务端 Inbox 的判定一致）：按已记住的授权放行、审核模型批准与审核中的请求
 * 没有出现在你面前，不显示授权卡，只在运行轨迹的工具行与授权记录里注明依据；
 * 审核中被生命周期终结的请求只有确有用户决定时才保留卡片。
 */
export function humanVisibleAuthorization(request: Pick<ToolAuthorizationRequest, 'status' | 'approval' | 'review'>): boolean {
  if (request.review?.state === 'interrupted') return request.status === 'denied' || request.approval?.source === 'user';
  return !underReview(request) && request.approval?.source !== 'grant' && request.approval?.source !== 'reviewer';
}

/** 工具动作与工具行的写法一致：读取 / 修改 / 写入 / 执行。 */
export const AUTHORIZATION_TOOL_ACTIONS: Record<ToolAuthorizationToolName, string> = {
  read: '读取',
  edit: '修改',
  write: '写入',
  bash: '执行',
};

/** 记住的授权按工具类别区分：读取，或修改与写入。 */
export const AUTHORIZATION_ACCESS_ACTIONS: Record<ToolAuthorizationAccess, string> = {
  read: '读取',
  write: '修改或写入',
};

/** 批准范围的写法：卡片、工具行与最近的授权请求共用。 */
export const AUTHORIZATION_SCOPE_LABELS: Record<ToolAuthorizationScope, string> = {
  once: '仅这一次',
  session: '本会话内',
  project: '本项目内',
};

/** 放行目录的写法：以 `/` 结尾，表示其中的文件与子目录。 */
export function grantDirectoryLabel(directory: string): string {
  return directory.endsWith('/') ? directory : `${directory}/`;
}

/** 记住的授权放行的操作：“读取 /path/dir/ 中的文件”。 */
export function grantScopeText(access: ToolAuthorizationAccess, directory: string): string {
  return `${AUTHORIZATION_ACCESS_ACTIONS[access]} ${grantDirectoryLabel(directory)} 中的文件`;
}

/** 这次请求选择记住时的范围：类别取自工具。bash 请求不记住，服务端不会给出可记住的范围。 */
export function rememberedScopeText(toolName: ToolAuthorizationToolName, directory: string): string {
  return toolName === 'bash' ? grantDirectoryLabel(directory) : grantScopeText(toolAuthorizationAccess(toolName), directory);
}

/** 工具行上的批准依据：区分用户在卡上批准的范围、按已记住的授权放行与审核模型的单次批准。 */
export function approvalLabel(approval: ToolAuthorizationApproval): string {
  if (approval.source === 'reviewer') return REVIEWER_APPROVAL_LABEL;
  const scope = AUTHORIZATION_SCOPE_LABELS[approval.scope];
  return approval.source === 'grant' ? `按已记住的授权放行（${scope}）` : `已批准（${scope}）`;
}

/** 审核模型批准的最终来源：只放行这一次，不记住。 */
export const REVIEWER_APPROVAL_LABEL = '审核模型批准 · 仅本次';

/** 审核结论的写法：授权记录、工具行与审核意见块共用。 */
export const REVIEW_STATE_LABELS: Record<ToolAuthorizationReview['state'], string> = {
  reviewing: '审核中',
  allowed: '自动批准',
  asked: '转交人工',
  error: '审核异常，转交人工',
  interrupted: '审核未完成',
};

/** 审核耗时：不足 1 秒写毫秒，其余保留一位小数的秒；无法测量时为空。 */
export function reviewElapsedText(elapsedMs: number | null): string {
  if (elapsedMs === null) return '';
  return elapsedMs < 1000 ? `${elapsedMs} 毫秒` : `${(elapsedMs / 1000).toFixed(1)} 秒`;
}

/** 审核模型的写法：解析成功时为“提供方 / 模型”，否则只有配置 ID（不伪造实际模型）。 */
export function reviewModelText(review: ToolAuthorizationReview): string {
  if (review.state === 'reviewing') return review.profileId;
  return 'provider' in review.model ? `${review.model.provider} / ${review.model.modelId}` : review.model.profileId;
}

/** 审核模型简称：只展示模型名，省略供应商前缀。 */
export function reviewModelName(review: ToolAuthorizationReview): string {
  if (review.state === 'reviewing') return review.profileId;
  return 'modelId' in review.model ? review.model.modelId : review.model.profileId;
}

/** 一行审核摘要：“模型 · 结论 · 耗时 · 理由”，缺失的部分省略。 */
export function reviewSummary(review: ToolAuthorizationReview): string {
  const parts = [`审核模型 ${reviewModelText(review)}`, REVIEW_STATE_LABELS[review.state]];
  if (review.state !== 'reviewing') {
    const elapsed = reviewElapsedText(review.elapsedMs);
    if (elapsed) parts.push(`用时 ${elapsed}`);
    parts.push(review.reason);
  }
  return parts.join(' · ');
}

/**
 * 记住的授权在哪里查看和撤销：本会话内的在会话标题栏的工作目录与“设置 · 归档”的详情里，
 * 本项目内的在“设置 · 项目”详情的“权限”里。授权卡与结果说明共用这两句。
 */
export const GRANT_REVOKE_PLACES: Record<Exclude<ToolAuthorizationScope, 'once'>, string> = {
  session: '会话标题栏的“授权”或“设置 · 归档”的授权入口',
  project: '“设置 · 项目”的“权限”',
};

/** 已批准卡片的结果说明：写明批准范围；记住的决定说明之后哪些操作不再确认、在哪里撤销。 */
export function approvedDetail(request: ToolAuthorizationRequest): string {
  const approval = request.approval ?? { scope: 'once' as const, source: 'user' as const, grantId: null };
  if (approval.source === 'reviewer') return '审核模型已批准（仅这一次）：不记住，也不授予后续访问';
  if (approval.scope === 'once' || !request.remember) return '已批准（仅这一次）';
  const scope = rememberedScopeText(request.toolName, request.remember.directory);
  return approval.scope === 'session'
    ? `已批准（本会话内）：之后本会话${scope}不再确认，可在${GRANT_REVOKE_PLACES.session}中撤销`
    : `已批准（本项目内始终）：之后项目中的会话${scope}不再确认，可在${GRANT_REVOKE_PLACES.project}中撤销`;
}

/** 请求离开待授权后的结果文案：卡片与工具行共用，各终态口径一致。 */
export const AUTHORIZATION_OUTCOMES: Record<Exclude<ToolAuthorizationStatus, 'pending'>, {
  /** 工具行上的短标签。 */
  short: string;
  /** 卡片上的结果说明。 */
  detail: string;
}> = {
  approved: { short: '已批准', detail: '已批准（仅这一次）' },
  denied: { short: '已拒绝', detail: '已拒绝：没有执行，Multivac 已收到原因' },
  cancelled: { short: '已取消', detail: '已取消：本轮已停止，没有执行' },
  expired: { short: '已过期', detail: '已过期：等待超时，本轮已结束，没有执行' },
  invalidated: { short: '已失效', detail: '已失效：服务已重启，原来的等待无法恢复，没有执行' },
};

/** 待授权卡上的有效期：请求在这个时间之后过期。无法解析时不显示。 */
export function authorizationDeadline(request: ToolAuthorizationRequest): string | null {
  const expiresAt = new Date(request.expiresAt);
  if (Number.isNaN(expiresAt.getTime())) return null;
  const time = expiresAt.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
  return `${time} 前有效`;
}

/**
 * 提交决定失败时的说明。请求已被另一处决定（冲突）或已离开待授权时，沿用服务端的说明，
 * 调用方随即按服务端状态刷新卡片；其他失败保留按钮供重试。
 */
export function authorizationDecisionError(error: unknown): { message: string; refresh: boolean } {
  if (error instanceof AssistantApiError) {
    if (error.code === 'AUTHORIZATION_CONFLICT' || error.code === 'AUTHORIZATION_NOT_PENDING') {
      return { message: error.message, refresh: true };
    }
    if (error.code === 'NOT_FOUND') {
      return { message: '授权请求已不存在，卡片已按服务端状态更新。', refresh: true };
    }
    return { message: `决定没有提交：${error.message}`, refresh: false };
  }
  return { message: '决定没有提交：网络连接不可用，请重试。', refresh: false };
}
