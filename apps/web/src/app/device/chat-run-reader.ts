import type { AssistantPublicEvent, AssistantSessionPageResponse } from '@multivac/contracts';
import { getAssistantSessionPage } from '../../data/assistant-api.js';
import {
  applyEarlierPage, applyHistorySnapshot, EMPTY_HISTORY, historyFromPage, type SessionHistory,
} from '../../features/assistant/session-history.js';
import {
  admitStreamingSnapshot, appendStreamingDelta, loadStreamingHistory,
} from '../../features/assistant/streaming-messages.js';
import { applyRunTraceEvent, applyToolExecutionEvent } from '../../features/assistant/tool-executions.js';
import type { GlobalEventRouter, SessionEventFeed } from '../../features/events/event-router.js';

export interface RunReaderState {
  status: 'loading' | 'ready' | 'error';
  history: SessionHistory;
  /** 首次读取失败，或已有内容但最新一段没有读到。 */
  error: string;
  loadingEarlier: boolean;
  earlierError: string;
}

type ReadPage = (sessionId: string, before?: string) => Promise<AssistantSessionPageResponse>;

const messageOf = (error: unknown) => error instanceof Error ? error.message : '任务过程未读取，请重试。';

/**
 * 任务过程的只读数据源：读取会话分页并接入全局事件流。
 *
 * 不使用会话控制器，因为控制器会恢复并保存草稿、核对命令；任务会话由任务推进，手机对它没有任何写入。
 */
export class RunReader {
  private state: RunReaderState = {
    status: 'loading', history: EMPTY_HISTORY, error: '', loadingEarlier: false, earlierError: '',
  };
  private readonly listeners = new Set<() => void>();
  private feed: SessionEventFeed | null = null;
  /** 每次开始、关闭或重读时递增，使在途读取失效。 */
  private generation = 0;
  private snapshotCursor = 0;
  private consumedCursor = 0;
  private refreshing: object | null = null;
  private refreshAgain = false;

  constructor(
    private readonly sessionId: string,
    private readonly events: Pick<GlobalEventRouter, 'open'>,
    private readonly readPage: ReadPage = getAssistantSessionPage,
  ) {}

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  snapshot = () => this.state;

  start = () => {
    this.close();
    // 先接入再读快照，期间的事件由事件流缓存。
    this.feed = this.events.open(this.sessionId, {
      deliver: event => this.apply(event),
      expired: () => { void this.load(); },
    });
    void this.load();
  };

  close = () => {
    this.generation += 1;
    this.refreshing = null;
    this.feed?.close();
    this.feed = null;
  };

  loadEarlier = async (): Promise<void> => {
    const before = this.state.history.nextBefore;
    if (!before || this.state.loadingEarlier) return;
    const generation = this.generation;
    this.update({ loadingEarlier: true, earlierError: '' });

    try {
      const page = await this.readPage(this.sessionId, before);
      if (generation === this.generation) this.update({ history: applyEarlierPage(this.state.history, page) });
    } catch (error) {
      if (generation === this.generation) this.update({ earlierError: messageOf(error) });
    } finally {
      this.update({ loadingEarlier: false });
    }
  };

  private async load() {
    const generation = ++this.generation;
    this.refreshing = null;
    this.update({ error: '', ...(this.state.status === 'error' ? { status: 'loading' as const } : {}) });

    try {
      const page = await this.readPage(this.sessionId);
      if (generation !== this.generation) return;
      const cursor = Number(page.eventCursor);
      this.snapshotCursor = cursor;
      this.consumedCursor = cursor;
      this.update({ status: 'ready', history: historyFromPage(this.state.history, page) });
      this.feed?.ready(cursor);
    } catch (error) {
      if (generation !== this.generation) return;
      // 已有内容时保留在屏幕上，只说明没有读到最新一段。
      this.update({ status: this.state.status === 'ready' ? 'ready' : 'error', error: messageOf(error) });
    }
  }

  private apply(event: AssistantPublicEvent) {
    const cursor = Number(event.cursor);
    if (cursor <= this.consumedCursor) return;
    this.consumedCursor = cursor;

    const { history } = this.state;
    const runTraces = applyRunTraceEvent(history.runTraces, event);
    switch (event.type) {
      case 'assistant.message.delta':
        this.update({ history: { ...history, runTraces, messages: appendStreamingDelta(history.messages, event) } });
        break;
      case 'assistant.tool.started':
        this.update({ history: { ...history, runTraces, toolExecutions: applyToolExecutionEvent(history.toolExecutions, event) } });
        break;
      case 'assistant.tool.updated':
      case 'assistant.tool.ended':
      case 'assistant.authorization.requested':
      case 'assistant.authorization.resolved':
        this.update({ history: { ...history, toolExecutions: applyToolExecutionEvent(history.toolExecutions, event) } });
        break;
      case 'assistant.thinking.delta':
      case 'assistant.command.handed_to_pi':
      case 'assistant.run.processing':
        this.update({ history: { ...history, runTraces } });
        break;
      case 'assistant.run.succeeded':
      case 'assistant.run.failed':
      case 'assistant.run.cancelled':
      case 'assistant.command.reconciled':
        this.update({ history: { ...history, runTraces } });
        void this.refresh();
        break;
      case 'assistant.message.changed':
        this.update({ history: { ...history, runTraces } });
        if (event.data.role !== 'tool') void this.refresh();
        break;
    }
  }

  /** 正文落库后回读最新页；连续变化合并成一次补读。 */
  private async refresh() {
    if (this.refreshing) { this.refreshAgain = true; return; }
    const token = {};
    this.refreshing = token;
    const generation = this.generation;
    const isCurrent = () => generation === this.generation;

    try {
      do {
        this.refreshAgain = false;
        const latest = await this.readPage(this.sessionId);
        if (!isCurrent()) return;
        const snapshot = await loadStreamingHistory(
          this.state.history.messages, latest, before => this.readPage(this.sessionId, before), isCurrent,
        );
        if (!isCurrent()) return;

        const water = admitStreamingSnapshot(Number(snapshot.page.eventCursor), this.snapshotCursor, this.consumedCursor);
        if (!water.admitted) continue;
        this.snapshotCursor = water.historyCursor;
        this.consumedCursor = water.resumeCursor;
        this.update({ history: applyHistorySnapshot(this.state.history, snapshot), error: '' });
      } while (this.refreshAgain);
    } catch (error) {
      if (isCurrent()) this.update({ error: messageOf(error) });
    } finally {
      if (this.refreshing === token) this.refreshing = null;
    }
  }

  private update(patch: Partial<RunReaderState>) {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
  }
}
