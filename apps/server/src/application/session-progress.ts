import { setTimeout as delay } from 'node:timers/promises';
import {
  WORKSPACE_SESSION_PROGRESS_MAX_LENGTH,
  type AssistantPublicEvent,
  type CoordinatorModelConfig,
} from '@multivac/contracts';
import type { CoordinatorHistorySnapshot } from '../modules/sessions/coordinator-adapter.js';
import type { AssistantCommandRepository } from '../modules/sessions/assistant-turn.js';

interface ProgressCache {
  beginProgress(sessionId: string, commandId: string, hint: string): void;
  updateProgress(sessionId: string, commandId: string, hint: string): boolean;
}

interface ProgressOptions {
  cache: ProgressCache;
  commands: Pick<AssistantCommandRepository, 'getPromptAnchor'>;
  readHistory: (sessionId: string) => CoordinatorHistorySnapshot | undefined;
  changed: (sessionId: string) => void;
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

export function sessionProgressLine(text: string): string {
  const line = text.replace(/\s+/gu, ' ').trim();
  const limit = WORKSPACE_SESSION_PROGRESS_MAX_LENGTH;
  return line.length <= limit ? line : `${line.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/u, '')}…`;
}

/** 只在发送和已提交的运行事件上写缓存。列表读取不会启动摘要或读取会话正文。 */
export class SessionProgress {
  private readonly turns = new Map<string, ProgressTurn>();
  private readonly now: () => number;

  constructor(private readonly options: ProgressOptions) {
    this.now = options.now ?? Date.now;
  }

  start(sessionId: string, commandId: string, text: string, model?: CoordinatorModelConfig): void {
    const goal = sessionProgressLine(text) || '处理本轮消息';
    this.options.cache.beginProgress(sessionId, commandId, goal);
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
    void this.refresh(sessionId, turn, pending, history.runtimeSessionId, sessionProgressLine(visible.text), outcome).catch(() => {});
  }

  close(): void {
    for (const turn of this.turns.values()) turn.pending?.abort();
    this.turns.clear();
  }

  private async refresh(sessionId: string, turn: ProgressTurn, pending: AbortController, historyId: string, visible: string, outcome: string | null): Promise<void> {
    let hint = outcome ? visible : '';
    try {
      if (turn.model && this.options.summarize) {
        // 普通问答的最后一个 turn 紧挨结束事件，留出合并窗口，避免连续发两次请求。
        if (!outcome) await delay(500, undefined, { signal: pending.signal, ref: false });
        const signal = AbortSignal.any([pending.signal, AbortSignal.timeout(SUMMARY_DEADLINE_MS)]);
        const summary = await this.options.summarize(sessionId, historyId, turn.model,
          JSON.stringify({ goal: turn.goal, visible, outcome: outcome ?? 'running' }), signal);
        if (!signal.aborted) hint = sessionProgressLine(summary) || hint;
      }
    } catch { /* 保留可用目标或已记录的结果。 */ }
    if (pending.signal.aborted || this.turns.get(sessionId) !== turn || turn.pending !== pending) return;
    if (turn.ended) this.turns.delete(sessionId);
    if (hint && this.options.cache.updateProgress(sessionId, turn.commandId, hint)) this.options.changed(sessionId);
  }
}
