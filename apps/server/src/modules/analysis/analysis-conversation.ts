import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { AnalysisTurn, CoordinatorRuntimeConfig, CoordinatorSessionBinding, WorkingDirectory } from '@multivac/contracts';
import type { CoordinatorAdapter } from '../sessions/coordinator-adapter.js';
import type { AnalysisProjects } from './analysis-projects.js';
import type { AnalysisSources } from './analysis-sources.js';
import type { AnalysisNotes } from './analysis-notes.js';
import type { WebAccessService } from '../../application/web-access-service.js';
import { AnalysisError, type AnalysisStore } from './analysis-store.js';
import { AnalysisReadTrace, analysisTools } from './analysis-tools.js';

interface Conversation { turns: AnalysisTurn[]; binding?: CoordinatorSessionBinding; profileId?: string }
interface RunningTurn { controller: AbortController; done: Promise<void>; sessionId: string; prompting: boolean }

export class AnalysisConversation {
  private readonly running = new Map<string, RunningTurn>();
  private closing = false;

  constructor(private readonly options: {
    store: AnalysisStore; projects: AnalysisProjects; sources: AnalysisSources; notes: AnalysisNotes;
    adapter: CoordinatorAdapter; web: WebAccessService; webEnabled(): Promise<boolean>;
    config(profileId?: string): Promise<CoordinatorRuntimeConfig>;
    models(): Promise<{ id: string; name: string }[]>;
  }) {}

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
    return { profileId, turns: this.running.has(bookId) ? turns : turns.map(turn => turn.status === 'running' ? { ...turn, status: 'interrupted' as const, reason: '服务或会话已中断。' } : turn) };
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
    const turn: AnalysisTurn = { id, question: input.question.trim(), status: 'running', reads: [], ...(quote ? { quote } : {}) };
    state.turns.push(turn);
    if (profileId) state.profileId = profileId; else delete state.profileId;
    this.save(bookId, state);

    const run: RunningTurn = { controller: new AbortController(), done: Promise.resolve(), sessionId: book.conversationId, prompting: false };
    this.running.set(bookId, run);
    const trace = new AnalysisReadTrace();
    run.done = this.execute(bookId, book, state, turn, run, trace, note && { title: note.title, body: noteBody ?? '' })
      .catch(error => {
        turn.status = run.controller.signal.aborted ? 'cancelled' : 'failed';
        turn.reason = run.controller.signal.aborted ? '已停止回答。' : (error as Error).message;
      }).finally(() => {
        try {
          this.options.adapter.disposeSession(run.sessionId);
          turn.reads = [...trace.reads];
          this.save(bookId, state);
        } finally { this.running.delete(bookId); }
      });
    void run.done.catch(error => console.error('分析对话收尾失败。', error));
    return this.get(bookId);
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
    if (!this.running.size) return;
    const runs = [...this.running.entries()];
    return Promise.all(runs.map(async ([bookId, run]) => { await this.cancel(bookId); await run.done; })).then(() => {});
  }
}
