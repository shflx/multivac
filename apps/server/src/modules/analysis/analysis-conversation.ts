import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { AnalysisToolStep, AnalysisTurn, CoordinatorAdapterEvent, CoordinatorRuntimeConfig, CoordinatorSessionBinding, WorkingDirectory } from '@multivac/contracts';
import type { CoordinatorAdapter } from '../sessions/coordinator-adapter.js';
import type { AnalysisProjects } from './analysis-projects.js';
import type { AnalysisSources } from './analysis-sources.js';
import type { AnalysisNotes } from './analysis-notes.js';
import type { WebAccessService } from '../../application/web-access-service.js';
import { AnalysisError, type AnalysisStore } from './analysis-store.js';
import { AnalysisReadTrace, analysisTools } from './analysis-tools.js';

interface Conversation { turns: AnalysisTurn[]; binding?: CoordinatorSessionBinding; profileId?: string }
interface RunningTurn {
  controller: AbortController;
  done: Promise<void>;
  sessionId: string;
  prompting: boolean;
  trace: AnalysisReadTrace;
  startedAt: string;
  thinking: string;
  streamingAnswer: string;
  tools: AnalysisToolStep[];
  unsubscribe?: () => void;
}

const MAX_LIVE_THINKING = 12_000;
const MAX_SAVED_THINKING = 8_000;
const MAX_LIVE_ANSWER = 95_000;
const MAX_TOOL_STEPS = 60;

export class AnalysisConversation {
  private readonly running = new Map<string, RunningTurn>();
  private readonly subscribers = new Map<string, Set<() => void>>();
  private readonly notifyTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private closing = false;

  constructor(private readonly options: {
    store: AnalysisStore; projects: AnalysisProjects; sources: AnalysisSources; notes: AnalysisNotes;
    adapter: CoordinatorAdapter; web: WebAccessService; webEnabled(): Promise<boolean>;
    config(profileId?: string): Promise<CoordinatorRuntimeConfig>;
    models(): Promise<{ id: string; name: string }[]>;
  }) {}

  subscribe(bookId: string, listener: () => void): () => void {
    let group = this.subscribers.get(bookId);
    if (!group) { group = new Set(); this.subscribers.set(bookId, group); }
    group.add(listener);
    return () => {
      group?.delete(listener);
      if (group && group.size === 0) this.subscribers.delete(bookId);
    };
  }

  private notify(bookId: string, immediate = false) {
    const group = this.subscribers.get(bookId);
    if (!group || group.size === 0) return;
    if (immediate) {
      const pending = this.notifyTimers.get(bookId);
      if (pending) { clearTimeout(pending); this.notifyTimers.delete(bookId); }
      for (const listener of [...group]) { try { listener(); } catch { /* 忽略单个失效连接。 */ } }
      return;
    }
    if (this.notifyTimers.has(bookId)) return;
    const timer = setTimeout(() => {
      this.notifyTimers.delete(bookId);
      const current = this.subscribers.get(bookId);
      if (!current) return;
      for (const listener of [...current]) { try { listener(); } catch { /* 忽略单个失效连接。 */ } }
    }, 80);
    this.notifyTimers.set(bookId, timer);
  }

  private state(bookId: string): Conversation {
    const row = this.options.store.db.prepare('SELECT data FROM conversation WHERE notebook_id=?').get(bookId);
    if (!row) throw new AnalysisError('分析对话不存在。', 404);
    const value = JSON.parse(String(row.data));
    return Array.isArray(value) ? { turns: [] } : value;
  }

  private save(bookId: string, value: Conversation) {
    this.options.store.db.prepare('UPDATE conversation SET data=? WHERE notebook_id=?').run(JSON.stringify(value), bookId);
  }

  get(bookId: string) {
    const { turns, profileId } = this.state(bookId);
    const active = this.running.get(bookId);
    if (!active) {
      return { profileId, turns: turns.map(turn => turn.status === 'running' ? { ...turn, status: 'interrupted' as const, reason: '服务或会话已中断。' } : turn) };
    }
    const reads = [...active.trace.reads];
    return {
      profileId,
      turns: turns.map(turn => turn.status === 'running' ? {
        ...turn,
        reads,
        startedAt: active.startedAt,
        ...(active.thinking ? { thinking: active.thinking } : {}),
        ...(active.streamingAnswer ? { streamingAnswer: active.streamingAnswer } : {}),
        ...(active.tools.length ? { tools: active.tools.map(tool => ({ ...tool })) } : {}),
      } : turn),
    };
  }

  models() { return this.options.models(); }

  start(bookId: string, input: Record<string, unknown>) {
    if (this.closing || this.running.has(bookId)) throw new AnalysisError('分析助手当前无法开始新一轮。', 409);
    const { id, profileId, noteId } = input;
    if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/u.test(id) || typeof input.question !== 'string' || !input.question.trim() || input.question.length > 12_000) throw new AnalysisError('问题不能为空，最多 12000 字。');
    if (profileId !== undefined && (typeof profileId !== 'string' || profileId.length > 128)) throw new AnalysisError('模型选择无效。');
    const { store, notes } = this.options;
    const book = store.get(bookId);
    const state = this.state(bookId);
    if (state.turns.some(turn => turn.id === id)) return this.get(bookId);
    const note = typeof noteId === 'string' ? notes.get(bookId, noteId) : undefined;
    const noteBody = note && typeof input.noteBody === 'string' ? input.noteBody.slice(0, 48_000) : note?.body.slice(0, 48_000);
    const quotedNote = typeof input.quoteNoteId === 'string' ? notes.get(bookId, input.quoteNoteId) : note;
    const quote = quotedNote && typeof input.quote === 'string' && input.quote.trim() && input.quote.length <= 16_000 ? { title: quotedNote.title, text: input.quote } : undefined;
    state.turns = this.get(bookId).turns;
    const startedAt = new Date().toISOString();
    const turn: AnalysisTurn = { id, question: input.question.trim(), status: 'running', reads: [], startedAt, ...(quote ? { quote } : {}) };
    state.turns.push(turn);
    if (profileId) state.profileId = profileId; else delete state.profileId;
    this.save(bookId, state);

    const trace = new AnalysisReadTrace();
    const run: RunningTurn = {
      controller: new AbortController(), done: Promise.resolve(), sessionId: book.conversationId,
      prompting: false, trace, startedAt, thinking: '', streamingAnswer: '', tools: [],
    };
    this.running.set(bookId, run);
    this.notify(bookId, true);
    run.done = this.execute(bookId, book, state, turn, run, trace, note && { title: note.title, body: noteBody ?? '' })
      .catch(error => {
        turn.status = run.controller.signal.aborted ? 'cancelled' : 'failed';
        turn.reason = run.controller.signal.aborted ? '已停止回答。' : (error as Error).message;
      }).finally(() => {
        try {
          run.unsubscribe?.();
          this.options.adapter.disposeSession(run.sessionId);
          turn.reads = [...trace.reads];
          turn.completedAt = new Date().toISOString();
          if (run.tools.length) turn.tools = run.tools.map(tool => tool.status === 'running' ? { ...tool, status: 'failed' as const } : { ...tool });
          if (run.thinking.trim()) turn.thinking = run.thinking.slice(0, MAX_SAVED_THINKING);
          delete turn.streamingAnswer;
          this.save(bookId, state);
        } finally {
          this.running.delete(bookId);
          this.notify(bookId, true);
        }
      });
    void run.done.catch(error => console.error('分析对话收尾失败。', error));
    return this.get(bookId);
  }

  private onAdapterEvent(bookId: string, run: RunningTurn, event: CoordinatorAdapterEvent) {
    if (event.type === 'coordinator.message.started' && event.role === 'assistant') {
      run.streamingAnswer = '';
      this.notify(bookId);
      return;
    }
    if (event.type === 'coordinator.message.delta') {
      if (event.channel === 'thinking') {
        if (run.thinking.length < MAX_LIVE_THINKING) run.thinking = (run.thinking + event.delta).slice(0, MAX_LIVE_THINKING);
        this.notify(bookId);
      } else if (event.channel === 'text') {
        if (run.streamingAnswer.length < MAX_LIVE_ANSWER) run.streamingAnswer = (run.streamingAnswer + event.delta).slice(0, MAX_LIVE_ANSWER);
        this.notify(bookId);
      }
      return;
    }
    if (event.type === 'coordinator.tool.started') {
      if (run.tools.length < MAX_TOOL_STEPS) {
        const existing = run.tools.find(item => item.toolCallId === event.toolCallId);
        const summary = event.inputText.trim().slice(0, 160) || undefined;
        if (existing) { existing.status = 'running'; if (summary) existing.summary = summary; }
        else run.tools.push({ toolCallId: event.toolCallId, toolName: event.toolName, status: 'running', ...(summary ? { summary } : {}) });
      }
      this.notify(bookId, true);
      return;
    }
    if (event.type === 'coordinator.tool.ended') {
      const existing = run.tools.find(item => item.toolCallId === event.toolCallId);
      const status = event.isError ? 'failed' as const : 'succeeded' as const;
      const summary = event.result?.summary?.trim().slice(0, 160);
      if (existing) { existing.status = status; if (summary) existing.summary = summary; }
      else if (run.tools.length < MAX_TOOL_STEPS) run.tools.push({ toolCallId: event.toolCallId, toolName: event.toolName, status, ...(summary ? { summary } : {}) });
      this.notify(bookId, true);
    }
  }

  private async execute(bookId: string, book: ReturnType<AnalysisStore['get']>, state: Conversation, turn: AnalysisTurn, run: RunningTurn,
    trace: AnalysisReadTrace, note?: { title: string; body: string }) {
    const { store, projects, sources, adapter, web } = this.options;
    const config = await this.options.config(state.profileId);
    const webEnabled = await this.options.webEnabled();
    const signal = run.controller.signal;
    signal.throwIfAborted();
    const scope = store.sources(bookId).filter(source => source.checked && book.sources.some(original => original.id === source.id && original.checked));
    const projectIds = new Set(book.projectIds);
    const linkedProjects = projects.list().filter(project => projectIds.has(project.id));
    const projectSources = new Map(scope.flatMap(source => source.projectId && source.resourceId ? [[`${source.projectId}/${source.resourceId}`, source.id] as const] : []));
    const tools = analysisTools({ bookId, sessionId: run.sessionId, sourceIds: new Set(scope.map(source => source.id)), projectIds, projectSources,
      projects, sources, web, webEnabled, trace, supportsImages: () => adapter.supportsImageInput(run.sessionId), turnSignal: signal });
    const root = store.files(bookId);
    const workingDirectory: WorkingDirectory = { kind: 'session-temp', path: join(root, 'cwd') };
    const sessionDir = join(root, 'conversation');
    mkdirSync(workingDirectory.path, { recursive: true, mode: 0o700 });
    mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
    const common = { config, workingDirectory, sessionDir, internalTools: tools };
    const result = state.binding ? await adapter.continueSession({ ...common, binding: state.binding })
      : await adapter.createSession({ ...common, assistantSessionId: run.sessionId });
    if (!result.ok) throw new AnalysisError(result.error.message);
    state.binding = result.value.binding;
    this.save(bookId, state);
    signal.throwIfAborted();
    const active = result.value.modelConfig;
    if (active.provider !== config.model.provider || active.modelId !== config.model.modelId || active.profileId !== config.model.profileId || active.thinkingLevel !== config.model.thinkingLevel) {
      const changed = await adapter.setModel(run.sessionId, config.model, () => signal.throwIfAborted());
      if (!changed.ok) throw new AnalysisError(changed.error.message);
    }
    signal.throwIfAborted();
    const subscribed = adapter.subscribe(run.sessionId, event => this.onAdapterEvent(bookId, run, event));
    if (subscribed.ok) run.unsubscribe = subscribed.value;
    const imageSupported = adapter.supportsImageInput(run.sessionId);
    const content = JSON.stringify({
      question: turn.question, quote: turn.quote, note,
      sources: scope.map(({ id, name, kind, pageCount, emptyPages }) => ({ id, name, kind, pageCount, emptyPages })),
      projects: linkedProjects.map(({ id, name, directories }) => ({ id, name, directories })),
      selectedProjectResources: projects.listResources(bookId).filter(resource => projectIds.has(resource.projectId)),
      ...(!imageSupported && scope.some(source => source.kind === 'image') ? { imageNotice: '当前模型不支持图片输入或能力未知，需在回答中说明无法读取图片。' } : {}),
    });
    const historyBefore = adapter.readActiveBranch(run.sessionId);
    if (!historyBefore.ok) throw new AnalysisError(historyBefore.error.message);
    const prior = new Set(historyBefore.value.messages.map(message => message.runtimeEntryId));
    run.prompting = true;
    try {
      const reply = await adapter.prompt(run.sessionId, content);
      if (!reply.ok) throw new AnalysisError(reply.error.message);
      if (reply.value.status === 'cancelled' || signal.aborted) { turn.status = 'cancelled'; turn.reason = '已停止回答。'; return; }
      if (reply.value.status !== 'completed') throw new AnalysisError(reply.value.error?.message ?? '分析回答失败。');
      const history = adapter.readActiveBranch(run.sessionId);
      if (!history.ok) throw new AnalysisError(history.error.message);
      const last = history.value.messages.findLast(message => message.role === 'assistant' && !message.toolName && !prior.has(message.runtimeEntryId));
      if (!last?.text.trim() || last.text.length > 95_000) throw new AnalysisError('模型未返回可保存的回答，或回答超过长度限制。');
      const answer = trace.render(last.text);
      if (answer.length > 100_000) throw new AnalysisError('回答与依据超过笔记正文长度限制。');
      turn.answer = answer;
      turn.status = 'completed';
    } finally { run.prompting = false; }
  }

  assertCanRemove(bookId: string) {
    if (this.running.has(bookId)) throw new AnalysisError('分析助手正在回答，请先停止或等待结束。', 409);
  }

  async cancel(bookId: string) {
    const run = this.running.get(bookId);
    if (run) {
      run.controller.abort();
      if (run.prompting) await this.options.adapter.abort(run.sessionId);
    }
    return this.get(bookId);
  }

  close(): Promise<void> | undefined {
    this.closing = true;
    for (const timer of this.notifyTimers.values()) clearTimeout(timer);
    this.notifyTimers.clear();
    if (!this.running.size) return;
    const runs = [...this.running.entries()];
    return Promise.all(runs.map(async ([bookId, run]) => { await this.cancel(bookId); await run.done; })).then(() => {});
  }
}
