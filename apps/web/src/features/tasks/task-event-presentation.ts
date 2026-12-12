import type { TaskEvent, TaskStatus } from '@multivac/contracts';

/** 执行过程中的技术记录：服务于恢复与审计，不作为进展展示。 */
const HIDDEN_KINDS = new Set(['progress-resumed', 'assistant.tool.ended', 'progress-observation', 'preparing', 'prepared', 'dispatching', 'settled']);
/** 值得展示的执行节点，历史记录里只存了内部事件名，按类型给出可读说法。 */
const RUN_LABELS: Record<string, string> = {
  started: '开始执行', 'execution-ended': '本轮执行结束',
  'request-timeout': '执行请求超时，等待核对', 'stop-unknown': '停止结果尚未确认，等待核对', 'finalization-failed': '执行收尾失败，等待核对',
};
/** 旧记录中的属性名仍是字段名，展示时换成界面名称。 */
const FIELD_LABELS: Record<string, string> = {
  title: '标题', goal: '目标', scope: '范围', priority: '优先级', projectId: '项目', groupId: '分组',
  parentTaskId: '父任务', dependencyIds: '前置任务', acceptance: '验收', acceptanceMode: '验收方式',
  acceptanceCriteria: '验收标准', humanOnly: '处理方', agentId: '执行智能体', budget: '执行额度', skill: '技能',
};
/** 任务事实中的状态与展示文字。 */
export const TASK_STATUS_LABELS: Record<TaskStatus, string> = {
  idle: '未开始', queued: '排队中', running: '执行中', waiting: '阻塞', review: '审核中',
  paused: '已暂停', done: '已完成', cancelled: '已取消', failed: '执行失败', recovery: '恢复待确认',
};
const ATTENTION_KINDS = new Set(['artifact-error', 'budget', 'request-timeout', 'stop-unknown', 'finalization-failed', 'recovery']);
const MILESTONE_KINDS = new Set(['request', 'decision', 'artifact', 'artifact-ready', 'verified', 'completion-report', 'human-completion', 'start', 'resume', 'cancel']);

export type TaskEventTone = 'milestone' | 'attention' | 'plain';
export interface PresentedTaskEvent { id: number; text: string; occurredAt: string; tone: TaskEventTone; count: number }

/** 把一条事件改写成用户能读懂的一句话；返回 null 表示不展示。 */
function describe(event: TaskEvent): string | null {
  if (HIDDEN_KINDS.has(event.kind)) return null;
  if (RUN_LABELS[event.kind]) return RUN_LABELS[event.kind]!;
  // 未知的执行记录同样只有内部名称，不展示。
  if (event.summary.startsWith('运行记录：')) return null;
  // 完成说明全文在详情的完成说明区块中，时间线只记录发生了提交。
  if (event.kind === 'completion-report') return '工作会话提交了完成说明';
  if (event.kind === 'updated') {
    const fields = /^任务属性已更新：(.+)。$/.exec(event.summary)?.[1];
    return fields ? `修改了${fields.split('、').map((field) => FIELD_LABELS[field] ?? field).join('、')}` : event.summary;
  }
  return event.summary
    // 旧记录带有内部状态码，对用户没有意义。
    .replace(/；当前 ([a-z-]+)。$/, (_, status: string) => Object.hasOwn(TASK_STATUS_LABELS, status) ? `；前置任务目前${TASK_STATUS_LABELS[status as TaskStatus]}。` : '。')
    // 受理类记录是系统口吻，改成动作本身。
    .replace(/^已补充执行额度，受理任务继续请求。$/, '补充执行额度并继续任务')
    .replace(/^已受理任务(启动|暂停|继续|取消)请求。$/, '$1任务')
    .replace(/^用户已回应人工请求。$/, '已回应请求');
}

/** 过滤技术记录、改写文案，默认合并相邻的重复记录；穿插其他节点时保留单条记录。输入与输出都按时间倒序。 */
export function presentTaskEvents(events: readonly TaskEvent[], mode: 'collapse' | 'individual' = 'collapse'): PresentedTaskEvent[] {
  const result: PresentedTaskEvent[] = [];
  for (const event of events) {
    const text = describe(event);
    if (!text) continue;
    const previous = result[result.length - 1];
    if (mode === 'collapse' && previous?.text === text) { previous.count += 1; continue; }
    const tone = ATTENTION_KINDS.has(event.kind) ? 'attention' : MILESTONE_KINDS.has(event.kind) ? 'milestone' : 'plain';
    result.push({ id: event.eventId, text, occurredAt: event.occurredAt, tone, count: 1 });
  }
  return result;
}

/** 当天只显示时刻，其余显示月日与时刻。 */
export function formatEventTime(value: string, now = new Date()): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '时间未知';
  const time = date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
  return date.toDateString() === now.toDateString() ? time : `${date.getMonth() + 1}月${date.getDate()}日 ${time}`;
}
