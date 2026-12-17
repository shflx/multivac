import {
  AlertCircle,
  ChevronRight,
  CircleOff,
  Cpu,
  LoaderCircle,
  Pencil,
  Plus,
  RefreshCw,
  Trash2,
} from 'lucide-react';
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import type {
  DeleteModelProfile,
  ModelAvailability,
  ModelProfile,
  ModelProfileInput,
  ModelSettingsSnapshot,
  SaveModelSettings,
  SetDefaultModel,
} from '@multivac/contracts';
import { newCommandId } from '../../data/command-id.js';
import {
  ModelSettingsApiError,
  deleteModelProfile,
  getModelSettings,
  saveModelSettings,
  setDefaultModel,
} from '../../data/model-settings-api.js';
import { useConfirm } from '../../components/confirm-card.js';
import { Tooltip } from '../../components/tooltip.js';
import { useSavedFlash } from '../../components/saved-mark.js';
import { ModelAccessPanel } from './model-access-panel.js';
import { ModelFormActions, ModelProfileForm, modelProfileSaveDisabled } from './model-profile-form.js';
import { ModelSection, type ModelSavedPart } from './model-section.js';
import {
  authenticationTypeLabel,
  availabilityFor,
  availabilityView,
  defaultModelWarning,
  protocolLabel,
  reasoningLabel,
  imageInputLabel,
  nativeSearchLabel,
  contextWindowLabel,
  THINKING_LEVEL_LABELS,
  type AvailabilityView,
} from './model-profile-view.js';
import { getModelAccess, MODEL_ACCESS_MESSAGES, ModelAccessApiError } from '../../data/model-access-api.js';
import { admitAccessSnapshot, mergeModelSettings } from './model-settings-view-state.js';

const EMPTY_DRAFT: ModelProfileInput = {
  profileId: '',
  displayName: '',
  provider: '',
  modelId: '',
  protocol: 'openai-responses',
  endpoint: null,
  reasoning: 'auto',
  imageInput: 'auto',
};

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : '模型设置操作失败。';
}

function resultUnknown(error: unknown): boolean {
  return error instanceof ModelSettingsApiError &&
    (error.status === 0 || error.code === 'RESULT_UNKNOWN');
}

export interface ModelSettingsPageProps {
  onDirtyChange: (dirty: boolean) => void;
  onBusyChange: (busy: boolean) => void;
  discardSignal: number;
  active: boolean;
}

type PendingModelCommand =
  | {
      kind: 'save';
      command: SaveModelSettings;
      submittedDraft: ModelProfileInput;
      editVersion: number;
    }
  | {
      kind: 'default';
      command: SetDefaultModel;
    }
  | {
      kind: 'delete';
      command: DeleteModelProfile;
    };

interface OperationIssue {
  message: string;
  action: 'retry' | 'reload-preserve' | null;
}

export function ModelSettingsPage({
  onDirtyChange,
  onBusyChange,
  discardSignal,
  active,
}: ModelSettingsPageProps) {
  const [snapshot, setSnapshot] = useState<ModelSettingsSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [operationIssue, setOperationIssue] = useState<OperationIssue | null>(null);
  const [selectedProfileId, setSelectedProfileId] = useState<string | null>(null);
  const [draft, setDraft] = useState<ModelProfileInput | null>(null);
  const [creating, setCreating] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [accessBusy, setAccessBusy] = useState(false);
  const confirm = useConfirm();
  const saved = useSavedFlash<ModelSavedPart>();
  const pageRef = useRef<HTMLDivElement | null>(null);
  const editButtonRef = useRef<HTMLButtonElement | null>(null);
  const [pendingCommand, setPendingCommand] = useState<PendingModelCommand | null>(null);
  const editVersionRef = useRef(0);
  const draftRevisionRef = useRef(0);
  const loadRequestRef = useRef(0);
  const [accessSnapshot, setAccessSnapshot] = useState<import('@multivac/contracts').ModelAccessSnapshot | null>(null);
  const [accessIssue, setAccessIssue] = useState<string | null>(null);
  const [configSyncIssue, setConfigSyncIssue] = useState<string | null>(null);
  const accessRef = useRef<import('@multivac/contracts').ModelAccessSnapshot | null>(null);
  const modelsRef = useRef<ModelSettingsSnapshot | null>(null);
  const accessRequestRef = useRef<Promise<void> | null>(null);
  const configSyncRequestRef = useRef<Promise<void> | null>(null);
  const acceptModelSnapshot = useCallback((next: ModelSettingsSnapshot) => {
    const merged = mergeModelSettings(modelsRef.current, next, accessRef.current);
    modelsRef.current = merged;
    setSnapshot(merged);
    return merged;
  }, []);
  const acceptAccessSnapshot = useCallback((next: import('@multivac/contracts').ModelAccessSnapshot) => {
    const accepted = admitAccessSnapshot(accessRef.current, next);
    if (accepted === accessRef.current) return;
    accessRef.current = accepted;
    setAccessSnapshot(accepted);
    if (modelsRef.current) acceptModelSnapshot(modelsRef.current);
  }, [acceptModelSnapshot]);
  useEffect(() => {
    const deadlines = accessSnapshot?.checks.filter((check) => check.status !== 'expired' && check.status !== 'invalidated')
      .map((check) => check.expiresAt === null ? NaN : Date.parse(check.expiresAt)).filter(Number.isFinite) ?? [];
    if (deadlines.length === 0) return;
    const timer = setTimeout(() => { if (accessRef.current) acceptAccessSnapshot(accessRef.current); },
      Math.max(0, Math.min(...deadlines) - Date.now()) + 1);
    return () => clearTimeout(timer);
  }, [accessSnapshot, acceptAccessSnapshot]);
  const syncModelSettings = useCallback(() => {
    if (!modelsRef.current || !accessRef.current || modelsRef.current.revision >= accessRef.current.revision) {
      setConfigSyncIssue(null);
      return;
    }
    if (configSyncRequestRef.current) return;

    // 轮询发现新版配置时只更新已保存的快照，保留草稿及其原始版本。
    configSyncRequestRef.current = getModelSettings(AbortSignal.timeout(25_000)).then((next) => {
      acceptModelSnapshot(next);
      setConfigSyncIssue(null);
    }).catch(() => {
      setConfigSyncIssue('模型配置同步失败，请重试读取认证状态。');
    }).finally(() => { configSyncRequestRef.current = null; });
  }, [acceptModelSnapshot]);
  const loadAccess = useCallback(() => {
    if (accessRequestRef.current) return accessRequestRef.current;
    const request = getModelAccess().then((next) => {
      acceptAccessSnapshot(next);
      setAccessIssue(null);
      syncModelSettings();
    }).catch((error: unknown) => {
      setAccessIssue(error instanceof ModelAccessApiError ? error.message : MODEL_ACCESS_MESSAGES.ACCESS_UNAVAILABLE);
    }).finally(() => { if (accessRequestRef.current === request) accessRequestRef.current = null; });
    accessRequestRef.current = request;
    return request;
  }, [acceptAccessSnapshot, syncModelSettings]);
  const refreshAccess = useCallback(async () => {
    if (accessRequestRef.current) await accessRequestRef.current;
    await loadAccess();
  }, [loadAccess]);
  useEffect(() => {
    if (!active) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => { await loadAccess(); if (!stopped) timer = setTimeout(() => void poll(), 1000); };
    void poll();
    return () => { stopped = true; if (timer) clearTimeout(timer); };
  }, [active, loadAccess]);
  const handledDiscardSignalRef = useRef(discardSignal);
  const commandLocked = saving || accessBusy || pendingCommand !== null;
  const formId = useId();

  const load = useCallback(async () => {
    const requestId = ++loadRequestRef.current;
    setLoading(true);
    setLoadError(null);
    try {
      const next = await getModelSettings();
      if (requestId !== loadRequestRef.current) return;
      acceptModelSnapshot(next);
      setSelectedProfileId((current) =>
        current && next.profiles.some((profile) => profile.profileId === current)
          ? current
          : next.defaultProfileId ?? next.profiles[0]?.profileId ?? null,
      );
    } catch (error) {
      if (requestId !== loadRequestRef.current) return;
      setLoadError(errorMessage(error));
    } finally {
      if (requestId === loadRequestRef.current) setLoading(false);
    }
  }, [acceptModelSnapshot]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (discardSignal === handledDiscardSignalRef.current) return;
    handledDiscardSignalRef.current = discardSignal;
    editVersionRef.current += 1;
    setDraft(null);
    setCreating(false);
    setDirty(false);
    setOperationIssue(null);
    void load();
  }, [discardSignal, load]);

  useEffect(() => {
    onDirtyChange(dirty);
  }, [dirty, onDirtyChange]);

  useEffect(() => {
    onBusyChange(saving || accessBusy);
  }, [accessBusy, onBusyChange, saving]);

  useEffect(() => {
    if (!dirty && pendingCommand === null) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty, pendingCommand]);

  const selected = useMemo(
    () => snapshot?.profiles.find((profile) => profile.profileId === selectedProfileId) ?? null,
    [selectedProfileId, snapshot],
  );
  const selectedAvailability = snapshot && selected
    ? availabilityFor(snapshot, selected.profileId)
    : undefined;
  // 按列表里的配置计数：认证快照可能暂时带着别的版本的条目。
  const availableCount = snapshot?.profiles
    .filter((profile) => availabilityFor(snapshot, profile.profileId)?.available).length ?? 0;

  /**
   * 结束编辑（取消或保存成功）后焦点回到“编辑”（按原型）。“编辑”在退出编辑、重新渲染后才出现，
   * 所以先记下请求，等草稿清空的这次提交后再移动焦点；只在页面可见、焦点还在本页或已落到 body 时移动，
   * 不抢用户已经移到别处（如侧栏）的焦点。
   */
  const focusEditRequestRef = useRef(false);
  function returnFocusToEdit(): void {
    focusEditRequestRef.current = true;
  }
  useEffect(() => {
    if (!focusEditRequestRef.current || draft) return;
    focusEditRequestRef.current = false;
    const focused = document.activeElement;
    if (!active || (focused && focused !== document.body && !pageRef.current?.contains(focused))) return;
    editButtonRef.current?.focus({ preventScroll: true });
  }, [active, draft]);

  /** 切换配置或新建前：有未保存的更改时先经确认卡确认；保存或设默认进行中时不切换。 */
  async function confirmDiscard(): Promise<boolean> {
    if (commandLocked) return false;
    if (!dirty) return true;
    return confirm({
      title: '放弃未保存的更改？',
      description: '当前模型配置有未保存的更改，继续后这些更改会丢失。',
      tone: 'danger',
      confirmLabel: '放弃更改',
      cancelLabel: '继续编辑',
    });
  }

  async function chooseProfile(profileId: string): Promise<void> {
    if (profileId === selectedProfileId && !creating) return;
    if (!await confirmDiscard()) return;
    setSelectedProfileId(profileId);
    setDraft(null);
    setCreating(false);
    setDirty(false);
    editVersionRef.current += 1;
    setOperationIssue(null);
  }

  function startEdit(): void {
    if (!selected || !snapshot) return;
    draftRevisionRef.current = snapshot.revision;
    setDraft({
      profileId: selected.profileId,
      displayName: selected.displayName,
      provider: selected.provider,
      modelId: selected.modelId,
      protocol: selected.protocol,
      endpoint: selected.endpoint,
      reasoning: selected.reasoning,
      nativeWebSearch: selected.nativeWebSearch ?? false,
      imageInput: selected.imageInput ?? 'auto',
      ...(selected.contextWindow !== undefined ? { contextWindow: selected.contextWindow } : {}),
      ...(selected.defaultThinkingLevel !== undefined ? { defaultThinkingLevel: selected.defaultThinkingLevel } : {}),
    });
    setCreating(false);
    setDirty(false);
    editVersionRef.current += 1;
    setOperationIssue(null);
  }

  async function startCreate(): Promise<void> {
    if (!snapshot || !await confirmDiscard()) return;
    draftRevisionRef.current = modelsRef.current?.revision ?? snapshot.revision;
    setDraft({ ...EMPTY_DRAFT });
    setCreating(true);
    setDirty(false);
    editVersionRef.current += 1;
    setOperationIssue(null);
  }

  function updateDraft<K extends keyof ModelProfileInput>(key: K, value: ModelProfileInput[K]): void {
    setDraft((current) => current ? { ...current, [key]: value,
      ...(['provider', 'modelId', 'protocol', 'endpoint'].includes(key) && current[key] !== value ? { nativeWebSearch: false } : {}) } : current);
    editVersionRef.current += 1;
    setDirty(true);
    setOperationIssue(null);
  }

  function discard(): void {
    setDraft(null);
    setCreating(false);
    setDirty(false);
    editVersionRef.current += 1;
    setOperationIssue(null);
    returnFocusToEdit();
  }

  async function submitSave(retry?: Extract<PendingModelCommand, { kind: 'save' }>): Promise<void> {
    if (!snapshot || (!draft && !retry) || saving) return;
    const pending = retry ?? {
      kind: 'save' as const,
      command: {
        commandId: newCommandId(),
        revision: draftRevisionRef.current,
        profile: structuredClone(draft!),
      },
      submittedDraft: structuredClone(draft!),
      editVersion: editVersionRef.current,
    };
    if (!retry) {
      const { profile } = pending.command;
      const current = modelsRef.current?.profiles.find(item => item.profileId === profile.profileId.trim());
      const provider = profile.provider.trim();
      const endpoint = profile.endpoint?.trim() || null;
      if (current && (current.provider !== provider || current.endpoint !== endpoint)) {
        const confirmed = await confirm({
          title: '更改模型请求地址？',
          description: '使用此配置的会话将从下一轮起把请求和相关对话历史发送到新的服务商或端点。',
          details: [endpoint ? `新的接入配置为 ${provider}（${endpoint}）。` : `新的接入配置将使用 ${provider} 的默认地址。`],
          confirmLabel: '确认并保存',
          cancelLabel: '继续编辑',
        });
        if (!confirmed || pending.editVersion !== editVersionRef.current) return;
      }
      setDirty(false);
    }
    setPendingCommand(pending);
    setSaving(true);
    setOperationIssue(null);
    try {
      const next = await saveModelSettings(pending.command);
      acceptModelSnapshot(next);
      setSelectedProfileId(pending.submittedDraft.profileId.trim());
      setPendingCommand(null);
      saved.flash('config');
      void refreshAccess();
      if (editVersionRef.current === pending.editVersion) {
        setDraft(null);
        setCreating(false);
        setDirty(false);
        returnFocusToEdit();
      }
    } catch (error) {
      if (resultUnknown(error)) {
        setOperationIssue({ message: errorMessage(error), action: 'retry' });
      } else if (
        error instanceof ModelSettingsApiError &&
        error.code === 'MODEL_SETTINGS_CONFLICT'
      ) {
        setPendingCommand(null);
        setDirty(true);
        setOperationIssue({
          message: '服务端配置已更新。重新加载会保留当前草稿，之后可再次保存。',
          action: 'reload-preserve',
        });
      } else {
        setPendingCommand(null);
        setDirty(true);
        setOperationIssue({ message: errorMessage(error), action: null });
      }
    } finally {
      setSaving(false);
    }
  }

  async function submitDefault(
    retry?: Extract<PendingModelCommand, { kind: 'default' }>,
  ): Promise<void> {
    if (!snapshot || !selected || saving) return;
    const pending = retry ?? {
      kind: 'default' as const,
      command: {
        commandId: newCommandId(),
        revision: snapshot.revision,
        profileId: selected.profileId,
      },
    };
    setPendingCommand(pending);
    setSaving(true);
    setOperationIssue(null);
    try {
      acceptModelSnapshot(await setDefaultModel(pending.command));
      setPendingCommand(null);
      void refreshAccess();
    } catch (error) {
      if (resultUnknown(error)) {
        setOperationIssue({ message: errorMessage(error), action: 'retry' });
      } else if (
        error instanceof ModelSettingsApiError &&
        error.code === 'MODEL_SETTINGS_CONFLICT'
      ) {
        setPendingCommand(null);
        setOperationIssue({
          message: '服务端配置已更新，请重新加载后再次设置默认模型。',
          action: 'reload-preserve',
        });
      } else {
        setPendingCommand(null);
        setOperationIssue({ message: errorMessage(error), action: null });
      }
    } finally {
      setSaving(false);
    }
  }

  async function submitDelete(
    retry?: Extract<PendingModelCommand, { kind: 'delete' }>,
  ): Promise<void> {
    if (!snapshot || (!selected && !retry) || saving) return;
    let pending = retry;
    if (!pending) {
      const target = selected!;
      const isDefault = snapshot.defaultProfileId === target.profileId;
      const confirmed = await confirm({
        title: `删除模型「${target.displayName}」`,
        description: '删除后该配置将从模型列表中移除，新建会话和智能体不能再选择它。',
        details: [
          ...(isDefault ? ['该配置当前为全局默认模型，删除后将取消默认模型设置，不会自动切换到其他模型。'] : []),
          '不会删除提供方的 API Key；已有会话与智能体记录会保留（引用失效时提示核对）。',
        ],
        icon: Trash2,
        tone: 'danger',
        confirmLabel: '删除',
        cancelLabel: '取消',
      });
      if (!confirmed) return;
      pending = {
        kind: 'delete' as const,
        command: {
          commandId: newCommandId(),
          revision: modelsRef.current?.revision ?? snapshot.revision,
          profileId: target.profileId,
        },
      };
    }
    const previousProfiles = modelsRef.current?.profiles ?? snapshot.profiles;
    const removedIndex = previousProfiles.findIndex(
      (profile) => profile.profileId === pending.command.profileId,
    );
    setPendingCommand(pending);
    setSaving(true);
    setOperationIssue(null);
    try {
      const next = await deleteModelProfile(pending.command);
      acceptModelSnapshot(next);
      setSelectedProfileId((current) => {
        if (current && next.profiles.some((profile) => profile.profileId === current)) return current;
        const fallback = removedIndex >= 0
          ? next.profiles[Math.min(removedIndex, next.profiles.length - 1)]?.profileId
          : undefined;
        return fallback ?? next.defaultProfileId ?? next.profiles[0]?.profileId ?? null;
      });
      setPendingCommand(null);
      void refreshAccess();
    } catch (error) {
      if (resultUnknown(error)) {
        setOperationIssue({ message: errorMessage(error), action: 'retry' });
      } else if (
        error instanceof ModelSettingsApiError &&
        error.code === 'MODEL_SETTINGS_CONFLICT'
      ) {
        setPendingCommand(null);
        setOperationIssue({
          message: '服务端配置已更新，请重新加载后再试。',
          action: 'reload-preserve',
        });
      } else {
        setPendingCommand(null);
        setOperationIssue({ message: errorMessage(error), action: null });
      }
    } finally {
      setSaving(false);
    }
  }

  async function retryPendingCommand(): Promise<void> {
    if (!pendingCommand || saving) return;
    if (pendingCommand.kind === 'save') await submitSave(pendingCommand);
    else if (pendingCommand.kind === 'delete') await submitDelete(pendingCommand);
    else await submitDefault(pendingCommand);
  }

  async function reconcilePendingCommand(): Promise<void> {
    if (!pendingCommand || saving) return;
    setSaving(true);
    try {
      const next = await getModelSettings();
      acceptModelSnapshot(next);
      const committed = pendingCommand.kind === 'save'
        ? next.revision > pendingCommand.command.revision && next.profiles.some((profile) =>
            profile.profileId === pendingCommand.submittedDraft.profileId.trim() &&
            profile.displayName === pendingCommand.submittedDraft.displayName.trim() &&
            profile.provider === pendingCommand.submittedDraft.provider.trim() &&
            profile.modelId === pendingCommand.submittedDraft.modelId.trim() &&
            profile.protocol === pendingCommand.submittedDraft.protocol &&
            Boolean(profile.nativeWebSearch) === Boolean(pendingCommand.submittedDraft.nativeWebSearch) &&
            (profile.imageInput ?? 'auto') === (pendingCommand.submittedDraft.imageInput ?? 'auto') &&
            profile.reasoning === (pendingCommand.submittedDraft.reasoning ?? 'auto') &&
            profile.defaultThinkingLevel === pendingCommand.submittedDraft.defaultThinkingLevel &&
            profile.contextWindow === pendingCommand.submittedDraft.contextWindow &&
            (profile.endpoint ?? '') === (pendingCommand.submittedDraft.endpoint?.trim().replace(/\/$/u, '') ?? ''))
        : pendingCommand.kind === 'delete'
          ? next.revision > pendingCommand.command.revision &&
            !next.profiles.some((profile) => profile.profileId === pendingCommand.command.profileId)
          : next.revision > pendingCommand.command.revision &&
            next.defaultProfileId === pendingCommand.command.profileId;
      if (committed) {
        if (pendingCommand.kind === 'save') {
          setSelectedProfileId(pendingCommand.submittedDraft.profileId.trim());
          setDraft(null);
          setCreating(false);
          setDirty(false);
          saved.flash('config');
          returnFocusToEdit();
        } else if (pendingCommand.kind === 'delete') {
          setSelectedProfileId((current) =>
            current && next.profiles.some((profile) => profile.profileId === current)
              ? current
              : next.defaultProfileId ?? next.profiles[0]?.profileId ?? null,
          );
        }
        setPendingCommand(null);
        setOperationIssue(null);
        void refreshAccess();
        return;
      }
      if (next.revision > pendingCommand.command.revision) {
        if (pendingCommand.kind === 'save') setDirty(true);
        setPendingCommand(null);
        setOperationIssue({
          message: '服务端已有其它更新，当前命令未能确认；草稿已保留。',
          action: pendingCommand.kind === 'save' ? 'reload-preserve' : null,
        });
        return;
      }
      setOperationIssue({
        message: '服务端尚未出现该命令结果，请重试原命令继续对账。',
        action: 'retry',
      });
    } catch (error) {
      setOperationIssue({ message: errorMessage(error), action: 'retry' });
    } finally {
      setSaving(false);
    }
  }

  async function reloadPreservingDraft(): Promise<void> {
    if (saving) return;
    const requestId = ++loadRequestRef.current;
    setSaving(true);
    try {
      const next = await getModelSettings();
      if (requestId !== loadRequestRef.current) return;
      const merged = acceptModelSnapshot(next);
      draftRevisionRef.current = merged.revision;
      setSelectedProfileId((current) =>
        current && merged.profiles.some((profile) => profile.profileId === current)
          ? current
          : merged.defaultProfileId ?? merged.profiles[0]?.profileId ?? null,
      );
      setOperationIssue(null);
    } catch (error) {
      if (requestId === loadRequestRef.current) {
        setOperationIssue({ message: errorMessage(error), action: 'reload-preserve' });
      }
    } finally {
      if (requestId === loadRequestRef.current) setSaving(false);
    }
  }

  if (loading) {
    return (
      <div className="model-page-state loading-reveal" data-management-page="models">
        <LoaderCircle className="spin" aria-hidden="true" />
        <h2>正在加载模型设置</h2>
        <p>正在读取内置模型目录和认证状态。</p>
      </div>
    );
  }

  if (loadError || !snapshot) {
    return (
      <div className="model-page-state model-error-state" data-management-page="models">
        <AlertCircle aria-hidden="true" />
        <h2>模型设置加载失败</h2>
        <p>{loadError ?? '模型设置当前不可用。'}</p>
        <button type="button" onClick={() => void load()}>
          <RefreshCw aria-hidden="true" />
          重新加载
        </button>
      </div>
    );
  }

  const defaultWarning = defaultModelWarning(snapshot);
  // 保存结果未知、冲突等：编辑时写在表单的操作按钮上方，否则写在“配置”小节开头（设默认的问题）。
  const issue = operationIssue && (
    <div className="model-operation-error" role="alert">
      <AlertCircle aria-hidden="true" />
      <span>{operationIssue.message}</span>
      {operationIssue.action === 'retry' && (
        <>
          <button type="button" onClick={() => void retryPendingCommand()} disabled={saving}>
            <RefreshCw aria-hidden="true" />
            重试原命令
          </button>
          <button type="button" onClick={() => void reconcilePendingCommand()} disabled={saving}>
            <RefreshCw aria-hidden="true" />
            重新加载确认结果
          </button>
        </>
      )}
      {operationIssue.action === 'reload-preserve' && (
        <button type="button" onClick={() => void reloadPreservingDraft()} disabled={saving}>
          <RefreshCw aria-hidden="true" />
          重新加载并保留草稿
        </button>
      )}
    </div>
  );
  const form = draft && (
    <ModelProfileForm
      formId={formId}
      draft={draft}
      saved={creating ? null : selected}
      locked={commandLocked}
      issue={issue}
      onChange={updateDraft}
      onSave={() => void submitSave()}
    />
  );
  const formActions = draft && (
    <ModelFormActions
      formId={formId}
      saveDisabled={modelProfileSaveDisabled(draft, creating, dirty, commandLocked)}
      locked={commandLocked}
      onDiscard={discard}
    />
  );

  return (
    <div className="model-settings-page" data-management-page="models" ref={pageRef}>
      {/* 默认模型失效时保留引用，在列表上方提示一次，选中其他模型时也看得到。 */}
      {defaultWarning && (
        <p className="model-default-warning" role="status">
          <AlertCircle aria-hidden="true" />
          <span>{defaultWarning}</span>
        </p>
      )}

      <div className="model-settings">
        <section className="model-list-pane" aria-label="模型配置列表">
          <div className="pane-list-header">
            <h2>模型<span title={`${availableCount}/${snapshot.profiles.length} 可用`}>{snapshot.profiles.length}</span></h2>
            <Tooltip content="添加模型">
              <button type="button" className="icon-button pane-list-add" aria-label="添加模型" onClick={() => void startCreate()} disabled={commandLocked}>
                <Plus aria-hidden="true" />
              </button>
            </Tooltip>
          </div>

          {snapshot.profiles.length === 0 ? (
            <div className="model-empty-list">
              <CircleOff aria-hidden="true" />
              <strong>暂无模型配置</strong>
              <span>添加一个官方模型或兼容端点。</span>
              <button type="button" onClick={() => void startCreate()} disabled={commandLocked}>
                <Plus aria-hidden="true" />
                添加模型
              </button>
            </div>
          ) : (
            <div className="model-list-items">
              {snapshot.profiles.map((profile) => {
                const view = availabilityView(availabilityFor(snapshot, profile.profileId));
                const isDefault = snapshot.defaultProfileId === profile.profileId;
                return (
                  <button
                    type="button"
                    key={profile.profileId}
                    className={profile.profileId === selectedProfileId && !creating ? 'selected' : ''}
                    onClick={() => void chooseProfile(profile.profileId)}
                    disabled={commandLocked}
                  >
                    <span className={`model-status-dot ${view.state}`} title={view.label} aria-hidden="true" />
                    <span className="model-list-copy">
                      <strong>{profile.displayName}</strong>
                      <small>{profile.provider} / {profile.modelId}{view.available ? '' : ` · ${view.label}`}</small>
                    </span>
                    {isDefault && <em className={`model-default-tag${view.available ? '' : ' unavailable'}`}>默认</em>}
                    <ChevronRight aria-hidden="true" />
                  </button>
                );
              })}
            </div>
          )}
        </section>

        <section className="model-detail-pane" aria-live="polite">
          {creating && form ? (
            <>
              <div className="model-detail-heading editing">
                <div>
                  <div className="model-detail-title">
                    <h2>添加模型</h2>
                    <span className="model-default-pill">新配置</span>
                  </div>
                  <p>填写连到哪个模型；保存后再配置 API Key 并检查连接。</p>
                </div>
                {formActions}
              </div>
              <ModelSection title="配置" saved={saved} target="config">
                {form}
              </ModelSection>
            </>
          ) : selected ? (
            <>
              <ModelDetailHeading
                profile={selected}
                view={availabilityView(selectedAvailability)}
                isDefault={snapshot.defaultProfileId === selected.profileId}
                editActions={formActions}
                locked={commandLocked}
                defaultBusy={saving && pendingCommand?.kind === 'default'}
                deleteBusy={saving && pendingCommand?.kind === 'delete'}
                editButtonRef={editButtonRef}
                onEdit={startEdit}
                onSetDefault={() => void submitDefault()}
                onDelete={() => void submitDelete()}
              />
              <ModelSection title="配置" saved={saved} target="config">
                {/* 编辑时技术字段照常只读显示，与查看时结构一致。 */}
                {form ? <>{form}<ModelTechnicalFields profile={selected} availability={selectedAvailability} /></> : (
                  <>
                    {issue}
                    <ModelConfigReadonly profile={selected} availability={selectedAvailability} />
                  </>
                )}
              </ModelSection>
              {/* 编辑时两节仍然显示，只是暂停操作（原因写在按钮的提示里）。 */}
              <ModelAccessPanel key={selected.profileId} profile={selected} snapshot={accessSnapshot}
                accessIssue={accessIssue ?? configSyncIssue} refresh={refreshAccess} onSnapshot={acceptAccessSnapshot}
                profileRevision={snapshot.revision} editing={draft !== null} saved={saved}
                active={active} locked={saving || pendingCommand !== null} onBusy={setAccessBusy} />
            </>
          ) : (
            <div className="model-detail-empty">
              <Cpu aria-hidden="true" />
              <h2>选择模型配置</h2>
              <p>从左侧选择现有配置，或添加新的模型配置。</p>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}

interface ModelDetailHeadingProps {
  profile: ModelProfile;
  view: AvailabilityView;
  isDefault: boolean;
  /** 编辑中的“取消 / 保存”；不在编辑时为 null，显示“编辑 / 设为默认 / 删除”。 */
  editActions: ReactNode;
  locked: boolean;
  defaultBusy: boolean;
  deleteBusy: boolean;
  editButtonRef: RefObject<HTMLButtonElement | null>;
  onEdit: () => void;
  onSetDefault: () => void;
  onDelete: () => void;
}

/**
 * 详情头：名称后紧跟可用状态与“默认”胶囊；可用时不再重复说明，不可用时在名称下写原因。
 * 右侧“编辑”为次要按钮，非默认模型才显示“设为默认”（只有可用的模型才能设为默认），
 * 已是默认时由胶囊表达，不放禁用按钮；右侧附“删除”按钮。编辑时右侧原位换成“取消 / 保存”，详情头吸顶。
 */
function ModelDetailHeading({
  profile,
  view,
  isDefault,
  editActions,
  locked,
  defaultBusy,
  deleteBusy,
  editButtonRef,
  onEdit,
  onSetDefault,
  onDelete,
}: ModelDetailHeadingProps) {
  return (
    <div className={`model-detail-heading${editActions ? ' editing' : ''}`}>
      <div>
        <div className="model-detail-title">
          <h2>{profile.displayName}</h2>
          <span className={`model-availability ${view.state}`}>{view.label}</span>
          {isDefault && <span className="model-default-pill">默认</span>}
        </div>
        {!view.available && <p>{view.message}</p>}
      </div>
      {editActions || <div className="model-detail-actions">
        <button ref={editButtonRef} type="button" className="secondary-button" onClick={onEdit} disabled={locked}>
          <Pencil aria-hidden="true" />
          编辑
        </button>
        {!isDefault && <Tooltip content={!view.available ? '只有可用的模型才能设为默认' : undefined}>
          <button
            type="button"
            className="secondary-button"
            onClick={onSetDefault}
            disabled={locked || !view.available}
          >
            {defaultBusy && <LoaderCircle className="spin" aria-hidden="true" />}
            设为默认
          </button>
        </Tooltip>}
        <button
          type="button"
          className="secondary-button danger"
          onClick={onDelete}
          disabled={locked}
        >
          {deleteBusy ? <LoaderCircle className="spin" aria-hidden="true" /> : <Trash2 aria-hidden="true" />}
          删除
        </button>
      </div>}
    </div>
  );
}

/**
 * 只读的“配置”：单列列出提供方、协议（显示名称）、模型 ID、API 端点与推理能力；
 * 配置 ID 与认证类型是技术字段，以分隔线隔开、弱化颜色放在下方。
 */
/** 取值后括注的来源（如“（Pi 目录）”“（手动设置）”）用更淡的辅助色，不与主值同重。 */
function WithSource({ text }: { text: string }) {
  const at = text.lastIndexOf('（');
  return at > 0 && text.endsWith('）') ? <>{text.slice(0, at)}<small className="model-value-source">{text.slice(at)}</small></> : <>{text}</>;
}

function ModelConfigReadonly({
  profile,
  availability,
}: {
  profile: ModelProfile;
  availability: ModelAvailability | undefined;
}) {
  return (
    <>
      <dl className="model-metadata">
        <div><dt>提供方</dt><dd>{profile.provider}</dd></div>
        <div><dt>协议</dt><dd>{protocolLabel(profile.protocol)}</dd></div>
        <div><dt>模型 ID</dt><dd><code>{profile.modelId}</code></dd></div>
        <div><dt>API 端点</dt><dd>{profile.endpoint ? <code>{profile.endpoint}</code> : '提供方默认地址'}</dd></div>
        <div><dt>上下文窗口</dt><dd><WithSource text={contextWindowLabel(profile)} /></dd></div>
        <div><dt>原生网页搜索</dt><dd>{nativeSearchLabel(profile)}</dd></div>
        <div><dt>图片输入</dt><dd><WithSource text={imageInputLabel(profile)} />
          {(profile.imageInput ?? 'auto') === 'auto' && profile.capabilities?.source === 'pi-default' &&
            <small>内置目录未收录此模型，确认支持图片后可编辑配置手动开启。</small>}
        </dd></div>
        <div><dt>推理能力</dt><dd><WithSource text={reasoningLabel(profile)} /></dd></div>
        <div><dt>默认推理等级</dt><dd>{profile.defaultThinkingLevel ? THINKING_LEVEL_LABELS[profile.defaultThinkingLevel] : '未设置'}</dd></div>
      </dl>
      <ModelTechnicalFields profile={profile} availability={availability} />
    </>
  );
}

/** 配置 ID 与认证类型是技术字段，查看与编辑时都只读显示在配置下方。 */
function ModelTechnicalFields({ profile, availability }: { profile: ModelProfile; availability: ModelAvailability | undefined }) {
  return (
    <dl className="model-technical">
      <div><dt>配置 ID</dt><dd><code>{profile.profileId}</code></dd></div>
      <div><dt>认证类型</dt><dd>{authenticationTypeLabel(availability)}</dd></div>
    </dl>
  );
}
