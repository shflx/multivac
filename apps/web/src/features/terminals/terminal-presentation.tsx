import { CircleAlert, Command, LoaderCircle, SquareTerminal, type LucideIcon } from 'lucide-react';
import { terminalIsActive, type ProjectTerminal, type TerminalAgentActivity, type TerminalExit, type TerminalPreset } from '@multivac/contracts';
import { joinCommandLine } from './command-line.js';

export const PRESET_LABELS: Record<TerminalPreset['kind'], string> = {
  blank: '空白终端', claude: 'Claude Code', codex: 'Codex', antigravity: 'Antigravity', custom: '自定义命令',
};

const EXIT_REASONS: Record<TerminalExit['reason'], string> = {
  'process-exit': '程序退出', 'user-ended': '用户结束', 'project-removed': '项目已移除', 'directory-removed': '目录已移除',
  'service-shutdown': '服务已退出', 'multivac-restarted': 'Multivac 重启', 'spawn-failed': '启动失败',
};

const AGENT_MARKS = { claude: 'CC', codex: 'Cx', antigravity: 'Ag' } as const;

/** 终端标识：图标取自启动预设，不随前台程序变化。 */
export function TerminalBadge({ preset }: { preset: TerminalPreset }) {
  return (
    <span className={`terminal-badge ${preset.kind}`} aria-hidden="true">
      {preset.kind === 'blank' ? <SquareTerminal /> : preset.kind === 'custom' ? <Command /> : AGENT_MARKS[preset.kind]}
    </span>
  );
}

const ACTIVE_ACTIVITY_LABELS: Record<'processing' | 'waiting', string> = {
  processing: '处理中', waiting: '等待你操作',
};

const ACTIVE_ACTIVITY_ICONS: Record<'processing' | 'waiting', LucideIcon> = {
  processing: LoaderCircle,
  waiting: CircleAlert,
};

/** coding agent 终端活动状态：仅在活动中（处理中、等待操作）以图标呈现；空闲与未知不占视觉空间，刚完成未查看由未读圆点提示。 */
export function TerminalActivityBadge({ activity }: { activity: TerminalAgentActivity | undefined }) {
  if (activity !== 'processing' && activity !== 'waiting') return null;
  const Icon = ACTIVE_ACTIVITY_ICONS[activity];
  const label = ACTIVE_ACTIVITY_LABELS[activity];
  return (
    <span className="terminal-activity" data-activity={activity} role="img" aria-label={label} title={label}>
      <Icon aria-hidden="true" />
    </span>
  );
}

/** coding agent 终端名称后的小标识；其他终端不显示。 */
export function AgentMark({ preset }: { preset: TerminalPreset }) {
  if (preset.kind === 'blank' || preset.kind === 'custom') return null;
  return <span className={`agent-mark ${preset.kind}`} title={PRESET_LABELS[preset.kind]} aria-label={PRESET_LABELS[preset.kind]}>{AGENT_MARKS[preset.kind]}</span>;
}

/** 启动命令的可读形式。 */
export function presetCommand(preset: TerminalPreset): string {
  if (preset.kind === 'blank') return '登录 shell';
  if (preset.kind === 'custom') return joinCommandLine([preset.executable, ...preset.argv]);
  return joinCommandLine([preset.kind === 'antigravity' ? 'agy' : preset.kind, ...preset.argv]);
}

/** 结束原因与退出状态：信号结束不显示为成功。 */
export function exitText(exit: TerminalExit): string {
  const status = exit.signal !== null ? `信号 ${exit.signal}` : exit.code !== null ? `退出码 ${exit.code}` : '';
  return [EXIT_REASONS[exit.reason], status].filter(Boolean).join(' · ');
}

/**
 * 侧栏需要留意的终端状态说明：结束中、停止未确认、被信号终止或非零退出。
 * 侧栏只以圆点呈现，说明文字放在提示与无障碍名称中；运行中与正常结束返回空，由行样式表达。
 */
export function railStatus(terminal: ProjectTerminal): string {
  if (terminal.status === 'stop-unconfirmed') return '未确认';
  if (terminal.status === 'stopping') return '结束中';
  if (terminalIsActive(terminal.status)) return '';
  const exit = terminal.lastExit;
  if (exit?.signal != null) return `信号 ${exit.signal}`;
  return exit?.reason === 'process-exit' && exit.code !== null && exit.code !== 0 ? `已退出 ${exit.code}` : '';
}

/** 标题下的状态说明。 */
export function statusText(terminal: ProjectTerminal): string {
  if (terminal.closedAt) return '已关闭';
  if (terminal.status === 'stop-unconfirmed') return '结束未确认';
  if (terminal.status === 'stopping') return '正在结束';
  if (terminal.status === 'starting') return '正在启动';
  if (terminalIsActive(terminal.status)) return '运行中';
  return terminal.lastExit ? exitText(terminal.lastExit) : '已结束';
}

/** 目录的末级名称，完整路径放在提示里。 */
export function directoryName(path: string): string {
  return path.replace(/\/+$/u, '').split('/').at(-1) || path;
}
