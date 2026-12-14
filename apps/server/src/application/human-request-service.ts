import { satisfiesTaskDependency } from '@multivac/contracts';
import { createHash, randomUUID } from 'node:crypto';
import { checkSchema as Check } from '../modules/validation.js';
import { ClarificationScopeSchema, type ClarificationScope, CompleteTaskSchema, type CompleteTask, DecideHumanRequestSchema, HumanRequestQuerySchema, UNKNOWN_CHANGE_ORIGIN, type DecideHumanRequest, type HumanRequest, type HumanRequestQuery, type HumanRequestList, type Task, type TaskReviewItem, type WorkbenchChangeOrigin } from '@multivac/contracts';
import type { HumanRequestRepository } from '../modules/tasks/human-request.js';
import { humanResumeBoundary } from '../modules/tasks/human-resume.js';
import type { TaskRunRepository } from '../modules/tasks/task.js';
import { TaskService, fingerprint, type TaskChange } from './task-service.js';
import { applyTaskReviewItems, collectTaskReviewItems, inheritsTaskReview } from './task-review-group.js';
import { TaskServiceError } from '../modules/tasks/task-error.js';
import type { TaskExecutionService } from './task-execution-service.js';
import type { WorkbenchEvents } from './workbench-events.js';
import type { AssistantEventStream } from './assistant-event-stream.js';
import { humanAuthorization, type ToolAuthorizationService } from './tool-authorization-service.js';

export interface HumanRequestOptions {
  tasks: TaskService; runs: TaskRunRepository; requests: HumanRequestRepository;
  execution: TaskExecutionService; events: WorkbenchEvents; assistantEvents: AssistantEventStream;
  authorization: Pick<ToolAuthorizationService, 'list' | 'decide'>;
  /**
   * 成果审核：核对请求绑定的成果版本后返回本次决定的任务转换。
   * 由成果服务提供；二者互相协作，装配时以延迟调用连接，不在任一构造器内互相回写。
   */
  reviewArtifact: (request: HumanRequest, input: DecideHumanRequest) => Promise<TaskChange>;
}

/** 用户可从界面或全局对话回应任务请求；对话端口不能处理权限授权。 */
export class HumanRequestService {
  private readonly unsubscribe: () => void;
  private disposed = false;
  constructor(private readonly options: HumanRequestOptions) {
    this.unsubscribe = options.assistantEvents.subscribe((event) => {
      if (event.type !== 'assistant.authorization.requested' && event.type !== 'assistant.authorization.resolved') return;
      const source = event.data.request;
      if (!humanAuthorization(source) || source.review?.state === 'interrupted') return;
      const run = options.runs.bySession(source.sessionId);
      if (!run || source.commandId !== run.commandId) return;
      const requestId = `authorization:${source.requestId}`;
      const existing = options.requests.get(requestId);
      const request: HumanRequest = {
        requestId, taskId: run.taskId, runId: run.runId, sessionId: run.sessionId, kind: 'authorization',
        revision: (existing?.revision ?? 0) + 1, status: source.status === 'pending' ? 'pending' : ['approved', 'denied'].includes(source.status) ? 'answered' : 'invalidated',
        question: `是否允许 ${source.toolName} 访问 ${source.targetPath}？`, artifactVersionId: null, authorizationRequestId: source.requestId,
        decision: source.status === 'denied' ? 'deny' : source.status === 'approved' ? source.approval?.scope ?? 'once' : null,
        answer: '', reason: source.status, createdAt: source.createdAt, updatedAt: source.decidedAt ?? source.createdAt,
      };
      options.tasks.transition(run.taskId, { commandId: `authorization-event:${randomUUID()}`, key: requestId, kind: 'authorization', summary: source.status === 'pending' ? '执行正在等待工具授权。' : '工具授权已有处理结果。' }, (task, facts) => {
        facts.requests.save(request);
        // 授权结果仍须落账，但迟到事件不能复活已结束或正在停止的执行。
        if (task.status === 'cancelled' || run.stopIntent || run.stopConfirmed || run.executionEndedAt || run.status === 'recovery') return task;
        if (source.status !== 'pending' && facts.requests.list(task.taskId).some(item => item.status === 'pending')) return task;
        return { ...task, status: source.status === 'pending' ? 'waiting' : task.pauseSource === 'user' ? 'paused' : 'running', reason: source.status === 'pending' ? request.question : '工具授权结果已交回原执行上下文。' };
      });
      options.events.publish({ type: 'request.changed', origin: UNKNOWN_CHANGE_ORIGIN, request });
    });
  }

  /** 任务事实提交后：取消使待处理请求失效，进入恢复核对时补齐恢复请求。 */
  afterTaskCommit(task: Task): void {
    if (this.disposed) return;
    const run = task.currentRunId ? this.options.runs.get(task.currentRunId) : null;
    if (task.status === 'cancelled' || run?.stopIntent === 'cancel') this.invalidate(task.taskId);
    if (task.status === 'recovery') this.ensureRecoveryRequest(task);
  }

  /** 启动时按任务状态补齐恢复请求：调度器可能已确认旧运行停止，不能只扫描活跃租约。 */
  recover(): void {
    let offset: number | null = 0;
    do {
      const page = this.options.tasks.list({ status: 'recovery', sort: 'created', limit: 100, offset });
      for (const task of page.tasks) this.ensureRecoveryRequest(task);
      offset = page.nextOffset;
    } while (offset !== null);
  }
  private ensureRecoveryRequest(task: Task): void {
    const run = task.currentRunId ? this.options.runs.get(task.currentRunId) : null;
    if (run?.stopIntent === 'cancel') return;
    const requests = this.options.requests.list(task.taskId);
    if (requests.some(request => request.kind === 'recovery' && request.status === 'pending')) return;
    // 用户已选择保持停止时保留原决定；停止证明补齐后仍由用户显式继续。
    if (requests.some(request => request.kind === 'recovery' && request.runId === task.currentRunId && request.status === 'answered' && request.decision === 'stop')) return;
    this.create(task.taskId, 'recovery', '如何处理上次未确认的执行？请先核对停止与副作用结果。', `recovery:${task.currentRunId ?? task.taskId}:${task.revision}`);
  }
  private enrich(request: HumanRequest): HumanRequest {
    const run = request.runId ? this.options.runs.get(request.runId) : null;
    const pendingTools = (run?.pendingToolIds.length ?? 0) + (run?.nativePendingIds?.length ?? 0);
    return {
      ...request,
      stopConfirmed: request.runId ? run?.stopConfirmed ?? false : true,
      ...(request.kind === 'recovery' ? {
        recovery: {
          canResume: Boolean(run?.stopConfirmed && pendingTools === 0 && !this.options.tasks.pendingExternalOperation(request.taskId)),
          reason: run?.reason ?? '没有可核对的原执行记录。',
          checkpoint: run?.runtimeEntryId ?? null,
          pendingTools,
          directory: run?.directory?.path ?? null,
        },
      } : {}),
    };
  }
  list(taskId?: string): HumanRequest[] { return this.options.requests.list(taskId).map((request) => this.enrich(request)); }
  listPending(): HumanRequest[] {
    const rows = this.options.requests.listPending ? this.options.requests.listPending() : this.options.requests.list().filter(r => r.status === 'pending');
    return rows.map((request) => this.enrich(request));
  }
  findByAuthorizationId(authorizationRequestId: string): HumanRequest | null {
    const row = this.options.requests.findByAuthorizationId
      ? this.options.requests.findByAuthorizationId(authorizationRequestId)
      : this.options.requests.list().find(r => r.authorizationRequestId === authorizationRequestId) ?? null;
    return row ? this.enrich(row) : null;
  }
  find(id: string): HumanRequest | null {
    const request = this.options.requests.get(id);
    return request ? this.enrich(request) : null;
  }
  page(query: HumanRequestQuery = {}): HumanRequestList {
    if (!Check(HumanRequestQuerySchema, query)) throw new TaskServiceError('INVALID_REQUEST', '人工请求查询条件无效。');
    if (query.taskId) this.options.tasks.get(query.taskId);
    const page = this.options.requests.page(query);
    return { ...page, requests: page.requests.map((request) => this.enrich(request)) };
  }
  get(id: string): HumanRequest {
    const request = this.options.requests.get(id);
    if (!request) throw new TaskServiceError('NOT_FOUND', '人工请求不存在。');
    return this.enrich(request);
  }
  pending(taskId: string, except?: string): boolean { return this.options.tasks.pendingRequest(taskId, except); }

  /** 工作会话报告手动完成，不伪造后台 Run；需要验收时保存绑定本次报告的原请求。 */
  completeSession(taskId: string, input: CompleteTask, sessionId: string, origin: WorkbenchChangeOrigin = UNKNOWN_CHANGE_ORIGIN) {
    if (!Check(CompleteTaskSchema, input) || !input.summary.trim()) throw new TaskServiceError('INVALID_REQUEST', '请提供具体完成结果与核对说明。');
    const reportId = createHash('sha256').update(`${sessionId}:${input.commandId}`).digest('hex');
    const receipt = this.options.tasks.transition(taskId, {
      commandId: input.commandId, revision: input.revision,
      key: fingerprint({ kind: 'session-completion', taskId, sessionId, ...input }),
      kind: 'completion-report', summary: `工作会话提交完成说明：${input.summary.trim()}`,
    }, (task, facts, related) => {
      if (!['idle', 'paused', 'failed'].includes(task.status)) throw new TaskServiceError('INVALID_REQUEST', '任务当前不能提交手动完成说明，请查询最新状态。');
      if (task.humanOnly) throw new TaskServiceError('INVALID_REQUEST', '“我来处理”的任务须由用户确认完成，Agent 不能自行提交完成说明。');
      this.checkSessionCompletion(task);
      const at = new Date().toISOString();
      const completionReport = { reportId, sessionId, summary: input.summary.trim(), createdAt: at };
      const inherited = inheritsTaskReview(this.options.tasks, facts, task);
      const reviewItems = collectTaskReviewItems(this.options.tasks, facts, task);
      const needsReview = task.acceptance || reviewItems.some(item => item.requiresJudgment);
      if (!needsReview) {
        applyTaskReviewItems(this.options.tasks, facts, reviewItems, { id: reportId, rootTaskId: taskId, accept: true, feedback: '', automatic: true }, related);
      }
      if (needsReview && !inherited) {
        facts.requests.save({
          requestId: reportId, taskId, runId: null, sessionId, kind: 'review', revision: 1, status: 'pending',
          question: `工作会话已提交「${task.title}」的完成说明，请按任务验收要求核对。${!task.acceptance && needsReview ? '随顶层验收的子任务需要人工判断。' : ''}\n${completionReport.summary}`,
          ...(reviewItems.length ? { reviewItems } : {}),
          artifactVersionId: null, completionReportId: reportId, authorizationRequestId: null,
          decision: null, answer: '', reason: '', createdAt: at, updatedAt: at,
        });
      }
      return { ...task, completionReport, status: needsReview ? 'review' : 'done',
        completedAt: needsReview ? null : at,
        reason: inherited ? '完成说明已交付，等待随顶层任务验收。' : needsReview ? '工作会话已报告完成，等待用户验收。' : '工作会话已报告完成（无需人工验收）。',
        nextStep: inherited ? '在顶层任务查看整体验收。' : needsReview ? '核对完成说明并验收，或提出修改意见。' : '查看完成说明与来源会话。' };
    }, origin);
    const request = this.options.requests.get(reportId);
    if (request) this.options.events.publish({ type: 'request.changed', origin, request });
    return receipt;
  }

  private checkSessionCompletion(task: Task, reviewing?: string): void {
    if (task.currentRunId || this.options.runs.list(task.taskId).length) throw new TaskServiceError('INVALID_REQUEST', '此任务已有后台运行，请通过原运行提交成果并完成核对或验收。');
    if (this.pending(task.taskId, reviewing)) throw new TaskServiceError('INVALID_REQUEST', '仍有待处理请求，不能标记完成。');
    if (task.dependencyIds.some((id) => !satisfiesTaskDependency(this.options.tasks.get(id).status))) throw new TaskServiceError('INVALID_REQUEST', '前置任务尚未进入审核中或已完成，不能标记完成。');
  }

  private reviewSessionCompletion(request: HumanRequest, input: DecideHumanRequest): TaskChange {
    if (!['accept', 'changes'].includes(input.decision) || (input.decision === 'changes' && !input.answer?.trim())) throw new TaskServiceError('INVALID_REQUEST', '请选择接受，或提供具体修改意见。');
    return (task, facts, related) => {
      if (!request.completionReportId || task.completionReport?.reportId !== request.completionReportId || !['review', 'paused'].includes(task.status)) throw new TaskServiceError('TASK_CONFLICT', '完成说明或任务状态已变化，请重新读取。');
      this.checkSessionCompletion(task, request.requestId);
      applyTaskReviewItems(this.options.tasks, facts, request.reviewItems ?? [], {
        id: request.requestId, rootTaskId: task.taskId, accept: input.decision === 'accept', feedback: input.answer?.trim() ?? '',
      }, related);
      return input.decision === 'accept'
        ? { ...task, status: 'done', completedAt: new Date().toISOString(), reason: '工作会话提交的完成说明已由用户验收。', nextStep: '查看完成说明与来源会话。' }
        : { ...task, status: 'paused', pauseSource: 'user', feedback: input.answer!.trim(), reason: '完成说明需要修改，已保留用户意见。', nextStep: '由工作会话按修改意见继续，完成后重新提交。' };
    };
  }

  create(taskId: string, kind: HumanRequest['kind'], question: string, commandId: string, artifactVersionId: string | null = null, origin: WorkbenchChangeOrigin = UNKNOWN_CHANGE_ORIGIN, clarificationScope?: ClarificationScope, reviewItems?: TaskReviewItem[]): HumanRequest {
    if (clarificationScope && (kind !== 'clarification' || !Check(ClarificationScopeSchema, clarificationScope))) throw new TaskServiceError('INVALID_REQUEST', '范围澄清参数无效。');
    question = question.trim();
    const requestId = createHash('sha256').update(`${taskId}:${commandId}`).digest('hex');
    const existing = this.options.requests.get(requestId);
    if (existing) {
      if (existing.question !== question || existing.kind !== kind || existing.artifactVersionId !== artifactVersionId || JSON.stringify(existing.clarificationScope) !== JSON.stringify(clarificationScope) || reviewItems && fingerprint(existing.reviewItems) !== fingerprint(reviewItems)) throw new TaskServiceError('COMMAND_ID_CONFLICT', '同一请求命令不能用于不同内容。');
      return existing;
    }
    if (!question.trim() || question.length > 4000) throw new TaskServiceError('INVALID_REQUEST', '请求问题为空或超过限制。');
    let created: HumanRequest | undefined;
    this.options.tasks.transition(taskId, { commandId, key: fingerprint({ kind, question, artifactVersionId, clarificationScope, ...(reviewItems ? { reviewItems } : {}) }), kind: 'request', summary: question }, (task, facts) => {
      if (['done', 'cancelled'].includes(task.status)) throw new TaskServiceError('INVALID_REQUEST', '终态任务不能创建推进请求。');
      const run = task.currentRunId ? facts.runs.get(task.currentRunId) : null;
      if (run?.stopIntent === 'cancel') throw new TaskServiceError('INVALID_REQUEST', '任务正在取消。');
      const pending = facts.requests.list(taskId).find((request) => request.status === 'pending' && request.kind === kind && request.artifactVersionId === artifactVersionId);
      if (pending) { created = pending; return task; }
      const at = new Date().toISOString();
      created = { ...(clarificationScope ? { clarificationScope } : {}), ...(reviewItems ? { reviewItems } : {}), requestId, taskId, runId: run?.runId ?? null, sessionId: task.sessionId, kind, revision: 1, status: 'pending', question: question.trim(), artifactVersionId, authorizationRequestId: null, decision: null, answer: '', reason: '', createdAt: at, updatedAt: at };
      facts.requests.save(created);
      let status: Task['status'] = kind === 'review' ? 'review' : kind === 'recovery' ? 'recovery' : task.pauseSource === 'user' ? 'paused' : 'waiting';
      if (kind === 'review' && task.status === 'paused' && task.pauseSource === 'user') status = 'paused';
      return { ...task, status, pauseSource: task.pauseSource === 'user' ? 'user' : 'human', reason: question, nextStep: '等待用户处理原请求。' };
    }, origin);
    const request = created ?? this.get(requestId);
    this.options.events.publish({ type: 'request.changed', origin, request });
    if (kind === 'clarification') queueMicrotask(() => { void this.options.execution.stopForHuman(taskId, request.runId ?? undefined).catch(() => undefined); });
    return request;
  }
  askSession(sessionId: string, commandId: string, question: string, scope?: ClarificationScope): HumanRequest {
    const run = this.options.runs.bySession(sessionId);
    if (!run || run.stopConfirmed || run.stopIntent) throw new TaskServiceError('INVALID_REQUEST', '当前没有可提问的任务执行。');
    return this.create(run.taskId, 'clarification', question, commandId, null, UNKNOWN_CHANGE_ORIGIN, scope);
  }

  /** 全局对话转交用户明确给出的决定，授权请求始终留在界面通道。 */
  async respond(id: string, input: DecideHumanRequest, origin: WorkbenchChangeOrigin = UNKNOWN_CHANGE_ORIGIN): Promise<HumanRequest> {
    if (this.get(id).kind === 'authorization' || ['once', 'session', 'project'].includes(input.decision)) {
      throw new TaskServiceError('INVALID_REQUEST', '权限授权只能由用户在界面中处理。');
    }
    return this.decide(id, input, origin);
  }

  async decide(id: string, input: DecideHumanRequest, origin: WorkbenchChangeOrigin = UNKNOWN_CHANGE_ORIGIN): Promise<HumanRequest> {
    if (!Check(DecideHumanRequestSchema, input)) throw new TaskServiceError('INVALID_REQUEST', '人工决定参数无效。');
    this.options.tasks.checkCommand(input.commandId, fingerprint({ id, ...input }));
    const request = this.get(id);
    if (request.status === 'answered') {
      if (request.decision === input.decision && (input.decision === 'use_scope' || request.answer === (input.answer?.trim() ?? ''))) return request;
      throw new TaskServiceError('TASK_CONFLICT', '请求已有不同决定。');
    }
    if (request.status !== 'pending' || request.revision !== input.revision) throw new TaskServiceError('TASK_CONFLICT', '请求已变化或失效。');
    const task = this.options.tasks.get(request.taskId);
    const run = request.runId ? this.options.runs.get(request.runId) : null;
    if (request.runId && request.runId !== task.currentRunId) throw new TaskServiceError('TASK_CONFLICT', '请求所属运行已变化。');
    if (task.status === 'cancelled' || run?.stopIntent === 'cancel') throw new TaskServiceError('INVALID_REQUEST', '取消中的任务不能通过迟到决定恢复。');
    if (request.kind === 'authorization') {
      if (!['once', 'session', 'project', 'deny'].includes(input.decision) || !request.sessionId || !request.authorizationRequestId) throw new TaskServiceError('INVALID_REQUEST', '授权决定无效。');
      this.options.authorization.decide(request.sessionId, request.authorizationRequestId, input.decision as 'once' | 'session' | 'project' | 'deny', origin);
      return this.get(id);
    }
    if (request.kind === 'clarification' && !['answer', 'use_scope', 'deny', 'stop'].includes(input.decision)) throw new TaskServiceError('INVALID_REQUEST', '澄清决定无效。');
    if (input.decision === 'use_scope' && (request.kind !== 'clarification' || !request.clarificationScope)) throw new TaskServiceError('INVALID_REQUEST', '请求没有可采用的结构化范围。');
    if (request.kind === 'clarification' && input.decision === 'answer' && !input.answer?.trim()) throw new TaskServiceError('INVALID_REQUEST', '请填写回应。');
    if (request.kind === 'recovery' && !['continue', 'restart', 'stop'].includes(input.decision)) throw new TaskServiceError('INVALID_REQUEST', '恢复决定无效。');
    if (request.kind === 'recovery' && ['continue', 'restart'].includes(input.decision) && !request.recovery?.canResume) throw new TaskServiceError('INVALID_REQUEST', '旧执行停止尚不能确认，用户决定不能绕过此门禁。');
    if (request.kind === 'recovery' && input.decision === 'stop' && run && !run.stopConfirmed) {
      // 先对真实执行发出停止意图；不能以保存用户决定替代停止证明。
      await this.options.execution.control(task.taskId, { commandId: `recovery-stop:${createHash('sha256').update(input.commandId).digest('hex')}`, revision: task.revision, action: 'pause' }, origin);
    }
    const review = request.kind === 'review' ? request.completionReportId
      ? this.reviewSessionCompletion(request, input) : await this.options.reviewArtifact(request, input) : undefined;
    this.options.tasks.transition(task.taskId, { commandId: input.commandId, key: fingerprint({ id, ...input }), kind: 'decision', summary: '用户已回应人工请求。' }, (current, facts, related) => {
      const fresh = this.get(id);
      if (fresh.runId && fresh.runId !== current.currentRunId) throw new TaskServiceError('TASK_CONFLICT', '请求所属运行已变化。');
      if (fresh.status !== 'pending' || fresh.revision !== input.revision) throw new TaskServiceError('TASK_CONFLICT', '请求已变化。');
      if (request.kind === 'recovery' && ['continue', 'restart'].includes(input.decision) && !fresh.recovery?.canResume) throw new TaskServiceError('TASK_CONFLICT', '停止或副作用核对事实已变化。');
      if (input.decision === 'restart' && run) facts.runs.save({ ...facts.runs.get(run.runId)!, redoRequested: true });
      const answer = input.decision === 'use_scope' ? `仅本次采用：${request.clarificationScope!.scope}。用途：${request.clarificationScope!.purpose}。不扩大文件访问权限。` : input.answer?.trim() ?? '';
      facts.requests.save({ ...fresh, status: 'answered', revision: fresh.revision + 1, decision: input.decision, answer, updatedAt: new Date().toISOString() });
      let next: Task;
      if (review) next = review(current, facts, related);
      else if (request.kind === 'recovery' && request.runId && !facts.runs.get(request.runId)?.stopConfirmed) {
        next = { ...current, status: 'recovery', pauseSource: 'user', reason: '保持停止请求已保存，旧执行停止尚未确认。', nextStep: '核对旧执行停止与副作用，不能启动新执行。' };
      } else {
        const stay = current.pauseSource === 'user' || input.decision === 'stop';
        next = { ...current, status: 'paused', pauseSource: stay ? 'user' : 'human', feedback: `${request.question}\n用户决定：${input.decision}\n${answer}${input.decision === 'restart' ? '\n从新会话核对已有文件变更，保留原目录，不重放旧工具或外部操作。' : ''}`, reason: stay ? '回应已保存，用户暂停保持。' : '用户回应已保存，准备按原边界继续。', nextStep: stay ? '由用户继续执行。' : '核对执行条件后继续。' };
      }
      // 决定和继续意图一起提交；其他请求尚未完成时保留意图，由后台重新核对。
      return { ...next, humanResumeIntent: next.status === 'paused' && next.pauseSource === 'human'
        ? { commandId: `decision-resume:${createHash('sha256').update(input.commandId).digest('hex')}`, requestId: id, runId: next.currentRunId, boundary: humanResumeBoundary(next) }
        : null };
    }, origin);
    const decided = this.get(id);
    this.options.events.publish({ type: 'request.changed', origin, request: decided });
    void this.options.execution.resumeAfterHuman(task.taskId);
    return decided;
  }
  supersedeReviews(taskId: string, versionId: string): void {
    const superseded = this.list(taskId).filter((request) => request.status === 'pending' && request.kind === 'review' && request.artifactVersionId !== versionId);
    if (!superseded.length) return;
    this.options.tasks.facts((facts) => {
      for (const request of superseded) facts.requests.save({ ...request, status: 'invalidated', revision: request.revision + 1, reason: '新成果版本已替换旧候选。', updatedAt: new Date().toISOString() });
    });
    for (const request of superseded) this.options.events.publish({ type: 'request.changed', origin: UNKNOWN_CHANGE_ORIGIN, request: this.get(request.requestId) });
  }
  invalidate(taskId: string, reason = '任务已取消。', kind?: HumanRequest['kind']): void {
    const pending = this.list(taskId).filter((request) => request.status === 'pending' && (!kind || request.kind === kind));
    if (!pending.length) return;
    this.options.tasks.facts((facts) => { for (const request of pending) facts.requests.save({ ...request, status: 'invalidated', revision: request.revision + 1, reason, updatedAt: new Date().toISOString() }); });
    for (const request of pending) this.options.events.publish({ type: 'request.changed', origin: UNKNOWN_CHANGE_ORIGIN, request: this.get(request.requestId) });
  }
  dispose(): void { this.disposed = true; this.unsubscribe(); }
}
