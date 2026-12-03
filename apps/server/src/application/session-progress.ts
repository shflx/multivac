import { setTimeout as delay } from 'node:timers/promises';
import {
  normalizeSessionProgressHint,
  type AssistantPublicEvent,
  type CoordinatorModelConfig,
} from '@multivac/contracts';
import type { CoordinatorHistorySnapshot } from '../modules/sessions/coordinator-adapter.js';
import type { AssistantCommandRepository } from '../modules/sessions/assistant-turn.js';

interface ProgressCache {
  getProgress?(sessionId: string): string | undefined;
  beginProgress(sessionId: string, commandId: string, hint: string): void;
  updateProgress(sessionId: string, commandId: string, hint: string): boolean;
}

interface ProgressOptions {
  cache: ProgressCache;
  commands: Pick<AssistantCommandRepository, 'getPromptAnchor'>;
  readHistory: (sessionId: string) => CoordinatorHistorySnapshot | undefined;
  changed: (sessionId: string) => void;
  /** 按当前偏好解析会话摘要模型；未配置或模型不可用时返回 null，由调用方回退到当前会话模型。 */
  resolveSummaryModel?: () => Promise<CoordinatorModelConfig | null>;
  summarize?: (sessionId: string, historyId: string, model: CoordinatorModelConfig, text: string, signal: AbortSignal) => Promise<string>;
  now?: () => number;
}

interface ProgressTurn {
  commandId: string;
  goal: string;
  model?: CoordinatorModelConfig;
  latestEntryId?: string;
  nextPreviewAt: number;
  pending?: AbortController;
  ended: boolean;
}

const PREVIEW_INTERVAL_MS = 20_000;
const SUMMARY_DEADLINE_MS = 12_000;
const SUMMARY_INPUT_MAX_LENGTH = 600;
const RECENT_CONTEXT_MESSAGES = 6;
const RECENT_CONTEXT_ITEM_MAX_LENGTH = 200;

export function sessionProgressLine(text: string): string {
  return normalizeSessionProgressHint(text);
}

/**
 * 构造会话摘要模型解析器：
 * - 偏好未配置时返回 null（调用方回退到当前会话模型）；
 * - 偏好已配置且模型可用时返回完整受控配置，并强制 thinkingLevel 为 off；
 * - 模型已被删除、配置无效或凭据缺失时安全返回 null，不阻断摘要与主对话。
 */
export function createSessionSummaryModelResolver(
  readProfileId: () => string | null,
  resolveProfileConfig: (
    profileId: string,
    options: { applyDefaultThinking?: boolean | 'if-supported' },
  ) => Promise<Omit<CoordinatorModelConfig, 'thinkingLevel'>>,
): () => Promise<CoordinatorModelConfig | null> {
  return async () => {
    const profileId = readProfileId();
    if (!profileId) return null;
    try {
      const configured = await resolveProfileConfig(profileId, { applyDefaultThinking: false });
      return { ...configured, thinkingLevel: 'off' };
    } catch {
      return null;
    }
  };
}

/** 传给摘要模型的输入片段：保留足够上下文，但不传超长原文。 */
function summaryInputLine(text: string, limit = SUMMARY_INPUT_MAX_LENGTH): string {
  const line = text.replace(/\s+/gu, ' ').trim();
  return line.length <= limit
    ? line
    : `${line.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/u, '')}…`;
}

/** 提取最近几轮对话摘录，帮助摘要模型理解会话整体背景而不局限于最后一句话。 */
function recentContextLines(history: CoordinatorHistorySnapshot): Array<{ role: string; text: string }> {
  return history.messages
    .filter(message => (message.role === 'user' || message.role === 'assistant') && message.text.trim())
    .slice(-RECENT_CONTEXT_MESSAGES)
    .map(message => ({ role: message.role, text: summaryInputLine(message.text, RECENT_CONTEXT_ITEM_MAX_LENGTH) }));
}

/** 只在发送和已提交的运行事件上写缓存。列表读取不会启动摘要或读取会话正文。 */
export class SessionProgress {
  private readonly turns = new Map<string, ProgressTurn>();
  private readonly now: () => number;

  constructor(private readonly options: ProgressOptions) {
    this.now = options.now ?? Date.now;
  }

  start(sessionId: string, commandId: string, text: string, model?: CoordinatorModelConfig): void {
    const initialHint = sessionProgressLine(text) || '处理本轮消息';
    const goal = summaryInputLine(text) || '处理本轮消息';
    this.options.cache.beginProgress(sessionId, commandId, initialHint);
    this.turns.get(sessionId)?.pending?.abort();
    this.turns.set(sessionId, { commandId, goal, ...(model ? { model } : {}), nextPreviewAt: 0, ended: false });
    this.options.changed(sessionId);
  }

  observe(event: AssistantPublicEvent): void {
    const outcome = event.type === 'assistant.run.succeeded' ? 'succeeded'
      : event.type === 'assistant.run.failed' ? 'failed'
      : event.type === 'assistant.run.cancelled' ? 'cancelled'
      : event.type === 'assistant.command.reconciled' ? event.data.terminalOutcome : null;
    if (!outcome && event.type !== 'assistant.turn.ended') return;
    const sessionId = event.assistantSessionId;
    const turn = this.turns.get(sessionId);
    if (!turn || turn.commandId !== event.commandId || turn.ended) return;
    if (!outcome && this.now() < turn.nextPreviewAt) return;
    if (outcome) turn.ended = true;

    // 锚点限定本轮，避免失败、取消或读取错分支时借用上轮结果。
    const userId = this.options.commands.getPromptAnchor(turn.commandId)?.userRuntimeEntryId;
    let history: CoordinatorHistorySnapshot | undefined;
    try { if (userId) history = this.options.readHistory(sessionId); }
    catch { /* 历史不可读时保留已有提示。 */ }
    const start = history?.messages.findIndex(message => message.runtimeEntryId === userId) ?? -1;
    const visible = start < 0 ? undefined : history?.messages.slice(start + 1).findLast(message => message.role === 'assistant' && message.text.trim());
    if (!visible || !history) {
      if (turn.ended) {
        turn.pending?.abort();
        this.turns.delete(sessionId);
      }
      return;
    }
    if (!outcome && visible.runtimeEntryId === turn.latestEntryId) return;
    turn.latestEntryId = visible.runtimeEntryId;
    turn.nextPreviewAt = this.now() + PREVIEW_INTERVAL_MS;
    turn.pending?.abort();
    const pending = new AbortController();
    turn.pending = pending;
    const previousSummary = this.options.cache.getProgress?.(sessionId);
    const recentContext = recentContextLines(history);
    void this.refresh(sessionId, turn, pending, history.runtimeSessionId, summaryInputLine(visible.text), outcome, previousSummary, recentContext).catch(() => {});
  }

  close(): void {
    for (const turn of this.turns.values()) turn.pending?.abort();
    this.turns.clear();
  }

  private async refresh(
    sessionId: string,
    turn: ProgressTurn,
    pending: AbortController,
    historyId: string,
    visible: string,
    outcome: string | null,
    previousSummary: string | undefined,
    recentContext: Array<{ role: string; text: string }>,
  ): Promise<void> {
    // 不直接把最新回复原文写入进展说明：仅采用摘要器生成的简短总结，失败或不可用时保留已有目标或上一次总结。
    let hint = '';
    try {
      if (this.options.summarize) {
        // 普通问答的最后一个 turn 紧挨结束事件，留出合并窗口，避免连续发两次请求。
        if (!outcome) await delay(500, undefined, { signal: pending.signal, ref: false });
        let summaryModel = turn.model;
        if (this.options.resolveSummaryModel) {
          try {
            const preferred = await this.options.resolveSummaryModel();
            if (preferred) summaryModel = preferred;
          } catch {
            // 偏好摘要模型不可用时安全回退到当前会话模型，不阻断摘要或主对话。
          }
        }
        if (summaryModel && !pending.signal.aborted) {
          const signal = AbortSignal.any([pending.signal, AbortSignal.timeout(SUMMARY_DEADLINE_MS)]);
          const payload: Record<string, unknown> = {
            ...(previousSummary ? { previousSummary } : {}),
            ...(recentContext.length ? { recentContext } : {}),
            goal: turn.goal,
            visible,
            outcome: outcome ?? 'running',
          };
          const summary = await this.options.summarize(sessionId, historyId, summaryModel, JSON.stringify(payload), signal);
          if (!signal.aborted) hint = sessionProgressLine(summary);
        }
      }
    } catch { /* 保留可用目标或已记录的总结。 */ }
    if (pending.signal.aborted || this.turns.get(sessionId) !== turn || turn.pending !== pending) return;
    if (turn.ended) this.turns.delete(sessionId);
    if (hint && this.options.cache.updateProgress(sessionId, turn.commandId, hint)) this.options.changed(sessionId);
  }
}
