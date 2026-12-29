import type { McpAuthorizationService } from './mcp-authorization-service.js';
import { checkSchema as Check } from '../modules/validation.js';
import { compareInboxItems, InboxQuerySchema, InboxDecisionSchema, UpdateInboxStateSchema, UNKNOWN_CHANGE_ORIGIN, type InboxDecision, type McpCallDecision, type InboxItem, type InboxQuery, type InboxList, type InboxViewPage, type FocusCycle, type UpdateInboxState, type WorkbenchChangeOrigin } from '@multivac/contracts';
import { isPushReminder, type PendingDeliveryKinds } from '../modules/notifications/channel.js';
import type { InboxStateRepository } from '../modules/tasks/inbox-state.js';
import type { ReminderRepository } from '../modules/tasks/reminder.js';
import type { HumanRequestService } from './human-request-service.js';
import { humanAuthorization, type ToolAuthorizationService } from './tool-authorization-service.js';
import type { WorkbenchEvents } from './workbench-events.js';
import { fingerprint } from './task-service.js';
import { TaskServiceError } from '../modules/tasks/task-error.js';

/** 按来源身份只读解析展示名称；不能读取到对象时返回泛称，不改变请求事实。 */
export type InboxSourceDescriber = (source: { taskId: string | null; sessionId: string | null }) => string;
/** 批量解析当前页的来源展示名称，避免逐条查询任务、会话与项目。 */
export type InboxBatchSourceDescriber = (sources: readonly { taskId: string | null; sessionId: string | null }[]) => string[];

const DEFAULT_INBOX_STATE = { revision: 0, seen: false, draft: '' } as const;

function deferred(item: InboxItem): boolean {
  if (item.kind === 'authorization' || item.kind === 'mcp') return false;
  const notice = item.notification;
  // 旧提醒没有 source；新安排的 Agent 结果即使带旧 ID 也不立即提示。
  return !(notice?.source === 'reminder' || (notice?.source === undefined && notice?.reminderId));
}

/** 统一投影原服务事实，授权镜像不生成第二个决定对象。 */
export class InboxService {
  constructor(private readonly humans: HumanRequestService, private readonly authorization: ToolAuthorizationService,
    private readonly states: InboxStateRepository, private readonly events: WorkbenchEvents, private readonly reminders?: ReminderRepository, private readonly mcp?: McpAuthorizationService,
    private readonly describeSource?: InboxSourceDescriber, private readonly scheduleInputs?: import('./schedule-input-service.js').ScheduleInputService,
    private readonly describeSources?: InboxBatchSourceDescriber) {}

  private buildAuthorizationItem(
    authorization: ReturnType<ToolAuthorizationService['all']>[number],
    human: ReturnType<HumanRequestService['list']>[number] | null,
    state: InboxItem['state'],
  ): InboxItem {
    const id = `authorization:${authorization.requestId}`;
    const status = authorization.status === 'pending' ? 'pending' : authorization.status === 'expired' ? 'expired'
      : ['approved', 'denied'].includes(authorization.status) ? 'answered' : 'invalidated';
    return { id, kind: 'authorization', revision: status === 'pending' ? 1 : 2, status,
      title: authorization.bash
        ? `是否允许在 ${authorization.targetPath} 执行涉及范围外目录的命令？`
        : `是否允许 ${authorization.toolName} 访问 ${authorization.targetPath}？`,
      createdAt: authorization.createdAt, updatedAt: authorization.decidedAt ?? authorization.createdAt,
      blocksWork: status === 'pending', taskId: human?.taskId ?? null, sessionId: authorization.sessionId,
      artifactVersionId: null, human, authorization, state };
  }

  private buildMcpItem(request: ReturnType<McpAuthorizationService['all']>[number], state: InboxItem['state']): InboxItem {
    const pending = request.status === 'pending' && !this.mcp!.isExpired(request);
    const status = request.revokedAt ? 'invalidated' : pending ? 'pending' : request.status === 'pending' || request.status === 'expired' ? 'expired'
      : request.status === 'allowed' || request.status === 'denied' ? 'answered' : 'invalidated';
    return { id: `mcp:${request.requestId}`, kind: 'mcp', revision: request.revision, status,
      title: `允许「${request.operation.serviceName}」调用 ${request.operation.toolName}？`,
      createdAt: request.createdAt, updatedAt: request.decidedAt ?? request.createdAt, blocksWork: pending,
      taskId: request.identity.taskId, sessionId: request.identity.sessionId, artifactVersionId: null,
      human: null, authorization: null, mcp: request, state };
  }

  private buildNotificationItem(notification: ReturnType<ReminderRepository['notifications']>[number], state: InboxItem['state']): InboxItem {
    return {
      id: notification.id, kind: 'notification', revision: notification.revision,
      status: notification.acknowledgedAt ? 'answered' : 'pending', title: notification.text,
      createdAt: notification.createdAt, updatedAt: notification.acknowledgedAt ?? notification.createdAt, blocksWork: false,
      taskId: null, sessionId: notification.sourceSessionId, artifactVersionId: null,
      human: null, authorization: null, notification, state,
    };
  }

  private buildScheduleInputItem(request: ReturnType<NonNullable<InboxService['scheduleInputs']>['all']>[number], state: InboxItem['state']): InboxItem {
    return {
      id: request.requestId, kind: 'clarification', revision: request.revision, status: request.status,
      title: request.question, createdAt: request.createdAt, updatedAt: request.updatedAt, blocksWork: request.status === 'pending',
      taskId: null, sessionId: request.sessionId, artifactVersionId: null, human: null, authorization: null,
      scheduleInput: request, state,
    };
  }

  private attachStates(items: InboxItem[]): InboxItem[] {
    if (!items.length) return items;
    if (this.states.getMany) {
      const stateMap = this.states.getMany(items.map(item => item.id));
      for (const item of items) {
        item.state = stateMap.get(item.id) ?? { ...DEFAULT_INBOX_STATE };
      }
      return items;
    }
    for (const item of items) {
      item.state = this.states.get(item.id);
    }
    return items;
  }

  private attachSourceLabels(items: InboxItem[]): InboxItem[] {
    if (!items.length) return items;
    if (this.describeSources) {
      const labels = this.describeSources(items);
      return items.map((item, index) => ({ ...item, sourceLabel: labels[index]! }));
    }
    const describe = this.describeSource;
    return describe ? items.map(item => ({ ...item, sourceLabel: describe(item) })) : items;
  }

  private collect(pendingOnly: boolean, needStates: boolean): InboxItem[] {
    const humans = pendingOnly
      ? (typeof this.humans.listPending === 'function'
        ? this.humans.listPending()
        : this.humans.list().filter(request => request.status === 'pending'))
      : this.humans.list();
    const humansByAuthId = new Map<string, ReturnType<HumanRequestService['list']>[number]>();
    const items: InboxItem[] = [];
    for (const human of humans) {
      if (human.authorizationRequestId) humansByAuthId.set(human.authorizationRequestId, human);
      if (human.kind === 'authorization') continue;
      items.push({
        id: human.requestId, kind: human.kind, revision: human.revision, status: human.status,
        title: human.question, createdAt: human.createdAt, updatedAt: human.updatedAt, blocksWork: human.status === 'pending',
        taskId: human.taskId, sessionId: human.sessionId, artifactVersionId: human.artifactVersionId,
        human, authorization: null, state: { ...DEFAULT_INBOX_STATE },
      });
    }
    const authorizations = pendingOnly
      ? (typeof this.authorization.pending === 'function'
        ? this.authorization.pending()
        : this.authorization.all().filter(request => request.status === 'pending'))
      : this.authorization.all();
    for (const authorization of authorizations) {
      // 记住的授权直接执行，没有用户待决定过程，不混进 Inbox。
      if (!humanAuthorization(authorization)) continue;
      const human = humansByAuthId.get(authorization.requestId) ?? null;
      items.push(this.buildAuthorizationItem(authorization, human, { ...DEFAULT_INBOX_STATE }));
    }
    for (const request of this.mcp?.all() ?? []) {
      const item = this.buildMcpItem(request, { ...DEFAULT_INBOX_STATE });
      if (pendingOnly && item.status !== 'pending') continue;
      items.push(item);
    }
    for (const notification of this.reminders?.notifications() ?? []) {
      if (pendingOnly && notification.acknowledgedAt) continue;
      items.push(this.buildNotificationItem(notification, { ...DEFAULT_INBOX_STATE }));
    }
    for (const request of this.scheduleInputs?.all() ?? []) {
      if (pendingOnly && request.status !== 'pending') continue;
      items.push(this.buildScheduleInputItem(request, { ...DEFAULT_INBOX_STATE }));
    }
    if (needStates) this.attachStates(items);
    return items;
  }

  /** 通知服务始终读取完整待处理身份，不受循环的展示资格影响。 */
  pendingDeliveryKinds(): PendingDeliveryKinds {
    return new Map(this.collect(true, false).filter(item => item.status === 'pending').map(item => [
      item.id, item.notification && isPushReminder(item.notification) ? 'notification' : 'inbox-count',
    ]));
  }

  deferredPendingIds(): ReadonlySet<string> {
    return new Set(this.collect(true, false).filter(item => item.status === 'pending' && deferred(item)).map(item => item.id));
  }

  viewPage(query: Pick<InboxQuery, 'offset' | 'limit' | 'status'>,
    { cycle, captured }: { cycle: FocusCycle; captured: ReadonlySet<string> }): InboxViewPage {
    const all = this.collect(query.status === 'pending', true).sort(compareInboxItems);
    const via = new Map<string, 'pull' | 'live'>();
    let hasUnpulled = false;
    const pending = all.filter(item => {
      if (item.status !== 'pending') return false;
      if (!deferred(item)) via.set(item.id, 'live');
      else if (captured.has(item.id)) via.set(item.id, 'pull');
      else if (cycle.phase === 'off') via.set(item.id, 'live');
      else { hasUnpulled = true; return false; }
      return true;
    });
    const page = this.paginate(query, all, pending);
    const meta = { revision: cycle.revision, lastPulledAt: cycle.lastPulledAt };
    return {
      ...page,
      visible: page.items.flatMap(({ id }) => {
        const source = via.get(id);
        return source ? [{ id, via: source }] : [];
      }),
      pull: cycle.phase === 'off' ? { ...meta, enabled: false, hasUnpulled: false } : { ...meta, enabled: true, hasUnpulled },
    };
  }

  page(query: InboxQuery = {}): InboxList {
    if (!Check(InboxQuerySchema, query)) throw new TaskServiceError('INVALID_REQUEST', 'Inbox 查询无效。');
    const pendingOnly = query.status !== 'all';
    const all = this.collect(pendingOnly, true).sort(compareInboxItems);
    const pending = pendingOnly ? all : all.filter(item => item.status === 'pending');
    const filtered = query.taskId ? all.filter(item => item.taskId === query.taskId && (!pendingOnly || item.status === 'pending')) : all;
    return this.paginate(query, filtered, pending);
  }

  private paginate(query: InboxQuery, filtered: InboxItem[], pending: InboxItem[]): InboxList {
    const offset = query.offset ?? 0;
    const sliced = filtered.slice(offset, offset + (query.limit ?? 100));
    const items = this.attachSourceLabels(sliced);
    return { items, total: filtered.length, pendingCount: pending.length, unseenCount: pending.filter((item) => !item.state.seen).length,
      nextOffset: offset + items.length < filtered.length ? offset + items.length : null };
  }
  get(id: string): InboxItem {
    let item: InboxItem | undefined;
    if (id.startsWith('authorization:')) {
      const rawId = id.slice('authorization:'.length);
      const authorization = typeof this.authorization.get === 'function'
        ? this.authorization.get(rawId)
        : this.authorization.all().find(request => request.requestId === rawId);
      if (authorization && humanAuthorization(authorization)) {
        const human = typeof this.humans.findByAuthorizationId === 'function'
          ? this.humans.findByAuthorizationId(authorization.requestId)
          : this.humans.list().find(request => request.authorizationRequestId === authorization.requestId) ?? null;
        item = this.buildAuthorizationItem(authorization, human, this.states.get(id));
      }
    } else if (id.startsWith('mcp:')) {
      const rawId = id.slice('mcp:'.length);
      if (this.mcp) {
        try {
          const request = typeof this.mcp.get === 'function'
            ? this.mcp.get(rawId)
            : this.mcp.all().find(entry => entry.requestId === rawId);
          if (request) item = this.buildMcpItem(request, this.states.get(id));
        } catch { /* 不存在时继续按 404 处理。 */ }
      }
    } else {
      const human = typeof this.humans.find === 'function'
        ? this.humans.find(id)
        : this.humans.list().find(request => request.requestId === id) ?? null;
      if (human && human.kind !== 'authorization') {
        item = {
          id: human.requestId, kind: human.kind, revision: human.revision, status: human.status,
          title: human.question, createdAt: human.createdAt, updatedAt: human.updatedAt, blocksWork: human.status === 'pending',
          taskId: human.taskId, sessionId: human.sessionId, artifactVersionId: human.artifactVersionId,
          human, authorization: null, state: this.states.get(id),
        };
      }
      if (!item && this.reminders) {
        const notification = typeof this.reminders.notification === 'function'
          ? this.reminders.notification(id)
          : this.reminders.notifications().find(entry => entry.id === id) ?? null;
        if (notification) item = this.buildNotificationItem(notification, this.states.get(id));
      }
      if (!item && this.scheduleInputs) {
        const scheduleInput = typeof this.scheduleInputs.get === 'function'
          ? this.scheduleInputs.get(id)
          : this.scheduleInputs.all().find(entry => entry.requestId === id) ?? null;
        if (scheduleInput) item = this.buildScheduleInputItem(scheduleInput, this.states.get(id));
      }
    }
    if (!item) throw new TaskServiceError('NOT_FOUND', 'Inbox 请求不存在或来源已移除。');
    return this.attachSourceLabels([item])[0]!;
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
    if (!item.human || item.authorization || item.mcp) throw new TaskServiceError('INVALID_REQUEST', '授权请求只能由用户在界面中处理。');
    if (input.decision === 'always-tool' || input.decision === 'always-service') throw new TaskServiceError('INVALID_REQUEST', 'MCP 策略只能由用户在界面中处理。');
    await this.humans.respond(item.human.requestId, input, origin); return this.get(id);
  }
  async decide(id: string, input: InboxDecision, origin: WorkbenchChangeOrigin = UNKNOWN_CHANGE_ORIGIN, assertCurrent?: () => void): Promise<InboxItem> {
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
      const request = await this.mcp!.decide(item.mcp.requestId, input.revision, input.decision as McpCallDecision, input.commandId, assertCurrent);
      if (request.status === 'allowed' && (input.decision === 'always-tool' || input.decision === 'always-service'))
        this.events.publish({ type: 'mcp.changed', serviceId: request.identity.serviceId });
    } else if (input.decision === 'always-tool' || input.decision === 'always-service') {
      throw new TaskServiceError('INVALID_REQUEST', '记住调用策略只用于 MCP 请求。');
    } else if (item.authorization) {
      if (!['once', 'session', 'project', 'deny'].includes(input.decision)) throw new TaskServiceError('INVALID_REQUEST', '工具授权决定无效。');
      if (item.status === 'pending' && item.revision !== input.revision) throw new TaskServiceError('TASK_CONFLICT', '请求版本已变化。');
      this.authorization.decide(item.authorization.sessionId, item.authorization.requestId, input.decision as 'once' | 'session' | 'project' | 'deny', origin);
    } else if (item.human) await this.humans.decide(item.human.requestId, input, origin, assertCurrent);
    this.events.publish({ type: 'inbox.changed', id, origin });
    return this.get(id);
  }
}
