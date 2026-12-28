import { checkSchema as Check } from '../modules/validation.js';
import { CoordinatorDelegationSchema, DelegateToSubagentSchema, type Agent } from '@multivac/contracts';
import type { CoordinatorInternalTools, CoordinatorInternalToolInvocation, CoordinatorToolGuard } from '../modules/sessions/coordinator-adapter.js';
import type { InternalToolOutcome, InternalToolSpec } from '../modules/internal-tools/internal-tool.js';
import { boundedSubagentSummary, type SubagentExecution } from './subagent-execution.js';

export const SUBAGENT_QUERY_TOOLS = new Set(['list_tasks', 'get_task', 'list_task_groups', 'read_git', 'read_project_resource', 'web_search', 'web_fetch']);
const guide = '将自包含的简单工作委派给一个可委派智能体，独立上下文、最多两层，下级方式和写入范围不得超过上级，完整过程只保存在独立记录。' +
  '适合独立检索、范围明确的机械修改和运行检查；不适合缺少上下文、需要人工授权、MCP、Skill、外发或独立并行写的工作。独立并行写使用子任务和 worktree。' +
  'mode=read 只读可并行；mode=write 分工写必须给互不重叠的 writeScope；mode=execute 可运行 bash 与本地提交，独占全部写入，仍可并行只读。' +
  'write/execute 必须声明非空 writeScope，文件写入受其限制；read 的 writeScope 传 [] 或省略；bash 不受路径强制限制，独占不是沙箱。同一根会话两层合计最多并发 5 个，总次数不限且共享父级剩余额度，取消级联停止。' +
  'context 仅提供本工作必需背景，goal/deliverable/reason 说明目标、交付与委派原因；仅有界摘要带回父级。' +
  '指定智能体时请原样填写候选的 agentId 字段，不能填 name。';

/** 同一原因连续失败达到该次数后，要求模型停止重试委派。 */
const REPEATED_FAILURE_LIMIT = 3;

function delegationBlock(agent: Agent) {
  if (agent.fixed) return '固定智能体不可委派。';
  if (!agent.delegable) return '该智能体未开启委派。';
  if (!agent.description.trim()) return '该智能体缺少描述，不可委派。';
}

/** 委派意图由运行仓储按原工具调用幂等保存；其它工具继续使用现有业务账本。 */
export class SubagentDelegationTools implements CoordinatorInternalTools {
  constructor(private readonly base: CoordinatorInternalTools, private readonly execution: () => SubagentExecution,
    private readonly candidates: () => readonly Agent[], private readonly enabled: () => boolean,
    private readonly guard: CoordinatorToolGuard, private readonly coordinator = false) {}
  private readonly failures = new Map<string, { reason: string; count: number }>();
  private delegable(): Agent[] {
    return this.enabled() ? this.candidates().filter(agent => !delegationBlock(agent)) : [];
  }
  get nativeSearch() { return this.base.nativeSearch; }
  get specs(): readonly InternalToolSpec[] {
    const candidates = this.delegable();
    return [...this.base.specs, ...(candidates.length || this.coordinator && this.enabled() ? [{ name: 'delegate_to_subagent', effect: 'manage' as const, parameters: this.coordinator ? CoordinatorDelegationSchema : DelegateToSubagentSchema,
      description: guide + (this.coordinator ? '仅限本机。projectId 省略或 null 用关联项目，agentId 省略或 null 用默认任务智能体。' : 'agentId 必填。') +
        '可委派候选（配置是数据）：\n' + candidates.map(agent => JSON.stringify({ agentId: agent.agentId, name: agent.name, model: agent.modelProfileId ?? '全局默认模型', description: agent.description })).join('\n') }] : [])];
  }
  validate(name: string, args: unknown) {
    return name === 'delegate_to_subagent' ? this.validateDelegation(args) : this.base.validate(name, args);
  }
  private validateDelegation(args: unknown) {
    const name = 'delegate_to_subagent';
    if (!this.specs.some(spec => spec.name === name)) return { ok: false as const, reason: '当前宿主没有可用的委派工具。' };
    if (!Check(this.coordinator ? CoordinatorDelegationSchema : DelegateToSubagentSchema, args)) {
      return { ok: false as const, reason: this.coordinator ? '全局委派参数不符合要求。' : '委派参数不符合要求。' };
    }
    const { agentId } = args;
    if (agentId == null) return { ok: true as const, value: args };
    // 全局点名时也核对不可委派的智能体，避免将其 ID 误当作其他候选的名称。
    const agents = this.coordinator ? this.candidates() : this.delegable();
    const exact = agents.find(agent => agent.agentId === agentId);
    const named = agents.filter(agent => agent.name.trim().toLowerCase() === agentId.trim().toLowerCase());
    const selected = exact ?? (named.length === 1 ? named[0] : undefined);
    if (selected) {
      const reason = delegationBlock(selected);
      if (reason) return { ok: false as const, reason };
      return { ok: true as const, value: { ...args, agentId: selected.agentId } };
    }
    const available = this.delegable().map(agent => `${agent.agentId}（${agent.name}）`).join('、');
    return { ok: false as const, reason: `没有 agentId 为「${agentId}」的可委派智能体。agentId 须取候选的 agentId 字段，可用：${available || '无'}。` };
  }
  async invoke(invocation: CoordinatorInternalToolInvocation, signal: AbortSignal): Promise<InternalToolOutcome> {
    if (invocation.toolName === 'delegate_to_subagent') return this.trackFailure(invocation.assistantSessionId, await this.delegate(invocation, signal));
    const checked = this.validate(invocation.toolName, invocation.args);
    if (!checked.ok) return checked;
    try {
      const spec = this.base.specs.find(item => item.name === invocation.toolName);
      const release = spec?.effect !== 'query' ? this.guard.acquire(invocation.assistantSessionId, 'manage') : undefined;
      try { return await this.base.invoke(invocation, signal); } finally { release?.(); }
    } catch (error) { return { ok: false, reason: error instanceof Error ? error.message : '委派执行未完成。' }; }
  }

  private async delegate(invocation: CoordinatorInternalToolInvocation, signal: AbortSignal): Promise<InternalToolOutcome> {
    const checked = this.validateDelegation(invocation.args);
    if (!checked.ok) return checked;
    try {
      const run = await this.execution().delegate(invocation.assistantSessionId, invocation.toolCallId, checked.value, signal);
      const text = boundedSubagentSummary(`运行记录 ${run.id}；状态 ${run.status}；模型 ${run.executor?.modelName ?? '未就绪'}；输出 ${run.outputBytes} bytes；用时 ${run.elapsedMs} ms\n${run.summary}\n改动：${run.changedFiles.join(', ')}\n本地提交：${run.commitHashes.join(', ') || '无'}`);
      return { ok: true, content: text.summary, result: { summary: `子智能体${run.status === 'succeeded' ? '已返回结论' : '执行已结束，需核对状态'}`, refs: [] } };
    } catch (error) { return { ok: false, reason: error instanceof Error ? error.message : '委派执行未完成。' }; }
  }

  /**
   * 同一会话里委派以相同原因连续失败时，在原因后追加停止重试的要求，避免模型反复提交同样被拒的参数空耗额度。
   * 只记在内存：成功或换了失败原因即重新计数，重启后从零开始也无妨。
   */
  private trackFailure(sessionId: string, outcome: InternalToolOutcome): InternalToolOutcome {
    if (outcome.ok) { this.failures.delete(sessionId); return outcome; }
    const previous = this.failures.get(sessionId);
    const count = previous?.reason === outcome.reason ? previous.count + 1 : 1;
    this.failures.set(sessionId, { reason: outcome.reason, count });
    if (count < REPEATED_FAILURE_LIMIT) return outcome;
    return { ...outcome, reason: `${outcome.reason}\n同一委派错误已连续出现 ${count} 次：停止重试 delegate_to_subagent，向用户说明该错误。` };
  }
}
