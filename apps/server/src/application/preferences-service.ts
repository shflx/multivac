import {
  DEFAULT_AGENT_ID,
  DEFAULT_PREFERENCES,
  DEFAULT_RECENT_DAYS,
  DEFAULT_TASK_BUDGET,
  DEFAULT_WORK_TURN_MILLIS, DEFAULT_WORK_TURN_OUTPUT_BYTES,
  WorkTurnMillisSchema, WorkTurnOutputBytesSchema,
  DefaultTaskAgentIdSchema,
  RECENT_DAY_OPTIONS,
  SessionSummaryModelProfileIdSchema,
  TaskBudgetMillisSchema,
  TerminalCommandPresetsSchema,
  type SessionSummaryModelProfileId,
  type TerminalCommandPresets,
  TempRetentionDaysSchema,
  type Preferences,
  type TaskBudget,
  type TempRetentionDays,
  type UpdatePreferences,
} from '@multivac/contracts';
import { checkSchema as Check } from '../modules/validation.js';
import { AgentServiceError } from './agent-service.js';

/** 偏好的持久化：按键保存 JSON 值。 */
export interface PreferenceRepository {
  get(key: string): unknown;
  set(key: string, value: unknown): void;
  /** 删除全部偏好（回到默认值），仅供 Fake E2E 在用例之间恢复初始状态。 */
  clearForTest(): void;
}

const TEMP_RETENTION_KEY = 'tempRetentionDays';
const TASK_BUDGET_MILLIS_KEY = 'taskBudgetMillis';
const EXECUTION_DIAGNOSTICS_KEY = 'executionDiagnosticsEnabled';
const DAILY_QUOTE_KEY = 'showDailyQuote';
const TOOL_REVIEW_MODEL_KEY = 'toolReviewModelProfileId';

// 在途审核不会跨重启恢复；同一仓储上的偏好写入共享版本，不依赖时间戳精度。
const reviewModelRevisions = new WeakMap<PreferenceRepository, number>();
export function toolReviewModelRevision(repository: PreferenceRepository): number {
  return reviewModelRevisions.get(repository) ?? 0;
}

const SESSION_SUMMARY_MODEL_KEY = 'sessionSummaryModelProfileId';
const DEFAULT_TASK_AGENT_KEY = 'defaultTaskAgentId';
const TERMINAL_PRESETS_KEY = 'terminalCommandPresets';

/**
 * 偏好：对所有项目与默认工作区生效的全局规则，保存在服务端，改完即生效。
 * 存储中缺失或无法识别的值按默认值处理（临时目录保留 30 天，任务执行时长 6 小时）。
 */
export class PreferencesService {
  private readonly listeners = new Set<(preferences: Preferences) => void>();

  constructor(private readonly repository: PreferenceRepository, private readonly requireTaskAgent?: (id: string) => void) {}

  get(): Preferences {
    const days = this.repository.get('recentDays');
    return {
      tempRetentionDays: this.tempRetentionDays(),
      recentDays: RECENT_DAY_OPTIONS.find((value) => value === days) ?? DEFAULT_RECENT_DAYS,
      ...this.workTurnBudget(),
      taskBudgetMillis: this.taskBudgetMillis(),
      executionDiagnosticsEnabled: this.executionDiagnosticsEnabled(),
      showDailyQuote: this.showDailyQuote(),
      sessionSummaryModelProfileId: this.sessionSummaryModelProfileId(),
      toolReviewModelProfileId: this.toolReviewModelProfileId(),
      defaultTaskAgentId: this.defaultTaskAgentId(),
      terminalCommandPresets: this.terminalCommandPresets(),
    };
  }

  tempRetentionDays(): TempRetentionDays {
    const stored = this.repository.get(TEMP_RETENTION_KEY);
    return Check(TempRetentionDaysSchema, stored) ? stored : DEFAULT_PREFERENCES.tempRetentionDays;
  }

  executionDiagnosticsEnabled(): boolean {
    const stored = this.repository.get(EXECUTION_DIAGNOSTICS_KEY);
    return typeof stored === 'boolean' ? stored : DEFAULT_PREFERENCES.executionDiagnosticsEnabled!;
  }

  showDailyQuote(): boolean {
    const stored = this.repository.get(DAILY_QUOTE_KEY);
    return typeof stored === 'boolean' ? stored : DEFAULT_PREFERENCES.showDailyQuote!;
  }

  toolReviewModelProfileId(): string | null {
    const value = this.repository.get(TOOL_REVIEW_MODEL_KEY);
    return Check(SessionSummaryModelProfileIdSchema, value) ? value : null;
  }

  /** 会话进展摘要所用的模型配置 ID；未配置或损坏时回退为 null（跟随当前会话模型）。 */
  sessionSummaryModelProfileId(): SessionSummaryModelProfileId {
    const stored = this.repository.get(SESSION_SUMMARY_MODEL_KEY);
    return Check(SessionSummaryModelProfileIdSchema, stored)
      ? stored
      : DEFAULT_PREFERENCES.sessionSummaryModelProfileId!;
  }

  defaultTaskAgentId(): string | null {
    const stored = this.repository.get(DEFAULT_TASK_AGENT_KEY);
    if (!Check(DefaultTaskAgentIdSchema, stored) || stored === null || stored === DEFAULT_AGENT_ID || !this.requireTaskAgent) return null;
    try {
      this.requireTaskAgent(stored);
      return stored;
    } catch (error) {
      if (error instanceof AgentServiceError && (error.code === 'NOT_FOUND' || error.code === 'INVALID_REQUEST')) return null;
      throw error;
    }
  }

  /** 与智能体删除同事务写入，提交后再通知偏好订阅者。 */
  clearDefaultTaskAgent(agentId: string): boolean {
    if (this.repository.get(DEFAULT_TASK_AGENT_KEY) !== agentId) return false;
    this.repository.set(DEFAULT_TASK_AGENT_KEY, null);
    return true;
  }

  terminalCommandPresets(): TerminalCommandPresets {
    const stored = this.repository.get(TERMINAL_PRESETS_KEY);
    return Check(TerminalCommandPresetsSchema, stored) ? stored : [];
  }

  workTurnBudget() {
    const millis = this.repository.get('workTurnMillis');
    const bytes = this.repository.get('workTurnOutputBytes');
    return {
      workTurnMillis: Check(WorkTurnMillisSchema, millis) ? millis : DEFAULT_WORK_TURN_MILLIS,
      workTurnOutputBytes: Check(WorkTurnOutputBytesSchema, bytes) ? bytes : DEFAULT_WORK_TURN_OUTPUT_BYTES,
    };
  }

  /** 新建任务与用户主动继续时使用的任务树共享执行时长上限。 */
  taskBudgetMillis(): number {
    const stored = this.repository.get(TASK_BUDGET_MILLIS_KEY);
    return Check(TaskBudgetMillisSchema, stored) ? stored : DEFAULT_PREFERENCES.taskBudgetMillis!;
  }

  /**
   * 新建任务与用户主动继续时的默认额度：时长跟随偏好，次数与输出字节沿用固定默认值。
   * 修改偏好本身不改变已有任务的额度，主动继续时才采用新值。
   */
  defaultTaskBudget(): TaskBudget {
    return { ...DEFAULT_TASK_BUDGET, maxMillis: this.taskBudgetMillis() };
  }

  /** 只改给出的字段；保存后通知订阅者（如按新的保留时长补做一次到期检查）。 */
  update(patch: UpdatePreferences): Preferences {
    if (patch.terminalCommandPresets !== undefined) {
      if (!Check(TerminalCommandPresetsSchema, patch.terminalCommandPresets)) throw new Error('自定义终端命令预设无效。');
      const ids = patch.terminalCommandPresets.map(preset => preset.presetId);
      if (new Set(ids).size !== ids.length) throw new Error('自定义终端命令预设的 ID 不能重复。');
    }
    const defaultAgentId = patch.defaultTaskAgentId;
    if (defaultAgentId !== undefined && defaultAgentId !== null) {
      if (!Check(DefaultTaskAgentIdSchema, defaultAgentId) || !this.requireTaskAgent) throw new AgentServiceError('INVALID_REQUEST', '新建任务的默认执行智能体无效。');
      this.requireTaskAgent(defaultAgentId);
    }
    if (defaultAgentId !== undefined) this.repository.set(DEFAULT_TASK_AGENT_KEY, defaultAgentId === DEFAULT_AGENT_ID ? null : defaultAgentId);
    if (patch.tempRetentionDays !== undefined) this.repository.set(TEMP_RETENTION_KEY, patch.tempRetentionDays);
    if (patch.recentDays !== undefined) this.repository.set('recentDays', patch.recentDays);
    if (patch.workTurnMillis !== undefined) this.repository.set('workTurnMillis', patch.workTurnMillis);
    if (patch.workTurnOutputBytes !== undefined) this.repository.set('workTurnOutputBytes', patch.workTurnOutputBytes);
    if (patch.taskBudgetMillis !== undefined) this.repository.set(TASK_BUDGET_MILLIS_KEY, patch.taskBudgetMillis);
    if (patch.executionDiagnosticsEnabled !== undefined) this.repository.set(EXECUTION_DIAGNOSTICS_KEY, patch.executionDiagnosticsEnabled);
    if (patch.showDailyQuote !== undefined) this.repository.set(DAILY_QUOTE_KEY, patch.showDailyQuote);
    if (patch.toolReviewModelProfileId !== undefined && patch.toolReviewModelProfileId !== this.toolReviewModelProfileId()) {
      this.repository.set(TOOL_REVIEW_MODEL_KEY, patch.toolReviewModelProfileId);
      reviewModelRevisions.set(this.repository, toolReviewModelRevision(this.repository) + 1);
    }
    if (patch.sessionSummaryModelProfileId !== undefined) this.repository.set(SESSION_SUMMARY_MODEL_KEY, patch.sessionSummaryModelProfileId);
    if (patch.terminalCommandPresets !== undefined) this.repository.set(TERMINAL_PRESETS_KEY, patch.terminalCommandPresets);
    return this.notifyChanged();
  }

  notifyChanged(): Preferences {
    const preferences = this.get();
    for (const listener of this.listeners) listener(preferences);
    return preferences;
  }

  onChanged(listener: (preferences: Preferences) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  resetForTest(): void {
    this.repository.clearForTest();
    this.notifyChanged();
  }
}
