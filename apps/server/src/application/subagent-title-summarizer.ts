import type { CoordinatorModelConfig, SubagentRun } from '@multivac/contracts';
import type { SubagentRepository } from '../modules/agents/subagent-run.js';

const SUMMARY_DEADLINE_MS = 12_000;
const SHORT_GOAL_MAX_CHARS = 24;
const TITLE_MAX_CHARS = 60;

/** 目标本身已经足够简短且单行时无需调用摘要模型。 */
export function needsSubagentTitleSummary(goal: string): boolean {
  const trimmed = goal.trim();
  if (!trimmed) return false;
  if (/[\r\n]/.test(trimmed)) return true;
  return Array.from(trimmed.replace(/\s+/g, ' ')).length > SHORT_GOAL_MAX_CHARS;
}

/** 清洗模型返回的标题：只取首行，去掉外层引号、Markdown 标记与末尾句号。 */
export function sanitizeSubagentTitle(raw: string): string {
  const firstLine = raw.split(/\r?\n/u).map(line => line.trim()).find(Boolean) ?? '';
  const cleaned = firstLine
    .replace(/^#{1,6}\s+/u, '')
    .replace(/[*_`~]+/gu, '')
    .replace(/^[“”"'「」『』《》【】\[\]]+/u, '')
    .replace(/[“”"'「」『』《》【】\[\]。.！!？?；;，,]+$/u, '')
    .replace(/\s+/gu, ' ')
    .trim();
  return Array.from(cleaned).slice(0, TITLE_MAX_CHARS).join('').trim();
}

export interface SubagentTitleSummarizerOptions {
  repository: Pick<SubagentRepository, 'get' | 'save' | 'transaction'>;
  changed: (run: SubagentRun) => void;
  /** 仅解析用户显式配置的轻量摘要模型；未配置或不可用时返回 null，不回退主模型。 */
  resolveSummaryModel: () => Promise<CoordinatorModelConfig | null>;
  summarize?: (sessionId: string, runtimeSessionId: string, model: CoordinatorModelConfig, goal: string, signal: AbortSignal) => Promise<string>;
}

/**
 * 子智能体卡片短标题的外置异步摘要器：
 * 完全独立于 delegate_to_subagent 工具契约与子智能体执行；仅在配置了摘要模型且目标较长时生成一次并持久化。
 */
export class SubagentTitleSummarizer {
  private readonly seen = new Set<string>();
  private readonly pending = new Set<AbortController>();
  private closed = false;

  constructor(private readonly options: SubagentTitleSummarizerOptions) {}

  observe(run: SubagentRun): void {
    if (this.closed || !this.options.summarize || run.title?.trim()) return;
    if (this.seen.has(run.id) || !needsSubagentTitleSummary(run.goal)) return;
    this.seen.add(run.id);
    const controller = new AbortController();
    this.pending.add(controller);
    void this.run(run, controller).finally(() => this.pending.delete(controller));
  }

  close(): void {
    this.closed = true;
    for (const controller of this.pending) controller.abort();
    this.pending.clear();
  }

  private async run(run: SubagentRun, controller: AbortController): Promise<void> {
    let title = '';
    try {
      const model = await this.options.resolveSummaryModel();
      if (!model || controller.signal.aborted || this.closed) return;
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(SUMMARY_DEADLINE_MS)]);
      const raw = await this.options.summarize!(run.rootSessionId ?? run.parentSessionId, run.sessionId, model, run.goal, signal);
      if (signal.aborted || this.closed) return;
      title = sanitizeSubagentTitle(raw);
    } catch {
      // 摘要失败或超时时静默保留原 goal 展示，不干扰主流程或子智能体执行。
      return;
    }
    if (!title || this.closed) return;
    let updated: SubagentRun | null = null;
    try {
      this.options.repository.transaction(() => {
        const current = this.options.repository.get(run.id);
        if (!current || current.run.title?.trim()) return;
        current.run.title = title;
        this.options.repository.save(current);
        updated = current.run;
      });
    } catch {
      return;
    }
    if (updated && !this.closed) this.options.changed(updated);
  }
}
