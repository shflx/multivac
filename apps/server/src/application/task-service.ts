import { createHash, randomUUID } from 'node:crypto';
import {
  ConfirmHumanTaskSchema, type ConfirmHumanTask, CreateTaskSchema, UpdateTaskSchema, DeleteTaskSchema, CreateTaskGroupSchema, TaskQuerySchema, TaskSchema,
  UNKNOWN_CHANGE_ORIGIN, satisfiesTaskDependency, taskAcceptanceDefaults,
  DEFAULT_AGENT_ID,
  DEFAULT_TASK_BUDGET,
  type CreateTask, type UpdateTask, type CreateTaskGroup,
  type TaskRelations, type DeleteTask, type Task, type TaskDetail, type TaskGroup, type TaskList, type TaskQuery, type TaskReceipt,
  type TaskBudget, type TaskRun,
  type WorkbenchChangeOrigin,
} from '@multivac/contracts';
import { checkSchema as Check } from '../modules/validation.js';
import type { TaskFacts, TaskFactsStore } from '../modules/tasks/task-facts.js';
import type { WorkbenchEventPublisher } from './workbench-events.js';
import { TaskServiceError } from '../modules/tasks/task-error.js';

/** 任务状态转换：在任务事实事务内由当前任务计算下一状态，相关写入只经 facts 完成。 */
/** 进展记录面向用户，属性名使用界面上的中文名称。 */
const FIELD_LABELS: Record<string, string> = {
  title: '标题', goal: '目标', scope: '范围', priority: '优先级', projectId: '项目', groupId: '分组',
  parentTaskId: '父任务', dependencyIds: '前置任务', acceptance: '验收', acceptanceMode: '验收方式',
  toolAutoReviewEnabled: '工具自动审核', acceptanceCriteria: '验收标准', humanOnly: '处理方', agentId: '执行智能体', budget: '执行额度', skill: '技能',
};

export type TaskChange = (task: Task, facts: TaskFacts, related: Task[]) => Task;

function invalid(message: string): never { throw new TaskServiceError('INVALID_REQUEST', message); }

/** 排序键固定，字段顺序不同的网络重试仍是同一个命令。 */
export function fingerprint(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(fingerprint).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    return `{${Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => `${JSON.stringify(key)}:${fingerprint(item)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export interface TaskServiceOptions {
  attachmentInputs?: { list(taskId: string): import('@multivac/contracts').TaskAttachment[]; claim(draftId: string, taskId: string, sessionId?: string): void; preview(draftId: string, sessionId?: string): import('@multivac/contracts').TaskAttachment[] };
  validateSkill?: (ref: import('@multivac/contracts').SkillRef, projectId: string | null) => void;
  /** 任务、运行、请求与成果事实；删除、编辑与完成保护都依赖其中的运行和请求记录。 */
  facts: TaskFactsStore;
  /**
   * 任务事实提交后的必需业务协作（人工请求失效与恢复请求、成果复核），在界面通知之后同步调用。
   * 这是业务流程的一部分，不经界面通知触发；单个处理失败只记录，不撤回已提交的事实。
   */
  afterCommit: (task: Task) => void;
  requireHistoricalProject?: (projectId: string) => unknown;
  requireProject: (projectId: string) => unknown;
  describeProject?: (projectId: string) => { name: string; directories: { path: string }[]; defaultConstraints: string };
  events?: WorkbenchEventPublisher;
  now?: () => string;
  newId?: () => string;
  /** 新建任务时未指定预算采用的默认值（执行时长跟随偏好）；缺省用固定默认值。 */
  defaultBudget?: () => TaskBudget;
  /** 新建任务未显式指定且没有可继承的智能体时采用的默认值。 */
  defaultAgentId?: () => string | null;
  /** 校验执行智能体是否可被任务选用；不存在或不可选时抛出对应的任务错误。 */
  requireAgent?: (agentId: string) => unknown;
}

export class TaskService {
  private readonly now: () => string;
  private readonly newId: () => string;
  constructor(private readonly options: TaskServiceOptions) {
    this.now = options.now ?? (() => new Date().toISOString());
    this.newId = options.newId ?? randomUUID;
  }

  get(taskId: string): Task {
    const task = this.options.facts.tasks.get(taskId);
    if (!task || task.deletedAt) throw new TaskServiceError('NOT_FOUND', '任务不存在或已删除。');
    return task;
  }

  labels(taskIds: string[]) { return this.options.facts.tasks.labels(taskIds); }

  bySession(sessionId: string): Task {
    const run = this.options.facts.runs.bySession(sessionId);
    if (!run) throw new TaskServiceError('NOT_FOUND', '此会话没有关联任务。');
    return this.get(run.taskId);
  }

  list(query: TaskQuery = {}): TaskList {
    if (!Check(TaskQuerySchema, query)) invalid('任务查询条件无效。');
    if (query.parentCandidateFor && query.dependencyCandidateFor) invalid('只能查询一种关系候选。');
    if (query.topLevel && query.parentTaskId) invalid('根任务与直属子任务条件不能同时使用。');
    const candidate = query.parentCandidateFor ?? query.dependencyCandidateFor;
    if (candidate) {
      const scope = this.get(candidate).projectId ?? 'daily';
      if (query.projectId && query.projectId !== scope) invalid('关系候选必须属于同一个项目。');
      query = { ...query, projectId: scope };
    }
    if (query.projectId && query.projectId !== 'daily') (this.options.requireHistoricalProject ?? this.options.requireProject)(query.projectId);
    if (query.parentTaskId) this.get(query.parentTaskId);
    if (query.dependencyId) this.get(query.dependencyId);
    if (query.groupId) this.requireGroup(query.groupId);
    return this.options.facts.tasks.list(query);
  }

  /** submitted 也可能只是候选。普通交付绑定审核请求，随顶层验收的子项则有独立的固定回执。 */
  deliveredArtifacts(taskId: string) {
    this.get(taskId);
    const facts = this.options.facts;
    const reviews = facts.requests.list(taskId).filter(r => r.taskId === taskId && r.kind === 'review');
    return facts.artifacts.list(taskId).filter(version => {
      if (version.taskId !== taskId) return false;
      if (version.status === 'accepted' || version.status === 'changes') return true;
      if (version.status !== 'submitted' || version.checks.some(check => !check.passed)) return false;
      if (reviews.some(r => r.artifactVersionId === version.versionId && r.runId === version.runId)) return true;
      const ready = facts.tasks.command(`artifact-group-ready:${version.versionId}`);
      return ready?.fingerprint === version.versionId && 'taskId' in ready.result && ready.result.taskId === taskId &&
        ready.result.artifactVersionId === version.versionId && ready.result.currentRunId === version.runId && ready.result.status === 'review';
    });
  }

  detail(taskId: string, before?: number): TaskDetail {
    if (before !== undefined && (!Number.isSafeInteger(before) || before < 1)) invalid('进展游标无效。');
    const task = this.get(taskId);
    const cancellation = this.forceCancelPlan(task);
    const events = this.options.facts.tasks.events(taskId, before);
    const children = this.list({ parentTaskId: taskId, limit: 100 });
    return {
      ...(cancellation ? { forceCancelScope: cancellation.scope } : {}),
      task, events: events.slice(0, 100), children: children.tasks.map((child) => child.taskId),
      totalChildren: children.total,
      nextEventBefore: events.length > 100 ? events[99]!.eventId : null,
      runs: this.options.facts.runs.list(taskId),
      requests: this.options.facts.requests.list(taskId).slice(0, 100),
      artifacts: this.options.facts.artifacts.list(taskId),
      attachments: this.options.attachmentInputs?.list(taskId) ?? [],
      inputHistory: [...new Map([...this.options.facts.runs.list(taskId), ...(task.executionTaskId ? this.options.facts.runs.list(task.executionTaskId).filter(run => run.treeTasks?.some(child => child.taskId === taskId)) : [])].map(run => [run.runId, run])).values()]
        .filter(run => run.inputSnapshot).slice(0, 100).map(run => ({ runId: run.runId, sessionId: run.sessionId, createdAt: run.createdAt,
          inputSnapshot: { ...run.inputSnapshot!, attachments: run.inputSnapshot!.attachments.filter(item => run.taskId === taskId || item.taskId === taskId) } })),
    };
  }

  forceCancelPlan(task: Task) {
    if (!task.currentRunId || task.status === 'done' || task.status === 'cancelled') return null;
    const run = this.options.facts.runs.get(task.currentRunId);
    if (!run || run.taskId !== task.taskId || run.stopConfirmed || run.cascadeCancelAt || (task.status !== 'recovery' && run.stopIntent !== 'cancel') || this.executionOwner(task.taskId)) return null;
    const children = this.descendants(task.taskId).filter(child => child.status !== 'done' && child.status !== 'cancelled');
    const ids = children.map(child => child.taskId).sort();
    const digest = createHash('sha256').update(fingerprint(ids)).digest('hex');
    return { children, scope: { count: ids.length, digest } };
  }

  /** 停止核对仍可读取软删除的历史，不向用户或工具开放已删除任务。 */
  executionRecord(taskId: string): Task {
    const task = this.options.facts.tasks.get(taskId);
    if (!task) throw new TaskServiceError('NOT_FOUND', '运行所属任务不存在。');
    return task;
  }

  /** 强制取消后只允许更新原运行，不让迟到事件改写任务或复活软删除记录。 */
  transitionRun(run: TaskRun, kind: string, summary: string, change: TaskChange): void {
    const task = this.executionRecord(run.taskId);
    if (task.forceCancellation?.runId === run.runId) {
      this.facts(facts => { change(task, facts, []); });
      return;
    }
    const command = { commandId: `run-event:${randomUUID()}`, key: fingerprint({ runId: run.runId, kind }), kind, summary };
    this.transition(run.taskId, command, (current, facts, related) => {
      const next = change(current, facts, related);
      // 独立执行的后代若也有固定处理范围，共用该运行的子项随停止结果一起结算。
      if (run.cascadeCancelAt && next.status === 'cancelled') {
        for (const snapshot of run.treeTasks ?? []) {
          const child = facts.tasks.get(snapshot.taskId);
          if (!child || child.deletedAt || child.currentRunId !== run.runId || ['done', 'cancelled'].includes(child.status)) continue;
          related.push(this.saveDecisionChild(facts, child, {
            status: 'cancelled', pauseSource: null, humanResumeIntent: null, reason: next.reason, nextStep: next.nextStep,
            ...(next.forceCancellation ? { forceCancellation: next.forceCancellation } : {}),
          }, command.commandId, 'cascade-cancel'));
        }
      }
      return next;
    });
  }

  relations(taskId: string, ancestorOffset = 0): TaskRelations {
    if (!Number.isSafeInteger(ancestorOffset) || ancestorOffset < 0 || ancestorOffset > 1000000) invalid('祖先分页参数无效。');
    const task = this.get(taskId);
    const context = this.options.facts.tasks.relationContext(taskId, ancestorOffset);
    const runs = this.options.facts.runs.tree(taskId);
    const editReason = this.boundaryEditReason(task, runs);
    return { task, ...context, summary: this.options.facts.tasks.summaries([taskId])[taskId]!,
      missingDependencyIds: task.dependencyIds.filter((id) => !context.dependencies.some((item) => item.taskId === id)),
      editReason, parentChangeReason: editReason ?? (runs.length ? '已执行的任务树不能更换父任务以重置共享预算。' : null) };
  }

  /** 在父任务 transition 的事务内绑定子项，事务提交后再发布变更。 */
  bindExecutionChildren(run: import('@multivac/contracts').TaskRun): Task[] {
    const changed: Task[] = [];
    for (const snapshot of run.treeTasks ?? []) {
      const current = this.get(snapshot.taskId);
      if (current.humanOnly || satisfiesTaskDependency(current.status)) continue;
      const next: Task = { ...current, executionTaskId: run.taskId, executionProgress: run.childResults?.some(result => result.taskId === current.taskId) ? 'ready' : 'pending', currentRunId: run.runId, sessionId: run.sessionId, status: 'waiting', revision: current.revision + 1, updatedAt: this.now(), reason: '由父任务会话统一执行，尚未独立交付。', nextStep: '查看父任务执行进展。' };
      this.options.facts.tasks.save(next, current.revision);
      this.record(`tree-bind:${run.runId}:${current.taskId}`, run.runId, next, 'tree-execution', next.reason);
      changed.push(next);
    }
    return changed;
  }
  publishExecutionChildren(children: Task[], origin: WorkbenchChangeOrigin): void {
    for (const task of children) this.committed(task, origin);
  }

  /** 由祖先运行持有的固定范围；暂停后仍归原会话，取消或交付后释放。 */
  executionOwner(taskId: string): Task | null {
    let current: Task | null = this.get(taskId);
    const seen = new Set<string>();
    while (current) {
      if (seen.has(current.taskId)) break;
      seen.add(current.taskId);
      const run = current.currentRunId ? this.options.facts.runs.get(current.currentRunId) : null;
      if (run?.taskId === current.taskId && run.treeTasks?.some(item => item.taskId === taskId) &&
          (!run.stopConfirmed || !['done', 'review', 'cancelled'].includes(current.status))) return current;
      current = current.parentTaskId ? this.get(current.parentTaskId) : null;
    }
    return null;
  }

  descendants(taskId: string): Task[] {
    const result: Task[] = [];
    const pending = [taskId];
    const seen = new Set(pending);
    for (let i = 0; i < pending.length; i++) {
      let offset = 0;
      do {
        const page = this.list({ parentTaskId: pending[i]!, offset, limit: 100 });
        for (const child of page.tasks) {
          if (seen.has(child.taskId)) invalid('任务树存在循环。');
          seen.add(child.taskId); pending.push(child.taskId); result.push(child);
        }
        if (page.nextOffset === null) break;
        offset = page.nextOffset;
      } while (true);
    }
    return result;
  }

  private boundaryEditReason(task: Task, runs = this.options.facts.runs.tree(task.taskId)): string | null {
    if (this.executionOwner(task.taskId)) return '由父任务会话统一执行，请先结束父任务执行再修改边界。';
    if (['done', 'cancelled'].includes(task.status)) return '完成或取消的任务保留为历史，不能修改。';
    if (!['idle', 'paused', 'failed'].includes(task.status)) return '任务已进入执行流程，请先安全停止，再修改关系。';
    if (runs.some((run) => run.taskId === task.taskId && (!run.stopConfirmed || run.pendingToolIds.length || run.nativePendingIds?.length))) return '执行停止或工具结束尚未确认，不能修改关系。';
    return null;
  }

  create(input: CreateTask, origin: WorkbenchChangeOrigin = UNKNOWN_CHANGE_ORIGIN, attachmentSessionId?: string,
    writeRelatedFacts?: (task: Task, daily: TaskFacts['daily']) => void): TaskReceipt {
    if (!Check(CreateTaskSchema, input)) invalid('任务创建参数无效。');
    const fields = {
      ...(input.skill ? { skill: input.skill } : {}),
      humanOnly: input.humanOnly ?? false, title: input.title.trim(), goal: input.goal.trim(), projectId: input.projectId ?? null,
      scope: input.scope?.trim() ?? '', priority: input.priority ?? 'medium', ...taskAcceptanceDefaults(input),
      acceptanceCriteria: input.acceptanceCriteria?.trim() ?? '', groupId: input.groupId ?? null,
      parentTaskId: input.parentTaskId ?? null, dependencyIds: [...(input.dependencyIds ?? [])].sort(),
      budget: input.budget ?? this.options.defaultBudget?.() ?? DEFAULT_TASK_BUDGET,
    };
    // 不把解析后的智能体写入指纹；显式通用执行仍沿用旧版指纹。
    const { humanOnly, acceptanceMode, ...boundaryFields } = fields;
    const { agentId } = input;
    const command = { kind: 'create', ...(input.toolAutoReviewEnabled === undefined ? {} : { toolAutoReviewEnabled: input.toolAutoReviewEnabled }), ...(input.attachmentDraftId ? { attachmentDraftId: input.attachmentDraftId } : {}), ...boundaryFields, ...(humanOnly ? { humanOnly: true } : {}), ...(agentId === undefined || agentId === DEFAULT_AGENT_ID ? {} : { agentId }) };
    const mode = acceptanceMode ?? (input.parentTaskId && !humanOnly && input.acceptance === true ? 'separate' : undefined);
    const legacyKey = fingerprint(command);
    const key = mode ? fingerprint({ ...command, acceptanceMode: mode }) : legacyKey;
    let changed = false;
    const task = this.options.facts.transaction(facts => {
      // 升级前省略验收设置的子任务命令仍返回原记录。
      const saved = mode ? this.options.facts.tasks.command(input.commandId) : null;
      const replay = this.replay<Task>(input.commandId, saved?.fingerprint === legacyKey ? legacyKey : key);
      if (replay) {
        if (agentId === DEFAULT_AGENT_ID && (replay.agentId ?? DEFAULT_AGENT_ID) !== agentId) {
          throw new TaskServiceError('COMMAND_ID_CONFLICT', '同一个命令 ID 不能用于不同操作。');
        }
        return replay;
      }
      const at = this.now();
      const effectiveAgentId = this.resolveCreateAgent(input);
      const task: Task = {
        taskId: this.newId(), ...fields, toolAutoReviewEnabled: input.toolAutoReviewEnabled ?? true, agentId: effectiveAgentId, status: 'idle', revision: 1,
        sessionId: null, currentRunId: null, reason: fields.humanOnly ? '由你处理，等待完成确认。' : '尚未启动执行。', nextStep: fields.humanOnly ? '处理后标记完成。' : '启动任务。',
        createdAt: at, updatedAt: at, completedAt: null,
      };
      this.validate(task);
      this.options.requireAgent?.(effectiveAgentId);
      this.options.facts.tasks.save(task, null);
      if (input.attachmentDraftId) {
        if (!this.options.attachmentInputs) invalid('任务附件服务不可用。');
        this.options.attachmentInputs.claim(input.attachmentDraftId, task.taskId, attachmentSessionId);
      }
      this.record(input.commandId, key, task, 'created', '任务已创建，尚未执行。');
      writeRelatedFacts?.(task, facts.daily);
      changed = true;
      return task;
    });
    if (changed) this.committed(task, origin);
    return { commandId: input.commandId, task };
  }

  preview(input: Omit<CreateTask, 'commandId'>, attachmentSessionId?: string) {
    const at = this.now();
    const agentId = this.resolveCreateAgent(input);
    const task: Task = { toolAutoReviewEnabled: input.toolAutoReviewEnabled ?? true, ...(input.skill ? { skill: input.skill } : {}), humanOnly: input.humanOnly ?? false, agentId, taskId: randomUUID(), title: input.title.trim(), goal: input.goal.trim(), scope: input.scope?.trim() ?? '', projectId: input.projectId ?? null, groupId: input.groupId ?? null, parentTaskId: input.parentTaskId ?? null, dependencyIds: input.dependencyIds ?? [], priority: input.priority ?? 'medium', ...taskAcceptanceDefaults(input), acceptanceCriteria: input.acceptanceCriteria ?? '', status: 'idle', revision: 1, sessionId: null, currentRunId: null, reason: '', nextStep: '', createdAt: at, updatedAt: at, completedAt: null };
    this.validate(task);
    this.options.requireAgent?.(agentId);
    const project = task.projectId ? this.options.describeProject?.(task.projectId) : undefined;
    const parent = task.parentTaskId ? this.get(task.parentTaskId) : null;
    const dependencies = task.dependencyIds.length ? this.options.facts.tasks.list({ ids: task.dependencyIds, limit: 100 }).tasks : [];
    const byId = new Map(dependencies.map((item) => [item.taskId, item]));
    return {
      ...(input.attachmentDraftId ? { attachments: this.options.attachmentInputs!.preview(input.attachmentDraftId, attachmentSessionId) } : {}),
      ...(task.skill ? { skill: task.skill } : {}),
      agentId, projectId: task.projectId, projectName: project?.name ?? (task.projectId ?? '日常'),
      sourceDirectory: project?.directories[0]?.path ?? null, constraints: project?.defaultConstraints ?? '',
      scope: task.scope, acceptance: task.acceptance, ...(task.acceptanceMode ? { acceptanceMode: task.acceptanceMode } : {}), title: task.title, goal: task.goal,
      parentTaskId: task.parentTaskId, dependencyIds: task.dependencyIds, parentTitle: parent?.title ?? null,
      dependencyTitles: task.dependencyIds.map((id) => byId.get(id)!.title),
      relationRevisions: [...(parent ? [parent] : []), ...dependencies].map((item) => ({ taskId: item.taskId, revision: item.revision })),
    };
  }

  update(taskId: string, input: UpdateTask, origin: WorkbenchChangeOrigin = UNKNOWN_CHANGE_ORIGIN): TaskReceipt {
    if (!Check(UpdateTaskSchema, input) || Object.keys(input.patch).length === 0) invalid('任务修改参数无效。');
    const patch = { ...input.patch };
    for (const key of ['title', 'goal', 'scope', 'acceptanceCriteria'] as const) {
      if (patch[key] !== undefined) patch[key] = patch[key].trim();
    }
    if (patch.dependencyIds) patch.dependencyIds = [...patch.dependencyIds].sort();
    const key = fingerprint({ kind: 'update', taskId, revision: input.revision, patch });
    let changed = false;
    const task = this.options.facts.transaction(() => {
      const replay = this.replay<Task>(input.commandId, key);
      if (replay) return replay;
      const current = this.get(taskId);
      if (current.revision !== input.revision) throw new TaskServiceError('TASK_CONFLICT', '任务已变化，请读取最新版本后重试。');
      if (['done', 'cancelled'].includes(current.status)) invalid('完成或取消的任务保留为历史，不能修改。');
      if (patch.toolAutoReviewEnabled !== undefined) {
        if (this.executionOwner(taskId)) invalid('由父任务会话统一执行，不能修改审核设置。');
        if (Object.keys(patch).length !== 1 && !['idle', 'failed', 'paused'].includes(current.status)) invalid('执行期间请单独修改审核设置。');
      }
      const next = { ...current, ...patch };
      if (next.toolAutoReviewEnabled !== current.toolAutoReviewEnabled) {
        next.toolAutoReviewRevision = (current.toolAutoReviewRevision ?? 0) + 1;
      }
      if (!next.parentTaskId || next.humanOnly || patch.acceptance !== undefined) delete next.acceptanceMode;
      if (patch.humanOnly !== undefined && !!current.humanOnly !== patch.humanOnly) {
        const reason = this.boundaryEditReason(current);
        if (reason) invalid(reason);
        if (current.currentRunId || this.options.facts.runs.list(taskId).length || this.pendingRequest(taskId)) invalid('已有执行记录或待处理请求，不能切换“我来处理”标记。');
        next.reason = patch.humanOnly ? '由你处理，等待完成确认。' : '尚未启动执行。';
        next.nextStep = patch.humanOnly ? '处理后标记完成。' : '启动任务。';
      }
      if (next.parentTaskId !== current.parentTaskId || !!next.humanOnly !== !!current.humanOnly) {
        if (next.parentTaskId !== current.parentTaskId && this.options.facts.runs.tree(taskId).length) invalid('已执行的任务树不能更换父任务以重置共享预算。');
        if (this.descendants(taskId).some(child => child.acceptanceMode === 'top-level' && child.status === 'review')) {
          invalid('已有子任务交付并等待随顶层任务验收，暂不能更改验收归属。');
        }
      }
      if (patch.agentId !== undefined && patch.agentId !== (current.agentId ?? DEFAULT_AGENT_ID)) {
        // 恢复执行沿用原执行会话，已执行过的任务换智能体不会生效，因此只允许在首次执行前更换。
        if (current.currentRunId || this.options.facts.runs.list(taskId).length) invalid('任务已有执行记录，执行会话沿用原智能体的模型和指令，不能更换执行智能体。');
        this.options.requireAgent?.(patch.agentId);
      }
      if (!['idle', 'paused', 'failed'].includes(current.status)) {
        const boundaries = ['projectId', 'goal', 'scope', 'acceptance', 'acceptanceMode', 'acceptanceCriteria', 'parentTaskId', 'dependencyIds', 'budget'] as const;
        if (boundaries.some((field) => fingerprint(next[field]) !== fingerprint(current[field]))) invalid('任务已进入执行流程，请先安全停止，再修改执行范围、关系或验收要求。');
      }
      const boundaryFields = ['projectId', 'goal', 'scope', 'acceptance', 'acceptanceMode', 'acceptanceCriteria', 'parentTaskId', 'dependencyIds', 'budget'] as const;
      if (boundaryFields.some((field) => fingerprint(next[field]) !== fingerprint(current[field]))) {
        const reason = this.boundaryEditReason(current);
        if (reason) invalid(reason);
      }
      this.validate(next);
      if (fingerprint(next) === fingerprint(current)) {
        this.options.facts.tasks.saveCommand({ commandId: input.commandId, fingerprint: key, result: current });
        return current;
      }
      next.revision += 1;
      next.updatedAt = this.now();
      this.options.facts.tasks.save(next, current.revision);
      this.record(input.commandId, key, next, 'updated', `任务属性已更新：${Object.keys(patch).map((field) => FIELD_LABELS[field] ?? field).join('、')}。`);
      changed = true;
      return next;
    });
    if (changed) this.committed(task, origin);
    return { commandId: input.commandId, task };
  }

  /** 用户完成现实中的事项；独立于 Agent 的成果提交与验收。 */
  confirmHumanCompletion(taskId: string, input: ConfirmHumanTask, origin: WorkbenchChangeOrigin = UNKNOWN_CHANGE_ORIGIN): TaskReceipt {
    if (!Check(ConfirmHumanTaskSchema, input)) invalid('完成确认参数无效。');
    return this.transition(taskId, { commandId: input.commandId, revision: input.revision,
      key: fingerprint({ kind: 'human-completion', taskId, ...input }), kind: 'human-completion', summary: '用户已确认完成“我来处理”的任务。',
    }, (task) => {
      if (!task.humanOnly || !['idle', 'paused', 'failed'].includes(task.status)) invalid('只能确认尚未完成的“我来处理”任务。');
      if (this.options.facts.runs.list(taskId).length) invalid('任务已有后台执行记录，不能用个人完成确认绕过执行核对。');
      if (this.pendingRequest(taskId)) invalid('请先处理待处理请求。');
      if (task.dependencyIds.some((id) => !satisfiesTaskDependency(this.get(id).status))) invalid('前置任务尚未满足条件。');
      return { ...task, status: 'done', completedAt: this.now(), reason: '你已确认完成。', nextStep: '查看任务记录。' };
    }, origin);
  }

  /** 从待办移除任务，保留运行、会话、成果与命令历史的稳定引用。 */
  remove(taskId: string, input: DeleteTask, origin: WorkbenchChangeOrigin = UNKNOWN_CHANGE_ORIGIN): TaskReceipt {
    if (!Check(DeleteTaskSchema, input)) invalid('删除任务参数无效。');
    return this.transition(taskId, {
      commandId: input.commandId, revision: input.revision,
      key: fingerprint({ kind: 'delete', taskId, ...input }), kind: 'deleted',
      summary: '已从待办删除任务，会话与成果保留。',
    }, (task) => {
      const exempt = task.status === 'cancelled' ? task.forceCancellation?.runId : undefined;
      if (!exempt && this.executionOwner(taskId)) invalid('由父任务会话统一执行，不能删除。');
      if (!['idle', 'paused', 'failed', 'done', 'cancelled'].includes(task.status)) invalid('请先取消任务并等待执行停止，再删除。');
      const runs = this.options.facts.runs.list(taskId);
      if (this.options.facts.runs.active().some(run => run.taskId === taskId && run.runId !== exempt) || runs.some(run => run.runId !== exempt && (!run.stopConfirmed || run.pendingToolIds.length || run.nativePendingIds?.length))) {
        throw new TaskServiceError('TASK_CONFLICT', '执行停止尚未确认，请等待停止确认后再删除。');
      }
      if (this.pendingRequest(taskId)) invalid('请先取消任务，使待处理请求失效后再删除。');
      if (this.options.facts.tasks.list({ parentTaskId: taskId, limit: 1 }).total || this.options.facts.tasks.list({ dependencyId: taskId, limit: 1 }).total) {
        invalid('此任务仍有子任务或被其他任务依赖，请先解除关联。');
      }
      return { ...task, deletedAt: this.now() };
    }, origin);
  }

  groups(projectId?: string | null): TaskGroup[] {
    if (projectId) (this.options.requireHistoricalProject ?? this.options.requireProject)(projectId);
    return this.options.facts.tasks.groups(projectId);
  }

  createGroup(input: CreateTaskGroup, origin: WorkbenchChangeOrigin = UNKNOWN_CHANGE_ORIGIN): TaskGroup {
    if (!Check(CreateTaskGroupSchema, input) || !input.title.trim()) invalid('分组参数无效。');
    const fields = { title: input.title.trim(), projectId: input.projectId ?? null };
    const key = fingerprint({ kind: 'create-group', ...fields });
    let changed = false;
    const group = this.options.facts.transaction(() => {
      const replay = this.replay<TaskGroup>(input.commandId, key);
      if (replay) return replay;
      if (fields.projectId) this.options.requireProject(fields.projectId);
      const group = { groupId: this.newId(), ...fields, createdAt: this.now() };
      this.options.facts.tasks.saveGroup(group);
      this.options.facts.tasks.saveCommand({ commandId: input.commandId, fingerprint: key, result: group });
      changed = true;
      return group;
    });
    if (changed) this.options.events?.publish({ type: 'task-group.changed', origin, group });
    return group;
  }

  private replay<T extends Task | TaskGroup>(commandId: string, key: string): T | null {
    const record = this.options.facts.tasks.command(commandId);
    if (!record) return null;
    if (record.fingerprint !== key) throw new TaskServiceError('COMMAND_ID_CONFLICT', '同一个命令 ID 不能用于不同操作。');
    return record.result as T;
  }
  checkCommand(commandId: string, key: string): void { this.replay(commandId, key); }

  /**
   * 人工门禁：待处理人工请求会阻止任务继续、完成或删除。
   * 只读持久事实，不依赖其他服务的后置接线，因此不会因装配遗漏而默认放行。
   */
  pendingRequest(taskId: string, except?: string): boolean {
    return this.options.facts.requests.list(taskId).some((request) => request.status === 'pending' && request.requestId !== except);
  }
  commandRecorded(commandId: string): boolean { return this.options.facts.tasks.command(commandId) !== null; }
  /** 事务提交之后：先通知界面，再执行必需的业务协作。 */
  private committed(task: Task, origin: WorkbenchChangeOrigin): void {
    this.options.events?.publish({ type: 'task.changed', origin, task });
    try { this.options.afterCommit(task); }
    catch (error) { console.error('任务提交后的业务协作失败，已提交的事实保留。', { taskId: task.taskId, error }); }
  }

  /** 在任务事实事务内执行 operation；需要一起提交的写入只通过参数中的仓储完成。 */
  facts<T>(operation: (facts: TaskFacts) => T): T { return this.options.facts.transaction(operation); }

  /**
   * 仅供服务端用例提交状态事实；HTTP 和模型均不能自行传入状态补丁。
   * change 在任务事实事务内执行，需要与任务一起提交的运行、请求或成果写入只通过参数 facts 完成。
   */
  transition(taskId: string, command: { commandId: string; revision?: number; key: string; kind: string; summary: string }, change: TaskChange, origin: WorkbenchChangeOrigin = UNKNOWN_CHANGE_ORIGIN): TaskReceipt {
    let changed = false;
    const related: Task[] = [];
    const task = this.options.facts.transaction((facts) => {
      const replay = this.replay<Task>(command.commandId, command.key);
      if (replay) return replay;
      const current = this.get(taskId);
      if (command.revision !== undefined && current.revision !== command.revision) throw new TaskServiceError('TASK_CONFLICT', '任务已变化，请读取最新版本后重试。');
      this.requireExecutionProject(current);
      const next = change({ ...current }, facts, related);
      if (!Check(TaskSchema, next)) invalid('任务状态事实不符合契约。');
      changed = fingerprint(next) !== fingerprint(current);
      if (changed) {
        next.revision = current.revision + 1;
        next.updatedAt = this.now();
        this.options.facts.tasks.save(next, current.revision);
        this.record(command.commandId, command.key, next, command.kind, command.summary);
      } else this.options.facts.tasks.saveCommand({ commandId: command.commandId, fingerprint: command.key, result: current });
      return changed ? next : current;
    });
    if (changed) this.committed(task, origin);
    this.publishExecutionChildren(related, origin);
    return { commandId: command.commandId, task };
  }

  /** 父任务决策与子任务状态写入同一事务，提交后再发布子任务事件。 */
  saveDecisionChild(facts: TaskFacts, previous: Task, change: Partial<Task>, decisionId: string, kind: 'group-review' | 'cascade-cancel'): Task {
    const task = { ...previous, ...change, revision: previous.revision + 1, updatedAt: this.now() };
    facts.tasks.save(task, previous.revision);
    this.record(`${kind}:${createHash('sha256').update(fingerprint([decisionId, task.taskId])).digest('hex')}`, decisionId, task, kind, task.reason);
    return task;
  }

  private record(commandId: string, key: string, task: Task, kind: string, summary: string): void {
    this.options.facts.tasks.appendEvent({ taskId: task.taskId, commandId, revision: task.revision, kind, summary, occurredAt: task.updatedAt });
    this.options.facts.tasks.saveCommand({ commandId, fingerprint: key, result: task });
  }

  private requireGroup(groupId: string): TaskGroup {
    const group = this.options.facts.tasks.group(groupId);
    if (!group) throw new TaskServiceError('NOT_FOUND', '任务分组不存在。');
    return group;
  }

  private resolveCreateAgent(input: Pick<CreateTask, 'agentId' | 'parentTaskId'>): string {
    if (input.agentId !== undefined) return input.agentId;
    if (input.parentTaskId) {
      const parentAgentId = this.get(input.parentTaskId).agentId ?? DEFAULT_AGENT_ID;
      try {
        this.options.requireAgent?.(parentAgentId);
        return parentAgentId;
      } catch (error) {
        if (!(error instanceof TaskServiceError) || (error.code !== 'NOT_FOUND' && error.code !== 'INVALID_REQUEST')) throw error;
      }
    }
    return this.options.defaultAgentId?.() ?? DEFAULT_AGENT_ID;
  }

  requireExecutionProject(task: Task): void {
    if (task.projectId) this.options.requireProject(task.projectId);
  }

  private validate(task: Task): void {
    if (task.skill) this.options.validateSkill?.(task.skill,task.projectId);
    if (!task.title || !task.goal) invalid('任务标题和目标不能为空。');
    this.requireExecutionProject(task);
    if (task.groupId && this.requireGroup(task.groupId).projectId !== task.projectId) invalid('分组和任务必须属于同一个项目范围。');
    const sameScope = (id: string) => {
      const related = this.get(id);
      if (related.projectId !== task.projectId) invalid('父子和依赖关系不能跨项目范围。');
      return related;
    };
    const ancestors = new Set([task.taskId]);
    let parent = task.parentTaskId;
    while (parent) {
      if (ancestors.has(parent)) invalid('父子关系不能形成循环。');
      ancestors.add(parent);
      parent = sameScope(parent).parentTaskId;
    }
    const visited = new Set<string>();
    const stack = [...task.dependencyIds];
    while (stack.length) {
      const id = stack.pop()!;
      if (id === task.taskId) invalid('任务不能依赖自身或形成循环依赖。');
      if (visited.has(id)) continue;
      visited.add(id);
      stack.push(...sameScope(id).dependencyIds);
    }
    // 换项目时也核对指向本任务的关系，避免留下跨范围的反向引用。
    for (const query of [{ parentTaskId: task.taskId }, { dependencyId: task.taskId }]) {
      let offset = 0;
      do {
        const page = this.options.facts.tasks.list({ ...query, offset, limit: 100 });
        if (page.tasks.some((related) => related.projectId !== task.projectId)) invalid('仍有关联任务处于原范围，不能单独更换项目。');
        if (page.nextOffset === null) break;
        offset = page.nextOffset;
      } while (true);
    }
  }
}
