import type { GitPublishService } from './git-publish-service.js';
import type { McpAuthorizationService } from './mcp-authorization-service.js';
import { Check } from 'typebox/value';
import { compareInboxItems, InboxQuerySchema, InboxDecisionSchema, UpdateInboxStateSchema, UNKNOWN_CHANGE_ORIGIN, type InboxDecision, type McpCallDecision, type InboxItem, type InboxQuery, type InboxList, type UpdateInboxState, type WorkbenchChangeOrigin } from '@multivac/contracts';
import type { InboxStateRepository } from '../modules/tasks/inbox-state.js';
import type { ReminderRepository } from '../modules/tasks/reminder.js';
import type { HumanRequestService } from './human-request-service.js';
import type { ToolAuthorizationService } from './tool-authorization-service.js';
import type { WorkbenchEvents } from './workbench-events.js';
import { fingerprint } from './task-service.js';
import { TaskServiceError } from '../modules/tasks/task-error.js';

/** 按来源身份只读解析展示名称；不能读取到对象时返回泛称，不改变请求事实。 */
export type InboxSourceDescriber = (source: { taskId: string | null; sessionId: string | null }) => string;

/** 统一投影原服务事实，授权镜像不生成第二个决定对象。 */
export class InboxService {
  constructor(private readonly humans: HumanRequestService, private readonly authorization: ToolAuthorizationService,
    private readonly states: InboxStateRepository, private readonly events: WorkbenchEvents, private readonly external?: GitPublishService, private readonly reminders?: ReminderRepository, private readonly mcp?: McpAuthorizationService,
    private readonly describeSource?: InboxSourceDescriber, private readonly scheduleInputs?: import('./schedule-input-service.js').ScheduleInputService) {}

  private all(withDisplay = true): InboxItem[] {
    const humans = this.humans.list();
    const items: InboxItem[] = humans.filter((request) => request.kind !== 'authorization').map((human) => ({
      id: human.requestId, kind: human.kind, revision: human.revision, status: human.status,
      title: human.question, createdAt: human.createdAt, updatedAt: human.updatedAt, blocksWork: human.status === 'pending',
      taskId: human.taskId, sessionId: human.sessionId, artifactVersionId: human.artifactVersionId,
      human, authorization: null, state: this.states.get(human.requestId),
    }));
    for (const authorization of this.authorization.all()) {
      // 记住的授权直接执行，没有用户待决定过程，不混进 Inbox。
      if (authorization.approval?.source === 'grant') continue;
      const human = humans.find((request) => request.authorizationRequestId === authorization.requestId) ?? null;
      const id = `authorization:${authorization.requestId}`;
      const status = authorization.status === 'pending' ? 'pending' : authorization.status === 'expired' ? 'expired'
        : ['approved', 'denied'].includes(authorization.status) ? 'answered' : 'invalidated';
      items.push({ id, kind: 'authorization', revision: status === 'pending' ? 1 : 2, status,
        title: authorization.bash
          ? `是否允许在 ${authorization.targetPath} 执行涉及范围外目录的命令？`
          : `是否允许 ${authorization.toolName} 访问 ${authorization.targetPath}？`,
        createdAt: authorization.createdAt, updatedAt: authorization.decidedAt ?? authorization.createdAt,
        blocksWork: status === 'pending', taskId: human?.taskId ?? null, sessionId: authorization.sessionId,
        artifactVersionId: null, human, authorization, state: this.states.get(id) });
    }
    for (const external of this.external?.list() ?? []) items.push({
      id: external.id, kind: 'external', revision: external.revision,
      status: external.status === 'pending' ? 'pending' : external.status === 'invalidated' ? 'invalidated' : ['unknown', 'executing'].includes(external.status) ? 'unknown' : 'answered',
      title: `发布到 ${external.ref}`, createdAt: external.createdAt, updatedAt: external.updatedAt, blocksWork: false,
      taskId: external.taskId, sessionId: external.sessionId, artifactVersionId: null, human: null, authorization: null, external, state: this.states.get(external.id),
    });
    for (const request of this.mcp?.all() ?? []) {
      const pending = request.status === 'pending' && !this.mcp!.isExpired(request);
      const status = request.revokedAt ? 'invalidated' : pending ? 'pending' : request.status === 'pending' || request.status === 'expired' ? 'expired'
        : request.status === 'allowed' || request.status === 'denied' ? 'answered' : 'invalidated';
      items.push({ id: `mcp:${request.requestId}`, kind: 'mcp', revision: request.revision, status,
        title: `允许「${request.operation.serviceName}」调用 ${request.operation.toolName}？`,
        createdAt: request.createdAt, updatedAt: request.decidedAt ?? request.createdAt, blocksWork: pending,
        taskId: request.identity.taskId, sessionId: request.identity.sessionId, artifactVersionId: null,
        human: null, authorization: null, mcp: request, state: this.states.get(`mcp:${request.requestId}`) });
    }
    for (const notification of this.reminders?.notifications() ?? []) items.push({
      id: notification.id, kind: 'notification', revision: notification.revision,
      status: notification.acknowledgedAt ? 'answered' : 'pending', title: notification.text,
      createdAt: notification.createdAt, updatedAt: notification.acknowledgedAt ?? notification.createdAt, blocksWork: false,
      taskId: null, sessionId: notification.sourceSessionId, artifactVersionId: null,
      human: null, authorization: null, notification, state: this.states.get(notification.id),
    });
    for (const request of this.scheduleInputs?.all() ?? []) items.push({
      id: request.requestId, kind: 'clarification', revision: request.revision, status: request.status,
      title: request.question, createdAt: request.createdAt, updatedAt: request.updatedAt, blocksWork: request.status === 'pending',
      taskId: null, sessionId: request.sessionId, artifactVersionId: null, human: null, authorization: null,
      scheduleInput: request, state: this.states.get(request.requestId),
    });
    if (!withDisplay) return items;
    const describe = this.describeSource;
    return (describe ? items.map((item) => ({ ...item, sourceLabel: describe(item) })) : items).sort(compareInboxItems);
  }
  /** 与 Inbox 计数使用同一投影。通知服务只读取身份，不获取标题或详情。 */
  pendingIds(): Set<string> {
    return new Set(this.all(false).filter(item => item.status === 'pending').map(item => item.id));
  }
  page(query: InboxQuery = {}): InboxList {
    if (!Check(InboxQuerySchema, query)) throw new TaskServiceError('INVALID_REQUEST', 'Inbox 查询无效。');
    const all = this.all();
    const pending = all.filter((item) => item.status === 'pending');
    const filtered = all.filter((item) => (!query.taskId || item.taskId === query.taskId) && (query.status === 'all' || item.status === 'pending'));
    const offset = query.offset ?? 0;
    const items = filtered.slice(offset, offset + (query.limit ?? 100));
    return { items, total: filtered.length, pendingCount: pending.length, unseenCount: pending.filter((item) => !item.state.seen).length,
      nextOffset: offset + items.length < filtered.length ? offset + items.length : null };
  }
  /** 精简对话只读取该会话的外发确认；不暴露 Inbox 总数、任务请求或其他会话。 */
  conversationConfirmations(sessionId: string, offset = 0, limit = 100): InboxList {
    const all = this.all().filter(item => item.sessionId === sessionId && item.kind === 'external');
    const pending = all.filter(item => item.status === 'pending');
    const items = all.slice(offset, offset + limit);
    return { items, total: all.length, pendingCount: pending.length,
      unseenCount: pending.filter(item => !item.state.seen).length,
      nextOffset: offset + items.length < all.length ? offset + items.length : null };
  }
  getConversationConfirmation(sessionId: string, id: string): InboxItem {
    const item = this.get(id);
    if (item.sessionId !== sessionId || item.kind !== 'external') throw new TaskServiceError('NOT_FOUND', '当前对话确认请求不存在。');
    return item;
  }
  get(id: string): InboxItem {
    const item = this.all().find((item) => item.id === id);
    if (!item) throw new TaskServiceError('NOT_FOUND', 'Inbox 请求不存在或来源已移除。');
    return item;
  }
  updateState(id: string, input: UpdateInboxState, origin: WorkbenchChangeOrigin = UNKNOWN_CHANGE_ORIGIN) {
    this.get(id);
    if (!Check(UpdateInboxStateSchema, input)) throw new TaskServiceError('INVALID_REQUEST', '查看或草稿参数无效。');
    const state = this.states.update(id, input);
    this.events.publish({ type: 'inbox.changed', id, origin });
    return state;
  }
  async respond(id: string, input: InboxDecision, origin: WorkbenchChangeOrigin = UNKNOWN_CHANGE_ORIGIN): Promise<InboxItem> {
    const item = this.get(id);
    if (item.notification || item.scheduleInput) return this.decide(id, input, origin);
    if (input.decision === 'acknowledge') throw new TaskServiceError('INVALID_REQUEST', '知道了仅用于普通通知。');
    if (!item.human || item.authorization || item.external || item.mcp) throw new TaskServiceError('INVALID_REQUEST', '权限与外发请求只能由用户在界面中处理。');
    if (input.decision === 'always-tool' || input.decision === 'always-service') throw new TaskServiceError('INVALID_REQUEST', 'MCP 策略只能由用户在界面中处理。');
    await this.humans.respond(item.human.requestId, input, origin); return this.get(id);
  }
  async reconcile(id: string): Promise<InboxItem> {
    if (!this.get(id).external || !this.external) throw new TaskServiceError('INVALID_REQUEST', '此请求没有外部核对操作。');
    await this.external.reconcile(id); return this.get(id);
  }
  async decide(id: string, input: InboxDecision, origin: WorkbenchChangeOrigin = UNKNOWN_CHANGE_ORIGIN): Promise<InboxItem> {
    const item = this.get(id);
    if (!Check(InboxDecisionSchema, input)) throw new TaskServiceError('INVALID_REQUEST', 'Inbox 决定参数无效。');
    if (item.scheduleInput) { this.scheduleInputs!.decide(id, input); this.events.publish({ type: 'inbox.changed', id, origin }); return this.get(id); }
    if (item.notification) {
      if (input.decision !== 'acknowledge' || !this.reminders) throw new TaskServiceError('INVALID_REQUEST', '普通通知只接受“知道了”，不能用于其他决定。');
      this.reminders.acknowledge(id, input.revision, input.commandId, fingerprint({ id, ...input }), new Date().toISOString());
      this.events.publish({ type: 'inbox.changed', id, origin });
      return this.get(id);
    }
    if (input.decision === 'acknowledge') throw new TaskServiceError('INVALID_REQUEST', '知道了仅用于普通通知。');
    this.states.claimCommand(input.commandId, fingerprint({ id, ...input }));
    if (item.mcp) {
      if (!['once', 'deny', 'always-tool', 'always-service'].includes(input.decision)) throw new TaskServiceError('INVALID_REQUEST', 'MCP 调用决定无效。');
      const request = await this.mcp!.decide(item.mcp.requestId, input.revision, input.decision as McpCallDecision, input.commandId);
      if (request.status === 'allowed' && (input.decision === 'always-tool' || input.decision === 'always-service'))
        this.events.publish({ type: 'mcp.changed', serviceId: request.identity.serviceId });
    } else if (input.decision === 'always-tool' || input.decision === 'always-service') {
      throw new TaskServiceError('INVALID_REQUEST', '记住调用策略只用于 MCP 请求。');
    } else if (item.external) await this.external!.decide(id, input);
    else if (item.authorization) {
      if (!['once', 'session', 'project', 'deny'].includes(input.decision)) throw new TaskServiceError('INVALID_REQUEST', '工具授权决定无效。');
      if (item.status === 'pending' && item.revision !== input.revision) throw new TaskServiceError('TASK_CONFLICT', '请求版本已变化。');
      this.authorization.decide(item.authorization.sessionId, item.authorization.requestId, input.decision as 'once' | 'session' | 'project' | 'deny', origin);
    } else if (item.human) await this.humans.decide(item.human.requestId, input, origin);
    this.events.publish({ type: 'inbox.changed', id, origin });
    return this.get(id);
  }
}
