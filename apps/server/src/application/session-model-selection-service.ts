import { createHash, randomUUID } from 'node:crypto';
import {
  GLOBAL_ASSISTANT_SESSION_ID,
  type CoordinatorModelConfig, type CoordinatorThinkingLevel, type SessionModelSelection, type SessionModelOptions,
  type SessionModelCommandResult, type SetSessionModel, type SetSessionThinkingLevel,
} from '@multivac/contracts';
import type { CoordinatorAdapter, CoordinatorSelectionSnapshot } from '../modules/sessions/coordinator-adapter.js';
import type { SessionSelectionRepository, StoredSessionSelection, StoredSelectionCommand } from '../modules/sessions/session-model-selection.js';
import { hasUnexpectedEndpointChange, sameSessionModelConfig as sameConfig } from '../modules/sessions/session-model-selection.js';
import { AssistantSessionServiceError, type AssistantSessionService } from './assistant-session-service.js';
import type { ModelSettingsService, ModelSettingsReadVersion } from './model-settings-service.js';
import type { ModelAccessService, ModelAccessReadVersion } from './model-access-service.js';
import type { AssistantOperationLock } from './assistant-operation-lock.js';

interface Options {
  adapter: CoordinatorAdapter;
  sessionService: AssistantSessionService;
  repository: SessionSelectionRepository;
  settings: ModelSettingsService;
  access?: ModelAccessService;
  lock: AssistantOperationLock;
  isRunning: () => boolean;
  /** 业务写操作前封存上下文压缩核对结果；查询不调用。 */
  beforeMutation?: () => void;
  onChanged?: (sessionId: string) => void;
  /** 选模所属会话；缺省为全局协调会话。 */
  sessionId?: string;
}
interface SelectionReadVersion { settings: ModelSettingsReadVersion; access?: ModelAccessReadVersion }
interface ProfileRefresh { model: CoordinatorModelConfig; version: SelectionReadVersion }

/**
 * 待换用新推理能力时预告的推理等级：关闭推理只剩 off；开启推理时 Pi 模型尚未换用，
 * 先给出通用等级，换用后以 Pi 实际支持的等级为准。
 */
const REASONING_PREVIEW_LEVELS: CoordinatorThinkingLevel[] = ['off', 'minimal', 'low', 'medium', 'high'];

function sameSession(snapshot: CoordinatorSelectionSnapshot, record: StoredSessionSelection): boolean {
  return snapshot.runtimeSessionId === record.runtimeSessionId && snapshot.runtimeSessionRef === record.runtimeSessionRef;
}

/** 只保存选择引用与无秘密命令；所有模型执行、等级归一化和 transcript 仍交给 Pi。 */
export class SessionModelSelectionService {
  private readonly sessionId: string;
  private displayCache: { key: string; expiresAt: number; value: SessionModelOptions } | undefined;

  constructor(private readonly options: Options) {
    this.sessionId = options.sessionId ?? GLOBAL_ASSISTANT_SESSION_ID;
  }

  async getOptions(): Promise<SessionModelOptions> {
    await this.initializeForRead();
    // 正常 GET 不占用发送和选模的操作锁；只有恢复账本时才写入。
    if (this.requireRecord().pending && !this.options.isRunning()) {
      await this.options.lock.run(() => this.reconcilePending());
    }
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const version = await this.readVersion();
        const record = this.requireRecord();
        const runtime = this.options.adapter.readModelSelection(this.sessionId, 'display');
        const key = this.displayKey(version, record, runtime);
        const cached = this.displayCache;
        if (key && cached?.key === key && Date.now() < cached.expiresAt) {
          this.assertVersionNow(version);
          return this.withRunning(structuredClone(cached.value));
        }
        this.displayCache = undefined;
        const { selection } = await this.inspect(record, { version, runtime });
        const { snapshot: settings } = await this.options.settings.getSessionSnapshot();
        const access = await this.options.access?.getSnapshot();
        await this.assertVersion(version);
        const running = this.options.isRunning();
        const value: SessionModelOptions = {
          selection, running, disabledReason: running ? '会话运行中（包含消息接收、重试与压缩），暂不能切换模型或推理等级。'
            : selection.availability.reason === 'SELECTION_RECOVERY_UNAVAILABLE' ? selection.availability.message : null,
          options: settings.profiles.map((profile) => ({
            profileId: profile.profileId, displayName: profile.displayName, provider: profile.provider, modelId: profile.modelId,
            availability: access?.availability.find((item) => item.profileId === profile.profileId) ?? settings.availability.find((item) => item.profileId === profile.profileId)!,
            connection: access?.checks.find((item) => item.profileId === profile.profileId) ?? null,
          })),
        };
        // 异步检查完成后再核对文件、内存、账本与版本，旧结果不能占用新版本缓存。
        if (key && key === this.displayKey(await this.readVersion()) && selection.availability.reason !== 'MODEL_STATE_CHANGED') {
          const now = Date.now();
          const expirations = access?.checks.flatMap(check => check.expiresAt && Date.parse(check.expiresAt) > now ? [Date.parse(check.expiresAt)] : []) ?? [];
          this.displayCache = { key, expiresAt: Math.min(now + 30_000, ...expirations), value: structuredClone(value) };
        } else if (key) {
          continue;
        }
        return this.withRunning(value);
      } catch (error) { this.displayCache = undefined; if (attempt === 2) throw error; }
    }
    throw new AssistantSessionServiceError('ASSISTANT_SESSION_UNAVAILABLE', '模型状态持续变化，无法读取一致快照。');
  }

  private selectionChanged(): void {
    this.displayCache = undefined;
    this.options.onChanged?.(this.sessionId);
  }

  private displayKey(version: SelectionReadVersion, record = this.requireRecord(),
    snapshot = this.options.adapter.readModelSelection(this.sessionId, 'display')): string | null {
    // 未提供真实输入版本的执行器或认证后端不启用展示缓存。
    if (!version.access) return null;
    if (!snapshot.ok || !snapshot.value.inspectionVersion) return null;
    return JSON.stringify([this.sessionId, record, version, snapshot.value]);
  }

  private withRunning(value: SessionModelOptions): SessionModelOptions {
    const running = this.options.isRunning();
    return { ...value, running, disabledReason: running
      ? '会话运行中（包含消息接收、重试与压缩），暂不能切换模型或推理等级。'
      : value.selection.availability.reason === 'SELECTION_RECOVERY_UNAVAILABLE' ? value.selection.availability.message : null };
  }

  /** 配置变更或运行结束后更新已打开的空闲会话；不初始化未打开的运行时。 */
  async refreshForIdle(): Promise<void> {
    await this.options.lock.run(async () => {
      if (!this.options.repository.getSelection(this.sessionId) || !this.options.adapter.readModelSelection(this.sessionId).ok) return;
      await this.refreshModelProfile();
    });
  }

  async validateForSend(): Promise<void> {
    // 调用方已持共享 handoff 锁；这里不重复获取锁。
    await this.reconcilePending();
    await this.refreshModelProfile();
    const { selection, profileRefresh } = await this.inspect(this.requireRecord());
    if (!selection.availability.available) throw new AssistantSessionServiceError(
      'ASSISTANT_SESSION_UNAVAILABLE', selection.availability.message ?? '会话选择当前不可用。',
    );
    if (profileRefresh && !this.options.isRunning()) throw new AssistantSessionServiceError(
      'ASSISTANT_SESSION_UNAVAILABLE', '模型配置正在更新，请重试发送。',
    );
  }

  /** 将首次准入版本带过异步引用复核；最终交接仍须在版本锁内再次调用此断言。 */
  async prepareForSend(): Promise<() => void> {
    const version = await this.readVersion();
    await this.validateForSend();
    await this.assertVersion(version);
    return () => this.assertVersionNow(version);
  }

  async withSelectionForSend<T>(dispatch: () => T): Promise<{ value: T }> {
    const version = await this.readVersion();
    await this.validateForSend();
    const record = this.requireRecord();
    return this.withVersion(version, async (assertCurrent) => {
      // base 同样复核 Pi 真实认证；不会因没有 profileId 跳过认证准入。
      const valid = await this.options.adapter.validateModelSelection(record.sessionId);
      if (!valid.ok || !valid.value) throw new AssistantSessionServiceError('ASSISTANT_SESSION_UNAVAILABLE', 'handoff 前 Pi 模型认证或能力已失效。');
      assertCurrent();
      const actual = this.options.adapter.readModelSelection(record.sessionId);
      if (!actual.ok || !sameSession(actual.value, record) || !actual.value.durable ||
        !sameConfig(actual.value.model, record.model) || this.requireRecord().revision !== record.revision) {
        throw new AssistantSessionServiceError('ASSISTANT_SESSION_UNAVAILABLE', 'handoff 前会话选择已变化。');
      }
      // 包装 promise，不在配置/凭据队列中等待整个 Turn；无 await 隔开最终复核和 handoff。
      return { value: dispatch() };
    });
  }

  /** 在父会话互斥区内冻结实际选择；空闲时先同步配置，再读取实际等级。 */
  async snapshotForChild(): Promise<CoordinatorModelConfig> {
    await this.initializeForRead();
    return this.options.lock.run(async () => {
      await this.reconcilePending();
      await this.refreshModelProfile();
      const version = await this.readVersion();
      const { selection, profileRefresh } = await this.inspect(this.requireRecord());
      if (profileRefresh) throw new AssistantSessionServiceError('ASSISTANT_SESSION_UNAVAILABLE',
        '父会话正在运行，模型配置尚待换用；请在本轮结束后重试，未创建子会话。');
      if (!selection.availability.available) throw new AssistantSessionServiceError(
        'ASSISTANT_SESSION_UNAVAILABLE',
        `无法继承父会话模型：${selection.availability.message ?? '当前选择不可用。'}`,
      );
      const record = this.requireRecord();
      return this.withVersion(version, async (assertCurrent) => {
        assertCurrent();
        const actual = this.options.adapter.readModelSelection(this.sessionId);
        if (record.pending || record.recoveryError || !actual.ok || !actual.value.durable ||
          !sameSession(actual.value, record) || !sameConfig(actual.value.model, record.model) ||
          this.requireRecord().revision !== record.revision ||
          !actual.value.availableThinkingLevels.includes(actual.value.model.thinkingLevel)) {
          throw new AssistantSessionServiceError('ASSISTANT_SESSION_UNAVAILABLE',
            '父会话实际模型或推理等级尚未安全对账，无法创建继承该设置的子会话。');
        }
        return { ...actual.value.model };
      });
    });
  }

  setModel(command: SetSessionModel) { return this.execute('model', command); }
  setThinkingLevel(command: SetSessionThinkingLevel) { return this.execute('thinking', command); }

  async getCommand(commandId: string): Promise<SessionModelCommandResult> {
    await this.initializeForRead();
    return this.options.lock.run(async () => {
      await this.reconcilePending();
      const record = this.options.repository.getSelectionCommand(commandId);
      return record?.result?.selection.sessionId === this.sessionId ? { ...record.result, replayed: true, selection: await this.selection() }
        : this.result(commandId, 'unknown', 'RESULT_UNKNOWN', true);
    });
  }

  private async execute(kind: 'model' | 'thinking', command: SetSessionModel | SetSessionThinkingLevel): Promise<SessionModelCommandResult> {
    await this.initializeForRead();
    if (command.sessionId !== this.sessionId) {
      throw new AssistantSessionServiceError('INVALID_REQUEST', '选模命令的 sessionId 与目标会话不一致。');
    }
    return this.options.lock.run(() => this.apply(kind, command));
  }

  /** 选模命令的受理与执行；调用方须已持有会话操作锁。 */
  private async apply(kind: 'model' | 'thinking', command: SetSessionModel | SetSessionThinkingLevel, automatic?: ProfileRefresh): Promise<SessionModelCommandResult> {
    this.options.beforeMutation?.();
    const fingerprint = createHash('sha256').update(JSON.stringify({
      kind, commandId: command.commandId, sessionId: command.sessionId, revision: command.revision,
      profileId: 'profileId' in command ? command.profileId : null,
      thinkingLevel: 'thinkingLevel' in command ? command.thinkingLevel : null,
    })).digest('hex');
    const existing = this.options.repository.getSelectionCommand(command.commandId);
    if (existing) {
      if (existing.fingerprint !== fingerprint) return this.result(command.commandId, 'failed', 'COMMAND_ID_CONFLICT', true);
      await this.reconcilePending();
      const reconciled = this.options.repository.getSelectionCommand(command.commandId);
      return reconciled?.result ? { ...reconciled.result, replayed: true, selection: await this.selection() }
        : this.result(command.commandId, 'unknown', 'RESULT_UNKNOWN', true);
    }
    await this.reconcilePending();
    // 调整推理等级前先换用已保存配置。客户端 revision 仍以换用前为准。
    const revisionBefore = this.requireRecord().revision;
    const refreshed = kind === 'thinking' && await this.refreshModelProfile();
    const current = this.requireRecord();
    const selection = await this.selection();
    const expectedRevision = refreshed ? revisionBefore : current.revision;
    let rejection: string | null = command.revision !== expectedRevision ? 'SELECTION_REVISION_CONFLICT'
      : this.options.isRunning() ? 'SESSION_RUNNING'
        : current.pending || current.recoveryError || selection.availability.reason === 'SELECTION_RECOVERY_UNAVAILABLE' ? 'SELECTION_RECOVERY_UNAVAILABLE' : null;
    let target = current.model;
    let targetVersion: SelectionReadVersion | undefined;
    if (!rejection) {
      try {
        targetVersion = automatic?.version ?? await this.readVersion();
        if (automatic) {
          target = automatic.model;
        } else if ('profileId' in command) {
          const configured = await this.options.settings.getModelProfileRuntimeConfig(command.profileId, { assertAdmission: () => this.assertVersionNow(targetVersion!), applyDefaultThinking: true });
          target = { ...configured, thinkingLevel: configured.thinkingLevel ?? selection.thinkingLevel };
        } else {
          if (!selection.availability.available) rejection = 'MODEL_UNAVAILABLE';
          else if (!selection.availableThinkingLevels.includes(command.thinkingLevel)) rejection = 'THINKING_LEVEL_UNAVAILABLE';
          target = { ...current.model, thinkingLevel: command.thinkingLevel };
        }
        await this.assertVersion(targetVersion);
      } catch { rejection = 'MODEL_UNAVAILABLE'; }
    }
    const ledger: StoredSelectionCommand = { commandId: command.commandId, fingerprint, result: null };
    if (rejection || (selection.availability.available && sameConfig(target, current.model) && target.thinkingLevel === selection.thinkingLevel)) {
      const result = await this.result(command.commandId, rejection ? 'failed' : 'succeeded', rejection);
      const storageFailure = await this.begin(current, { ...ledger, result }, current);
      if (storageFailure) return storageFailure;
      return result;
    }
    const thinkingOverride = automatic ? undefined : kind === 'thinking';
    const begun: StoredSessionSelection = { ...current, revision: current.revision + 1,
      pending: { commandId: command.commandId, previous: current.model, target,
        ...(thinkingOverride === undefined ? {} : { thinkingOverride }) }, recoveryError: null };
    // 提交失败时绝不调用 Pi；提交后的未知窗口只核对同一意图，不再派发 setter。
    const storageFailure = await this.begin(begun, ledger, current);
    if (storageFailure) return storageFailure;
    let failure: string | null = null;
    try {
      const changed = await this.withVersion(targetVersion!, async (assertCurrent) => {
        assertCurrent();
        return 'profileId' in command
          ? this.options.adapter.setModel(command.sessionId, target, assertCurrent)
          : this.options.adapter.setThinkingLevel(command.sessionId, command.thinkingLevel, assertCurrent);
      });
      if (!changed.ok) failure = 'PI_SELECTION_FAILED';
    } catch { failure = 'PI_SELECTION_FAILED'; }
    const actual = this.options.adapter.readModelSelection(command.sessionId);
    const matched = actual.ok && sameSession(actual.value, current) && actual.value.durable &&
      (sameConfig(actual.value.model, target) || sameConfig(actual.value.model, current.model));
    const finished: StoredSessionSelection = { ...begun,
      model: actual.ok && sameSession(actual.value, current) ? actual.value.model : current.model,
      pending: matched ? null : begun.pending,
      recoveryError: matched ? null : 'Pi 实际模型与持久化选择尚未安全对账，禁止发送。',
    };
    if (!matched || !actual.ok || !sameConfig(actual.value.model, target) ||
      (!('profileId' in command) && actual.value.model.thinkingLevel !== command.thinkingLevel)) failure ??= 'SELECTION_RECOVERY_UNAVAILABLE';
    if (!failure && thinkingOverride !== undefined) finished.thinkingOverride = thinkingOverride;
    const result = await this.result(command.commandId, failure ? 'failed' : 'succeeded', failure, false, finished);
    if (result.status === 'succeeded' && !result.selection.availability.available) {
      result.status = 'failed'; result.error = 'MODEL_UNAVAILABLE';
    }
    try {
      this.options.repository.finishSelection(finished, { ...ledger, result });
      this.selectionChanged();
    }
    catch {
      this.notifyCommittedChange(begun);
      return this.result(command.commandId, 'unknown', 'SELECTION_STORAGE_FAILED', false, {
        ...finished, pending: begun.pending, recoveryError: 'Pi 可能已切换，但系统保存失败；只允许读取对账，禁止自动重发。',
      });
    }
    // 保存后再次检查当前 auth/config；不能因 setter 成功就伪造可用状态。
    return { ...result, selection: await this.selection() };
  }

  /** 已绑定配置的修改沿用选模账本，在会话空闲时换用。调用方须持会话操作锁。 */
  private async refreshModelProfile(): Promise<boolean> {
    if (this.options.isRunning()) return false;
    const record = this.requireRecord();
    if (record.model.source !== 'controlled' || !record.model.profileId || record.pending || record.recoveryError) return false;
    const configured = await this.options.settings.getProfileSelectionConfig(record.model.profileId);
    if (!configured) return false;
    const { reasoning: _reasoning, imageInput: _imageInput, nativeWebSearch: _nativeWebSearch, contextWindow: _window, ...current } = record.model;
    const { defaultThinkingLevel, ...saved } = configured;
    const level = record.thinkingOverride === false ? defaultThinkingLevel ?? current.thinkingLevel : current.thinkingLevel;
    if (sameConfig({ ...current, ...saved }, record.model) && level === current.thinkingLevel) return false;
    const { profileRefresh } = await this.inspect(record);
    if (!profileRefresh) return false;
    const result = await this.apply('model', {
      commandId: `model-profile-refresh:${randomUUID()}`,
      sessionId: this.sessionId,
      profileId: record.model.profileId,
      revision: record.revision,
    }, profileRefresh);
    if (result.status !== 'succeeded') throw new AssistantSessionServiceError(
      'ASSISTANT_SESSION_UNAVAILABLE', '模型配置尚未成功换用，消息未发送；请核对模型配置或原选模操作后重试。',
    );
    return true;
  }

  private async reconcilePending(): Promise<void> {
    const record = this.requireRecord();
    if (!record.pending || this.options.isRunning()) return;
    const actual = this.options.adapter.readModelSelection(record.sessionId);
    if (!actual.ok || !sameSession(actual.value, record) || !actual.value.durable ||
      (!sameConfig(actual.value.model, record.pending.previous) && !sameConfig(actual.value.model, record.pending.target))) return;
    const command = this.options.repository.getSelectionCommand(record.pending.commandId);
    if (!command) return;
    const appliedOverride = sameConfig(actual.value.model, record.pending.target) &&
      (record.pending.thinkingOverride === false || actual.value.model.thinkingLevel === record.pending.target.thinkingLevel)
      ? record.pending.thinkingOverride : undefined;
    const reconciled = { ...record, model: actual.value.model, pending: null, recoveryError: null,
      ...(appliedOverride === undefined ? {} : { thinkingOverride: appliedOverride }) };
    const result = await this.result(command.commandId, 'failed', 'SELECTION_INTERRUPTED', false, reconciled);
    // 仅账本对账：重启、重复 GET 和事件恢复不调用任何 Pi setter。
    this.options.repository.finishSelection(reconciled, { ...command, result });
    this.selectionChanged();
  }

  /** 存储可能已提交后才报错；只读核实事实变化后通知，不借机重试写入。 */
  private notifyCommittedChange(previous: StoredSessionSelection): void {
    try {
      const actual = this.options.repository.getSelection(this.sessionId);
      if (actual && JSON.stringify(actual) !== JSON.stringify(previous)) this.selectionChanged();
    } catch { /* 无法证明已提交时保留未知，由原命令只读对账。 */ }
  }

  private async begin(selection: StoredSessionSelection, command: StoredSelectionCommand, previous: StoredSessionSelection): Promise<SessionModelCommandResult | null> {
    try {
      this.options.repository.beginSelection(selection, command);
      if (JSON.stringify(selection) !== JSON.stringify(previous)) this.selectionChanged();
      return null;
    } catch {
      let unknown = true;
      try { unknown = Boolean(this.options.repository.getSelectionCommand(command.commandId)); } catch { /* 读取失败时保持未知，不派发 Pi。 */ }
      this.notifyCommittedChange(previous);
      return this.result(command.commandId, unknown ? 'unknown' : 'failed', 'SELECTION_STORAGE_FAILED', false,
        unknown ? { ...selection, recoveryError: '模型选择意图的保存结果未知；禁止发送，只允许读取原命令对账。' } : previous);
    }
  }

  private async initializeForRead(): Promise<void> {
    try { await this.options.sessionService.initialize(); }
    catch (error) {
      // 恢复歧义或模型被移除时仍公开原引用与不可用状态，管理接口继续可用。
      if (!(error instanceof AssistantSessionServiceError) || !this.options.repository.getSelection(this.sessionId)) throw error;
    }
  }

  private requireRecord(): StoredSessionSelection {
    const record = this.options.repository.getSelection(this.sessionId);
    if (!record || record.sessionId !== this.sessionId) throw new AssistantSessionServiceError('ASSISTANT_SESSION_UNAVAILABLE', '模型选择账本尚未建立或会话身份不一致。');
    return record;
  }

  private async selection(record = this.requireRecord()): Promise<SessionModelSelection> {
    return (await this.inspect(record)).selection;
  }

  /** 读取公开选择，并给出当前配置版本下同一 profileId 的换用目标。 */
  private async inspect(record: StoredSessionSelection, display?: {
    version: SelectionReadVersion;
    runtime: ReturnType<CoordinatorAdapter['readModelSelection']>;
  }): Promise<{
    selection: SessionModelSelection;
    profileRefresh: ProfileRefresh | null;
  }> {
    let profileRefresh: ProfileRefresh | null = null;
    let version = display?.version;
    try { version ??= await this.readVersion(); } catch { /* 不能读取版本时只公布不可用引用。 */ }
    const snapshot = display?.runtime ?? this.options.adapter.readModelSelection(record.sessionId);
    const actual = snapshot.ok && sameSession(snapshot.value, record) ? snapshot.value.model : record.model;
    let reason: string | null = record.pending || record.recoveryError || !snapshot.ok || !sameSession(snapshot.value, record) || !snapshot.value.durable ||
      !sameConfig(actual, record.model) ? 'SELECTION_RECOVERY_UNAVAILABLE' : null;
    let message: string | null = reason ? record.recoveryError ?? 'Pi 实际选择与系统引用未安全对账，禁止发送。' : null;
    if (!reason && record.model.source === 'controlled' && record.model.profileId && version) {
      try {
        const configured = await this.options.settings.getModelProfileRuntimeConfig(record.model.profileId,
          { assertAdmission: () => this.assertVersionNow(version!), applyDefaultThinking: record.thinkingOverride === false ? 'if-supported' : false });
        const target = { ...configured, thinkingLevel: configured.thinkingLevel ?? actual.thinkingLevel };
        if (hasUnexpectedEndpointChange(actual, target)) {
          reason = 'PROFILE_CONFIGURATION_CHANGED'; message = '认证解析出的端点与已保存配置不一致，请核对模型端点和认证。';
        } else if (!sameConfig(target, actual) || target.thinkingLevel !== actual.thinkingLevel) {
          profileRefresh = { model: target, version };
        }
      } catch { reason = 'MODEL_UNAVAILABLE'; message = '选中模型配置或认证已失效；引用已保留，请修复或明确选择其他模型。'; }
    }
    // 由 Pi setter 验证换用目标。发送前还会核对新快照。
    // 运行中的会话仍使用原模型，继续验证原快照。
    if (!reason && (!profileRefresh || this.options.isRunning())) {
      const valid = await this.options.adapter.validateModelSelection(record.sessionId);
      if (!valid.ok || !valid.value) { reason = 'PI_MODEL_UNAVAILABLE'; message = '当前 Pi 模型的认证、能力或端点已变化，禁止发送；请明确重新选择或修复。'; }
    }
    try {
      if (!version) throw new Error('version unavailable');
      await this.assertVersion(version);
    } catch {
      reason = 'MODEL_STATE_CHANGED'; message = '模型配置或认证在检查期间变化，当前结果不可用于发送，请重新读取。';
    }
    const currentLevels = snapshot.ok && sameSession(snapshot.value, record) ? snapshot.value.availableThinkingLevels : [];
    if (reason) profileRefresh = null;
    return {
      profileRefresh,
      selection: {
        sessionId: this.sessionId, profileId: record.model.profileId ?? null,
        source: record.model.source ?? 'base', provider: actual.provider, modelId: actual.modelId,
        thinkingLevel: actual.thinkingLevel, revision: record.revision,
        availableThinkingLevels: !profileRefresh || profileRefresh.model.reasoning === actual.reasoning ? currentLevels
          : profileRefresh.model.reasoning === false ? ['off'] : currentLevels.length > 1 ? currentLevels : REASONING_PREVIEW_LEVELS,
        availability: { available: reason === null, reason, message },
      },
    };
  }

  private async readVersion(): Promise<SelectionReadVersion> {
    await this.options.settings.getConfigurationForAccess();
    const settings = this.options.settings.readVersion();
    const access = await this.options.access?.readVersion();
    this.options.settings.assertReadVersion(settings);
    return { settings, ...(access ? { access } : {}) };
  }
  private assertVersionNow(version: SelectionReadVersion): void {
    this.options.settings.assertReadVersion(version.settings);
    if (version.access) this.options.access!.assertReadVersionNow(version.access);
  }
  private async assertVersion(version: SelectionReadVersion): Promise<void> {
    if (version.access) {
      const current = await this.options.access!.readVersion();
      if (current.credentialVersion !== version.access.credentialVersion || current.credentialRevision !== version.access.credentialRevision ||
        current.environmentPresence !== version.access.environmentPresence) throw new Error('authentication version changed');
    }
    this.assertVersionNow(version);
  }
  private withVersion<T>(version: SelectionReadVersion, operation: (assertCurrent: () => void) => Promise<T>): Promise<T> {
    return this.options.settings.withReadVersion(version.settings, async () => {
      if (version.access) return this.options.access!.withReadVersion(version.access, async (assertAuth) => {
        const assertCurrent = () => { assertAuth(); this.options.settings.assertReadVersion(version.settings); };
        assertCurrent(); return operation(assertCurrent);
      });
      return operation(() => this.assertVersionNow(version));
    });
  }

  private async result(commandId: string, status: SessionModelCommandResult['status'], error: string | null,
    replayed = false, record?: StoredSessionSelection): Promise<SessionModelCommandResult> {
    return { commandId, status, error, replayed, effectiveFrom: 'next-turn', selection: await this.selection(record) };
  }
}
