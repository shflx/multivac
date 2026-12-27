import { randomUUID } from 'node:crypto';
import { mkdirSync, realpathSync, statSync } from 'node:fs';
import { canonicalRuntimePath } from '../runtime-config.js';
import { DEFAULT_WORKSPACE_ID, agentSessionTrackable, terminalIsActive, terminalWorkspaceId, type CreateTerminal, type Project, type ProjectTerminal, type TerminalAgentActivity, type TerminalPreset, type TerminalExit, type TerminalSize } from '@multivac/contracts';
import { assertTerminalOperation, selectTerminalDirectory, type TerminalRepository } from '../modules/terminals/terminal-record.js';
import { TerminalScreen } from '../modules/terminals/terminal-screen.js';
import type { ClaudeActivity, ClaudeActivityFactory, ReportAgentActivity } from '../modules/terminals/claude-activity.js';
import type { AntigravityActivity, AntigravityActivityFactory } from '../modules/terminals/antigravity-activity.js';
import type { CodexTerminalActivity, CodexThreads } from '../modules/terminals/codex-threads.js';
import { CODEX_RELAY_KEY_ENV, type TerminalProcess, type TerminalProcessFactory } from '../modules/terminals/terminal-process.js';
import { TerminalScreenPages, TerminalScreenReadError } from './terminal-screen-pages.js';
import type { WorkbenchEvents } from './workbench-events.js';
export class TerminalError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}
export type TerminalRuntimeEvent = { type: 'output'; data: Buffer; from: number; watermark: number; sequence: number }
  | { type: 'owner'; ownerConnectionId: string | null; size: TerminalSize; sequence: number }
  | { type: 'exit'; exit: TerminalExit };
export interface TerminalRuntime {
  terminalId: string;
  agentActivity?: TerminalAgentActivity;
  claudeActivity?: ClaudeActivity;
  antigravityActivity?: AntigravityActivity;
  codexActivity?: CodexTerminalActivity;
  process: TerminalProcess; screen: TerminalScreen; owner: string | null;
  listeners: Set<(event: TerminalRuntimeEvent) => void>;
  endReason?: TerminalExit['reason'];
  stopping?: Promise<ProjectTerminal> | undefined;
  metadataTimer?: ReturnType<typeof setTimeout> | undefined;
  /** 最近一次有窗口查看（发来 read）的时间；查看中的终端不标记未读。 */
  lastReadAt?: number;
}

/** 有窗口在查看的判定窗口，与活动时间的最小更新间隔。 */
const VIEWING_MILLIS = 2000;
const ACTIVITY_MILLIS = 5000;
interface CodexLaunch {
  sessionId: string;
  endpoint: string;
  activity?: CodexTerminalActivity;
  bind?: (report: ReportAgentActivity) => void;
}

export class TerminalService {
  private runtimes = new Map<string, TerminalRuntime>();
  private closing = false;
  private readonly screenPages = new TerminalScreenPages();
  get hasActivity(): boolean { return this.runtimes.size > 0; }
  private unsubscribe: () => void;
  /** codexThreads 缺省时不跟踪 Codex 会话（Claude Code 的会话 ID 由 Multivac 生成，不依赖它）。 */
  constructor(readonly repository: TerminalRepository, private readonly project: (id: string) => Project, private readonly events: WorkbenchEvents, private readonly createProcess: TerminalProcessFactory, private readonly codexThreads?: CodexThreads, private readonly dailyDirectory?: string, private readonly claudeActivity?: ClaudeActivityFactory, private readonly antigravityActivity?: AntigravityActivityFactory) {
    repository.endInterrupted(new Date().toISOString());
    this.unsubscribe = events.subscribe(event => {
      if (event.type !== 'workspace.changed' || !event.workspace.project) return;
      const project = event.workspace.project;
      for (const record of repository.list(project.projectId)) if (terminalIsActive(record.status) && !project.directories.some(dir => dir.path === record.directory)) {
        void this.end(record.terminalId, record.instanceId, 'directory-removed').catch(() => {});
      }
    });
  }
  get(id: string): ProjectTerminal { const record = this.repository.get(id); if (!record) throw new TerminalError(404, '终端不存在。'); return this.withActivity(record); }
  list(workspaceId: string, includeClosed = false) {
    if (workspaceId !== DEFAULT_WORKSPACE_ID) this.requireProject(workspaceId);
    return this.repository.list(workspaceId, includeClosed).map(record => this.withActivity(record));
  }
  runtime(id: string): TerminalRuntime | undefined { return this.runtimes.get(this.get(id).instanceId); }
  agentActivity(instanceId: string): TerminalAgentActivity {
    return this.runtimes.get(instanceId)?.agentActivity ?? 'unknown';
  }
  private withActivity(record: ProjectTerminal): ProjectTerminal {
    if (record.status !== 'running' || (record.preset.kind === 'blank' || record.preset.kind === 'custom')) return record;
    return { ...record, agentActivity: this.agentActivity(record.instanceId) };
  }
  /** 仅接收本机适配器的事件，迟到的旧实例事件不影响当前活动。 */
  updateAgentActivity(id: string, instanceId: string, sessionId: string | null, activity: TerminalAgentActivity): void {
    const record = this.repository.get(id);
    const runtime = this.runtimes.get(instanceId);
    if (!record || record.instanceId !== instanceId || record.status !== 'running' || !runtime || runtime.terminalId !== id) return;
    if (record.preset.kind === 'blank' || record.preset.kind === 'custom') return;
    const antigravity = record.preset.kind === 'antigravity';
    if (antigravity && !agentSessionTrackable(record.preset)) return;
    const unbound = antigravity && !record.agentSessionId;
    if (unbound && sessionId && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u.test(sessionId)) {
      runtime.agentActivity = activity;
      this.save({ ...record, agentSessionId: sessionId });
      return;
    }
    const matches = sessionId === null ? unbound : sessionId === record.agentSessionId;
    const next = matches ? activity : 'unknown';
    if ((runtime.agentActivity ?? 'unknown') === next) return;
    runtime.agentActivity = next;
    this.events.publish({ type: 'terminal.changed', workspaceId: terminalWorkspaceId(record) });
  }

  /** 模型读取不标记已读，不附着窗口，也不改变拥有者、尺寸或 PTY 流控。 */
  async readScreen(id: string, cursor?: string) {
    const record = this.get(id);
    const runtime = this.runtimes.get(record.instanceId);
    const requireRunning = () => {
      const current = this.get(id);
      if (this.closing || current.instanceId !== record.instanceId || current.preset.kind !== 'blank' || current.status !== 'running' ||
          current.closedAt !== null || !runtime || this.runtimes.get(record.instanceId) !== runtime || runtime.stopping) {
        this.screenPages.invalidate(record.instanceId);
        throw new TerminalScreenReadError('仅可读取运行中且未关闭的 blank 终端；CLI、自定义预设、已结束或已重开的旧实例不可读取，请重新定位。');
      }
    };
    requireRunning();
    const page = await this.screenPages.read(id, record.instanceId, cursor, async () => {
      const snapshot = await runtime!.screen.textSnapshot();
      requireRunning();
      return snapshot;
    });
    requireRunning();
    return page;
  }
  private save(record: ProjectTerminal): ProjectTerminal {
    const { agentActivity: _, ...metadata } = record;
    if (!this.repository.replace(metadata, record.instanceId)) throw new TerminalError(409, '终端实例已变更。');
    this.events.publish({ type: 'terminal.changed', workspaceId: terminalWorkspaceId(record) }); return this.withActivity(metadata);
  }
  private requireProject(id: string): Project {
    try { const project = this.project(id); if (project) return project; } catch { /* 统一映射不存在的项目。 */ }
    throw new TerminalError(404, '项目不存在或已移除。');
  }
  private directory(projectId: string, directory?: string): string {
    const project = this.requireProject(projectId);
    try {
      const selected = selectTerminalDirectory(project, directory);
      if (statSync(selected).isDirectory()) return selected;
    } catch (error) {
      throw new TerminalError(400, error instanceof Error ? error.message : '终端目录不可用。');
    }
    throw new TerminalError(400, '终端目录不存在或不是目录。');
  }
  private createDirectory(workspaceId: string, directory?: string): string {
    if (workspaceId !== DEFAULT_WORKSPACE_ID) return this.directory(workspaceId, directory);
    if (directory !== undefined) throw new TerminalError(400, '日常终端的启动目录由 Multivac 分配。');
    const selected = this.dailyDirectory;
    try {
      // 允许首次创建目录，但拒绝指向其他位置的符号链接。
      if (!selected || canonicalRuntimePath(selected) !== selected) throw new Error();
      mkdirSync(selected, { recursive: true });
      return this.originalDirectory({ projectId: null, directory: selected });
    } catch {
      throw new TerminalError(400, '日常终端目录不可用，请检查 Multivac 工作文件目录。');
    }
  }

  private originalDirectory(record: Pick<ProjectTerminal, 'projectId' | 'directory'>): string {
    if (record.projectId !== null) return this.directory(record.projectId, record.directory);
    try {
      if (realpathSync.native(record.directory) === record.directory && statSync(record.directory).isDirectory()) return record.directory;
    } catch { /* 缺失目录也不能改用当前配置的日常目录。 */ }
    throw new TerminalError(400, '日常终端的原启动目录不可用。');
  }

  /** 新建终端（入口）：Codex 先在 app-server 中创建并命名会话，取得 ID 后再启动；app-server 不可用时以普通方式启动。 */
  async open(input: CreateTerminal): Promise<ProjectTerminal> {
    if (input.preset.kind === 'codex' && agentSessionTrackable(input.preset) && this.codexThreads) {
      const directory = this.createDirectory('workspaceId' in input ? input.workspaceId : input.projectId, input.directory);
      const launch = await this.codexSession(directory, terminalTitle(input));
      try { return this.create(input, launch); }
      catch (error) { launch?.activity?.close(); throw error; }
    }
    return this.create(input);
  }
  /** 新建终端。Codex 由入口传入已创建的会话和本次连接。 */
  create(input: CreateTerminal, codexLaunch?: CodexLaunch): ProjectTerminal {
    if (this.closing) throw new TerminalError(409, '终端服务正在退出。');
    const workspaceId = 'workspaceId' in input ? input.workspaceId : input.projectId;
    const directory = this.createDirectory(workspaceId, input.directory);
    const now = new Date().toISOString();
    const agentSessionId = !agentSessionTrackable(input.preset) ? null : input.preset.kind === 'claude' ? randomUUID() : codexLaunch?.sessionId ?? null;
    const record: ProjectTerminal = { terminalId: randomUUID(), instanceId: randomUUID(), projectId: workspaceId === DEFAULT_WORKSPACE_ID ? null : workspaceId, directory, preset: input.preset,
      title: terminalTitle(input), status: 'starting', lastExit: null, createdAt: now, instanceStartedAt: now, lastActivityAt: now, closedAt: null,
      unread: false, notificationCount: 0, agentSessionId };
    this.repository.insert(record); return this.start(record, input.size, 'new', codexLaunch);
  }
  /** 确保 app-server 可用并按需创建会话；失败时返回 null（退回普通启动，不跟踪会话）。 */
  private async codexSession(directory: string, title: string, existing?: string | null): Promise<CodexLaunch | undefined> {
    if (!this.codexThreads) return undefined;
    let launch: CodexLaunch;
    try {
      const endpoint = await this.codexThreads.endpoint();
      const sessionId = existing ?? await this.codexThreads.createThread(directory, title);
      launch = { sessionId, endpoint };
    } catch { return undefined; }
    if (!this.codexThreads.observeTerminal) return launch;
    let report: ReportAgentActivity | undefined;
    try {
      const activity = await this.codexThreads.observeTerminal(launch.endpoint, launch.sessionId, (id, state) => report?.(id, state));
      return { ...launch, endpoint: activity.endpoint, activity, bind: callback => { report = callback; } };
    } catch { return launch; }
  }
  /**
   * 实际启动用的命令与追加环境：保存的预设不变。
   * - Claude Code：按会话 ID 追加 --session-id（新会话）或 --resume（接回）；没有 ID 的旧终端接回时用 --continue。
   * - Codex：会话已在 Multivac 管理的 app-server 中创建，用 `resume <id> --remote <地址>` 接入；
   *   app-server 不可用时，有 ID 则用 `resume <id>` 由 Codex 自行接回，没有 ID 则开始新会话。
   *   不加 -c、--profile、--no-daemon 等参数：它们会让 Codex 在终端进程内运行服务，部分用户配置下收到输入即空转。
   * - Antigravity：用 statusline 绑定 CLI 分配的 ID，重开用 --conversation，未绑定时开始新会话。
   * 会话内容由 CLI 自己保存，Multivac 只记 ID。
   */
  private launch(record: ProjectTerminal, session: 'new' | 'resume', codexLaunch?: CodexLaunch): TerminalPreset {
    const { preset } = record;
    if (!agentSessionTrackable(preset)) return preset;
    if (preset.kind === 'claude') {
      const sessionArgs = record.agentSessionId ? [session === 'resume' ? '--resume' : '--session-id', record.agentSessionId] : session === 'resume' ? ['--continue'] : [];
      return { ...preset, argv: [...sessionArgs, ...preset.argv] };
    }
    if (preset.kind === 'antigravity' && session === 'resume' && record.agentSessionId) {
      return { ...preset, argv: ['--conversation', record.agentSessionId, ...preset.argv] };
    }
    if (preset.kind !== 'codex' || !record.agentSessionId) return preset;
    const remote = codexLaunch ? ['--remote', codexLaunch.endpoint] : [];
    if (codexLaunch?.activity) remote.push('--remote-auth-token-env', CODEX_RELAY_KEY_ENV);
    return { ...preset, argv: ['resume', record.agentSessionId, ...remote, ...preset.argv] };
  }
  private start(record: ProjectTerminal, size: TerminalSize, session: 'new' | 'resume', codexLaunch?: CodexLaunch): ProjectTerminal {
    let claudeActivity: ClaudeActivity | undefined;
    let antigravityActivity: AntigravityActivity | undefined;
    try {
      const report: ReportAgentActivity = (id, state) => this.updateAgentActivity(record.terminalId, record.instanceId, id, state);
      codexLaunch?.bind?.(report);
      let preset = this.launch(record, session, codexLaunch);
      // 已指定 settings 或参数分隔符时，保留用户的启动语义。
      if (preset.kind === 'claude' && record.agentSessionId && !preset.argv.some(arg => arg === '--' || arg === '--settings' || arg.startsWith('--settings='))) {
        claudeActivity = this.claudeActivity?.(record.agentSessionId, report);
        if (claudeActivity) preset = { ...preset, argv: ['--settings', claudeActivity.settings, ...preset.argv] };
      } else if (preset.kind === 'antigravity' && agentSessionTrackable(record.preset)) {
        antigravityActivity = this.antigravityActivity?.(report);
        if (antigravityActivity) preset = { ...preset, argv: ['--settings', antigravityActivity.settings, ...preset.argv] };
      }
      let process: TerminalProcess | undefined;
      const screen = new TerminalScreen(size, { pause: () => process?.pty.pause(), resume: () => process?.pty.resume() });
      try { process = this.createProcess(record.directory, preset, size, codexLaunch?.activity?.key); }
      catch (error) { screen.dispose(); throw error; }
      const runtime: TerminalRuntime = { terminalId: record.terminalId, process, screen, owner: null, listeners: new Set(), ...(claudeActivity ? { claudeActivity } : {}), ...(antigravityActivity ? { antigravityActivity } : {}), ...(codexLaunch?.activity ? { codexActivity: codexLaunch.activity } : {}) };
      this.runtimes.set(record.instanceId, runtime);
      process.onOutput = data => {
        try { screen.output(data); } catch { void this.end(record.terminalId, record.instanceId, 'user-ended'); }
        const current = this.get(record.terminalId);
        if (current.instanceId !== record.instanceId) return;
        // 元数据和工作台事件合并发布；绝不把输出放入事件。
        if (!runtime.metadataTimer) runtime.metadataTimer = setTimeout(() => {
          runtime.metadataTimer = undefined;
          const current = this.get(record.terminalId);
          if (current.instanceId !== record.instanceId) return;
          // 持续刷新的 CLI 会不断产生输出：查看中的终端不标未读，活动时间限频，状态不变时不发布事件，避免侧栏反复刷新。
          const now = Date.now();
          const unread = current.unread || now - (runtime.lastReadAt ?? 0) > VIEWING_MILLIS;
          if (unread !== current.unread || now - Date.parse(current.lastActivityAt) > ACTIVITY_MILLIS) {
            this.save({ ...current, unread, lastActivityAt: new Date(now).toISOString() });
          }
        }, 250);
      };
      screen.onNotification = () => {
        const current = this.get(record.terminalId);
        if (current.instanceId === record.instanceId) this.save({ ...current, unread: true, notificationCount: current.notificationCount + 1 });
      };
      screen.onOutput = (data, from, watermark, sequence) => { for (const listener of runtime.listeners) listener({ type: 'output', data, from, watermark, sequence }); };
      screen.onResize = (size, sequence) => { for (const listener of runtime.listeners) listener({ type: 'owner', ownerConnectionId: runtime.owner, size, sequence }); };
      // DA/DSR 等终端设备查询只由服务端权威终端应答，浏览器跟随者不回写。
      screen.terminal.onData(data => { if (terminalIsActive(this.get(record.terminalId).status)) process?.pty.write(data); });
      process.onExit = () => {
        if (!runtime.stopping) void this.end(record.terminalId, record.instanceId, runtime.endReason ?? 'process-exit');
      };
      return this.save({ ...record, status: 'running' });
    } catch (error) {
      claudeActivity?.close();
      antigravityActivity?.close();
      const failed = this.save({ ...record, status: 'failed', lastExit: { instanceId: record.instanceId, code: null, signal: null, reason: 'spawn-failed', occurredAt: new Date().toISOString() } });
      throw new TerminalError(400, `终端启动失败：${error instanceof Error ? error.message : String(error)}（${failed.title}）`);
    }
  }
  private editable(id: string): ProjectTerminal {
    const record = this.get(id);
    if (record.projectId !== null) this.requireProject(record.projectId);
    return record;
  }
  rename(id: string, title: string) { return this.save({ ...this.editable(id), title }); }
  read(id: string, instance: string) {
    const record = this.editable(id); this.assert(record, instance, 'read');
    const runtime = this.runtimes.get(instance); if (runtime) runtime.lastReadAt = Date.now();
    if (!record.unread && !record.notificationCount) return record;
    return this.save({ ...record, unread: false, notificationCount: 0 });
  }
  private assert(record: ProjectTerminal, instance: string, action: 'end' | 'read' | 'reopen' | 'close', confirm = false) {
    try { assertTerminalOperation(record, instance, action, confirm); } catch (error) { throw new TerminalError(409, (error as Error).message); }
  }
  end(id: string, instance: string, reason: TerminalExit['reason'] = 'user-ended'): Promise<ProjectTerminal> {
    const record = this.get(id); this.assert(record, instance, 'end');
    const runtime = this.runtimes.get(instance);
    if (!runtime) return Promise.resolve(this.save({ ...record, status: 'stop-unconfirmed' }));
    if (runtime.stopping) return runtime.stopping;
    this.screenPages.invalidate(instance);
    runtime.endReason = reason;
    runtime.claudeActivity?.close();
    runtime.antigravityActivity?.close();
    runtime.screen.resumeForStop();
    this.save({ ...record, status: 'stopping' });
    runtime.codexActivity?.close();
    runtime.stopping = (async () => {
      const stopped = await runtime.process.stop();
      await runtime.screen.drain();
      if (!stopped) return this.save({ ...this.get(id), status: 'stop-unconfirmed' });
      const result = runtime.process.result;
      const exit: TerminalExit = { instanceId: instance, code: result?.signal ? null : result?.exitCode ?? null,
        signal: result?.signal || null, reason, occurredAt: new Date().toISOString() };
      clearTimeout(runtime.metadataTimer); runtime.metadataTimer = undefined;
      runtime.process.dispose();
      const final = this.save({ ...this.get(id), status: 'exited', lastExit: exit, lastActivityAt: exit.occurredAt });
      for (const listener of runtime.listeners) listener({ type: 'exit', exit });
      // 终态保留一个有界权威画面供刷新查看；重开、关闭或服务退出时释放。
      return final;
    })().finally(() => { runtime.stopping = undefined; });
    return runtime.stopping;
  }
  async closeTerminal(id: string, instance: string, confirm: boolean) {
    let record = this.editable(id); this.assert(record, instance, 'close', confirm);
    if (terminalIsActive(record.status)) record = await this.end(id, instance);
    if (terminalIsActive(record.status)) throw new TerminalError(409, '尚未证实进程结束，终端保持打开。');
    this.release(instance); return this.save({ ...record, closedAt: new Date().toISOString() });
  }
  /** 重开（入口）：Codex 先确保 app-server 可用，新会话时在其中创建会话，再按 ID 接入。 */
  async reopenTerminal(id: string, instance: string, size: TerminalSize, mode: 'resume' | 'new' = 'resume'): Promise<ProjectTerminal> {
    const record = this.get(id);
    if (record.preset.kind === 'codex' && agentSessionTrackable(record.preset) && this.codexThreads) {
      this.assert(record, instance, 'reopen');
      const launch = await this.codexSession(this.originalDirectory(record), record.title, mode === 'resume' ? record.agentSessionId ?? null : null);
      try { return this.reopen(id, instance, size, mode, launch); }
      catch (error) { launch?.activity?.close(); throw error; }
    }
    return this.reopen(id, instance, size, mode);
  }
  /** 重开：用原目录与原命令创建新实例；coding agent 默认接回记录的会话，new 时开始新会话。 */
  reopen(id: string, instance: string, size: TerminalSize, mode: 'resume' | 'new' = 'resume', codexLaunch?: CodexLaunch) {
    if (this.closing) throw new TerminalError(409, '终端服务正在退出。');
    const record = this.get(id); this.assert(record, instance, 'reopen'); this.originalDirectory(record);
    this.release(instance);
    const now = new Date().toISOString();
    const trackable = agentSessionTrackable(record.preset);
    const resume = mode === 'resume' && trackable;
    // 新会话：Claude Code 换新 ID；Codex 使用刚在 app-server 中创建的会话（不可用时为空，开始未跟踪的新会话）。
    const agentSessionId = !trackable ? null
      : record.preset.kind === 'claude' ? (resume ? record.agentSessionId ?? null : randomUUID())
        : codexLaunch?.sessionId ?? (resume ? record.agentSessionId ?? null : null);
    const next = { ...record, instanceId: randomUUID(), status: 'starting' as const, closedAt: null, instanceStartedAt: now, lastActivityAt: now, unread: false, notificationCount: 0, agentSessionId };
    if (!this.repository.replace(next, instance)) throw new TerminalError(409, '终端实例已变更。');
    return this.start(next, size, resume ? 'resume' : 'new', codexLaunch);
  }
  private release(instance: string) {
    this.screenPages.invalidate(instance);
    const runtime = this.runtimes.get(instance); if (!runtime) return;
    runtime.process.dispose(); clearTimeout(runtime.metadataTimer); runtime.screen.dispose(); runtime.listeners.clear(); this.runtimes.delete(instance);
  }
  async endProject(projectId: string, reason: 'project-removed' | 'directory-removed' = 'project-removed'): Promise<void> {
    const results = await Promise.allSettled(this.repository.list(this.requireProject(projectId).projectId).filter(record => terminalIsActive(record.status)).map(async record => {
      const ended = await this.end(record.terminalId, record.instanceId, reason);
      if (terminalIsActive(ended.status)) throw new TerminalError(409, '项目终端停止尚未确认。');
    }));
    this.assertStopped(results);
  }
  async resetForTest(): Promise<void> { await this.stopRuntimes('project-removed'); }
  async close(): Promise<void> {
    this.closing = true; this.screenPages.clear(); this.unsubscribe(); await this.stopRuntimes('service-shutdown'); await this.codexThreads?.close();
  }
  private async stopRuntimes(reason: TerminalExit['reason']): Promise<void> {
    const results = await Promise.allSettled([...this.runtimes].map(async ([instance, runtime]) => {
      const record = this.get(runtime.terminalId);
      if (terminalIsActive(record.status)) await this.end(record.terminalId, instance, reason);
      if (terminalIsActive(this.get(record.terminalId).status)) throw new Error('终端进程停止尚未确认。');
      this.release(instance);
    }));
    this.assertStopped(results);
  }
  private assertStopped(results: PromiseSettledResult<unknown>[]): void {
    const failed = results.find(result => result.status === 'rejected');
    if (failed?.status === 'rejected') throw failed.reason;
  }
}

/** 终端名称：未指定时取预设名，最长 80 字。 */
function terminalTitle(input: CreateTerminal): string {
  return (input.title ?? (input.preset.kind === 'blank' ? '终端' : input.preset.kind === 'custom' ? input.preset.executable : input.preset.kind)).trim().slice(0, 80);
}
