import { AlertCircle, Bot, History, LoaderCircle, RefreshCw, ScanEye, Sparkles, Timer, Trash2 } from 'lucide-react';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import {
  RECENT_DAY_OPTIONS,
  DEFAULT_AGENT_ID,
  DEFAULT_RECENT_DAYS,
  DEFAULT_TASK_BUDGET_MILLIS,
  DEFAULT_PREFERENCES,
  type ModelSettingsSnapshot,
  type SessionSummaryModelProfileId,
  type TempDirectoryUsage,
  type TempRetentionDays,
  WORK_TURN_MILLIS_OPTIONS, WORK_TURN_OUTPUT_OPTIONS,
  type UpdatePreferences,
} from '@multivac/contracts';
import { usePreferences } from './use-preferences.js';
import { useAgentList } from '../agents/use-agents.js';
import { buildDefaultTaskAgentView } from './default-task-agent.js';
import { SavedMark, useSavedFlash } from '../../components/saved-mark.js';
import { SettingsCard, SettingsRow } from '../../components/settings-card.js';
import { Tooltip } from '../../components/tooltip.js';
import { NotePasswordCard } from '../notes/note-password-card.js';
import { getModelSettings } from '../../data/model-settings-api.js';
import { getPreferences, getTempDirectoryUsage, updatePreferences } from '../../data/preferences-api.js';
import {
  formatBytes,
  retentionFromOption,
  retentionOptionValue,
  TEMP_RETENTION_CHOICES,
} from '../workspace/temp-retention.js';
import { TaskFilter } from '../tasks/task-filter.js';
import { TASK_BUDGET_MILLIS_CHOICES, taskBudgetDetails, taskBudgetHint, taskBudgetMillisLabel, taskBudgetMillisFromOption } from '../tasks/task-budget.js';
import { useWorkbenchEvents } from '../workbench/workbench-sync-provider.js';
import { buildSessionSummaryModelView, sessionSummaryModelFromOption } from './session-summary-model.js';
import { buildToolReviewModelView, toolReviewModelFromOption } from './tool-review-model.js';

const turnRows = [
  { key: 'workTurnMillis', label: '每轮时长上限', hint: '从发送开始计时，包含工具执行与等待授权。',
    choices: WORK_TURN_MILLIS_OPTIONS.map(value => ({ value, id: String(value), label: taskBudgetMillisLabel(value) })) },
  { key: 'workTurnOutputBytes', label: '每轮输出上限', hint: '合计主智能体正文、思考增量与子智能体输出。1 MB = 1,048,576 字节。',
    choices: WORK_TURN_OUTPUT_OPTIONS.map(value => ({ value, id: String(value), label: `${value / 1024 / 1024} MB` })) },
] as const;
type BudgetKey = typeof turnRows[number]['key'] | 'taskBudgetMillis';

interface PreferencesPageProps {
  /** 页面可见；每次变为可见时重新读取偏好与临时目录占用。 */
  active: boolean;
}

function errorText(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

/**
 * 管理 · 设置 · 偏好：对所有项目与默认工作区生效的全局规则，保存在服务端。
 *
 * 复用“左说明右控件”的设置行：临时目录的保留时长、任务树共享的执行时长与全局执行诊断开关，选择后立即保存并生效，
 * 控件旁短暂显示“已保存”，失败时原因写在行下；另显示临时目录的总占用（服务端统计，只显示、不提醒）。
 */
export function PreferencesPage({ active }: PreferencesPageProps) {
  const { preferences, setPreferences } = usePreferences();
  const agentList = useAgentList();
  const [loadError, setLoadError] = useState('');
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState('');
  const [recentSaveError, setRecentSaveError] = useState('');
  const [summaryModelSaveError, setSummaryModelSaveError] = useState('');
  const [reviewModelSaveError, setReviewModelSaveError] = useState('');
  const [defaultTaskAgentSaveError, setDefaultTaskAgentSaveError] = useState('');
  const [budgetErrors, setBudgetErrors] = useState<Partial<Record<BudgetKey, string>>>({});
  const budgetSaveError = budgetErrors.taskBudgetMillis ?? '';
  const [diagnosticsSaveError, setDiagnosticsSaveError] = useState('');
  const [quoteSaveError, setQuoteSaveError] = useState('');
  const saved = useSavedFlash<'retention' | 'recent' | 'summaryModel' | 'reviewModel' | 'defaultTaskAgent' | BudgetKey | 'diagnostics' | 'quote'>();
  const [modelSnapshot, setModelSnapshot] = useState<ModelSettingsSnapshot | null>(null);
  const [modelLoadError, setModelLoadError] = useState('');
  const modelRequest = useRef(0);
  const [usage, setUsage] = useState<TempDirectoryUsage | null>(null);
  const [usageState, setUsageState] = useState<'idle' | 'measuring' | 'error'>('idle');
  const usageRequest = useRef(0);
  const retentionLabelId = useId();
  const retentionHintId = useId();
  const retentionErrorId = useId();
  const summaryModelLabelId = useId();
  const summaryModelHintId = useId();
  const summaryModelErrorId = useId();
  const reviewModelLabelId = useId();
  const reviewModelHintId = useId();
  const reviewModelErrorId = useId();
  const defaultTaskAgentHintId = useId();
  const defaultTaskAgentErrorId = useId();
  const turnId = useId();
  const budgetLabelId = useId();
  const budgetHintId = useId();
  const budgetErrorId = useId();
  const diagnosticsLabelId = useId();
  const diagnosticsHintId = useId();
  const diagnosticsErrorId = useId();
  const quoteLabelId = useId();
  const quoteHintId = useId();
  const quoteErrorId = useId();

  /** 读取已配置的模型列表；只采用最近一次请求的结果，失败不阻塞其他偏好项。 */
  const loadModels = useCallback(async () => {
    const request = ++modelRequest.current;
    try {
      const snapshot = await getModelSettings();
      if (request !== modelRequest.current) return;
      setModelSnapshot(snapshot);
      setModelLoadError('');
    } catch (error) {
      if (request !== modelRequest.current) return;
      setModelLoadError(errorText(error, '模型列表读取失败，暂无法选择特定模型。'));
    }
  }, []);

  /** 统计临时目录占用；只采用最近一次请求的结果。 */
  const measure = useCallback(async () => {
    const request = ++usageRequest.current;
    setUsageState('measuring');
    try {
      const measured = await getTempDirectoryUsage();
      if (request !== usageRequest.current) return;
      setUsage(measured);
      setUsageState('idle');
    } catch {
      if (request === usageRequest.current) setUsageState('error');
    }
  }, []);

  const load = useCallback(async () => {
    setLoadError('');
    setSaveError('');
    setRecentSaveError('');
    setSummaryModelSaveError('');
    setReviewModelSaveError('');
    setBudgetErrors({});
    setDefaultTaskAgentSaveError('');
    setDiagnosticsSaveError('');
    setQuoteSaveError('');
    void measure();
    void loadModels();
    try {
      setPreferences(await getPreferences());
    } catch (error) {
      setLoadError(errorText(error, '偏好读取失败。'));
    }
  }, [loadModels, measure, setPreferences]);

  useEffect(() => {
    if (active) void load();
  }, [active, load]);

  useWorkbenchEvents((event) => {
    if (active && (event.type === 'model-selection.changed' || event.type === 'workbench.connected')) {
      void loadModels();
    }
  });

  async function changeRetention(days: TempRetentionDays): Promise<void> {
    setSaving(true);
    setSaveError('');
    try {
      setPreferences(await updatePreferences({ tempRetentionDays: days }));
      saved.flash('retention');
      // 缩短时长可能随即清理了一些目录，占用随之变化。
      void measure();
    } catch (error) {
      // 下拉框仍显示已保存的值；原因写在这一行下方。
      setSaveError(errorText(error, '偏好保存失败，请重试。'));
    } finally {
      setSaving(false);
    }
  }

  async function changeDefaultTaskAgent(agentId: string): Promise<void> {
    setSaving(true);
    setDefaultTaskAgentSaveError('');
    try {
      setPreferences(await updatePreferences({ defaultTaskAgentId: agentId === DEFAULT_AGENT_ID ? null : agentId }));
      saved.flash('defaultTaskAgent');
    } catch (error) {
      setDefaultTaskAgentSaveError(errorText(error, '偏好保存失败，请重试。'));
    } finally { setSaving(false); }
  }

  async function changeBudget<K extends BudgetKey>(key: K, value: NonNullable<UpdatePreferences[K]>): Promise<void> {
    setSaving(true);
    setBudgetErrors(errors => ({ ...errors, [key]: '' }));
    try {
      setPreferences(await updatePreferences({ [key]: value }));
      saved.flash(key);
    } catch (error) {
      // 下拉框仍显示已保存的值；原因写在这一行下方。
      setBudgetErrors(errors => ({ ...errors, [key]: errorText(error, '偏好保存失败，请重试。') }));
    } finally {
      setSaving(false);
    }
  }

  async function changeDiagnostics(enabled: boolean): Promise<void> {
    setSaving(true); setDiagnosticsSaveError('');
    try {
      setPreferences(await updatePreferences({ executionDiagnosticsEnabled: enabled }));
      saved.flash('diagnostics');
    } catch (error) {
      setDiagnosticsSaveError(errorText(error, '偏好保存失败，请重试。'));
    } finally { setSaving(false); }
  }

  async function changeSummaryModel(profileId: SessionSummaryModelProfileId): Promise<void> {
    setSaving(true);
    setSummaryModelSaveError('');
    try {
      setPreferences(await updatePreferences({ sessionSummaryModelProfileId: profileId }));
      saved.flash('summaryModel');
    } catch (error) {
      setSummaryModelSaveError(errorText(error, '偏好保存失败，请重试。'));
    } finally {
      setSaving(false);
    }
  }

  async function changeReviewModel(profileId: SessionSummaryModelProfileId): Promise<void> {
    setSaving(true);
    setReviewModelSaveError('');
    try {
      setPreferences(await updatePreferences({ toolReviewModelProfileId: profileId }));
      saved.flash('reviewModel');
    } catch (error) {
      setReviewModelSaveError(errorText(error, '偏好保存失败，请重试。'));
    } finally {
      setSaving(false);
    }
  }

  async function changeDailyQuote(enabled: boolean): Promise<void> {
    setSaving(true); setQuoteSaveError('');
    try {
      setPreferences(await updatePreferences({ showDailyQuote: enabled }));
      saved.flash('quote');
    } catch (error) {
      setQuoteSaveError(errorText(error, '偏好保存失败，请重试。'));
    } finally { setSaving(false); }
  }

  if (preferences === null) {
    return (
      <div className="management-page-state" data-management-page="preferences" aria-live="polite">
        {loadError ? (
          <>
            <AlertCircle aria-hidden="true" />
            <h2>偏好读取失败</h2>
            <p>{loadError}</p>
            <button type="button" className="secondary-button" onClick={() => void load()}>
              <RefreshCw aria-hidden="true" />
              重试
            </button>
          </>
        ) : (
          <>
            <LoaderCircle className="spin loading-reveal" aria-hidden="true" />
            <p className="loading-reveal">正在读取偏好</p>
          </>
        )}
      </div>
    );
  }

  const summaryModelView = buildSessionSummaryModelView(
    preferences.sessionSummaryModelProfileId ?? DEFAULT_PREFERENCES.sessionSummaryModelProfileId ?? null,
    modelSnapshot,
  );
  const summaryModelMessage = summaryModelSaveError || summaryModelView.warning || modelLoadError;
  const reviewModelView = buildToolReviewModelView(preferences.toolReviewModelProfileId ?? null, modelSnapshot);
  // 模型列表读取失败时无法确认所选模型可用，不显示为已生效。
  const reviewModelMessage = reviewModelSaveError || reviewModelView.warning
    || (modelLoadError && preferences.toolReviewModelProfileId ? `${modelLoadError} 暂无法确认审核模型可用。` : modelLoadError);
  const defaultTaskAgentView = buildDefaultTaskAgentView(preferences.defaultTaskAgentId ?? null, agentList.data);
  const defaultTaskAgentMessage = defaultTaskAgentSaveError || defaultTaskAgentView.warning || agentList.error;

  return (
    <div className="preferences-page" data-management-page="preferences">
      <SettingsCard title="界面" description="让工作界面保留一点温度。">
        <SettingsRow label="显示每日一句" labelId={quoteLabelId}
          hint="在顶部中间显示每天固定的一句话，窄屏自动隐藏。"
          hintId={quoteHintId} error={quoteSaveError} errorId={quoteErrorId}>
          <SavedMark saved={saved} target="quote" />
          <button type="button" role="switch" className="preference-switch"
            aria-labelledby={quoteLabelId}
            aria-describedby={quoteSaveError ? `${quoteHintId} ${quoteErrorId}` : quoteHintId}
            aria-checked={preferences.showDailyQuote ?? DEFAULT_PREFERENCES.showDailyQuote}
            aria-invalid={quoteSaveError ? true : undefined} disabled={saving}
            onClick={() => void changeDailyQuote(!(preferences.showDailyQuote ?? DEFAULT_PREFERENCES.showDailyQuote))}>
            <span aria-hidden="true" />
          </button>
        </SettingsRow>
      </SettingsCard>
      <SettingsCard
        title="会话与临时目录"
        description="对所有项目与默认工作区生效。"
        details={'会话未归档时临时目录不清理，归档时空的临时目录直接删除；'
          + '归入项目后留在原处的临时目录从归入时起同样计时。Multivac 工作目录与项目目录（托管或挂载）永不自动清理。'}
      >
        <SettingsRow label="最近会话" hint="按最后工作活动跨项目汇总未归档会话。" error={recentSaveError}>
          <SavedMark saved={saved} target="recent" />
          <TaskFilter label="最近会话" name="最近会话" icon={History} appearance="field" className="compact-select" portal disabled={saving}
            value={String(preferences.recentDays ?? DEFAULT_RECENT_DAYS)}
            options={RECENT_DAY_OPTIONS.map((days) => ({ id: String(days), label: days ? `${days} 天` : '不显示' }))}
            onChange={async (id) => {
              setSaving(true); setRecentSaveError('');
              try { setPreferences(await updatePreferences({ recentDays: Number(id) as 0 | 1 | 3 | 7 | 14 })); saved.flash('recent'); }
              catch (cause) { setRecentSaveError(errorText(cause, '偏好保存失败，请重试。')); }
              finally { setSaving(false); }
            }} />
        </SettingsRow>
        <SettingsRow
          label="会话摘要模型"
          labelId={summaryModelLabelId}
          hint="用于生成会话进展摘要，建议选择速度快、成本低的模型。"
          details="选择“跟随当前会话模型”或所选模型不可用时，会自动回退到当前会话所用的模型，不影响主对话。"
          hintId={summaryModelHintId}
          error={summaryModelMessage}
          errorId={summaryModelErrorId}
        >
          <SavedMark saved={saved} target="summaryModel" />
          <TaskFilter
            label="会话摘要模型"
            name="会话摘要模型"
            icon={Sparkles}
            appearance="field"
            className="compact-select summary-model-select"
            portal
            disabled={saving || (!modelSnapshot && !modelLoadError)}
            describedBy={summaryModelMessage ? `${summaryModelHintId} ${summaryModelErrorId}` : summaryModelHintId}
            invalid={Boolean(summaryModelSaveError || summaryModelView.warning)}
            value={summaryModelView.value}
            options={summaryModelView.options}
            onChange={(id) => void changeSummaryModel(sessionSummaryModelFromOption(id))}
          />
        </SettingsRow>
        <SettingsRow
          label="工具审核模型"
          labelId={reviewModelLabelId}
          hint="开启“工具自动审核”的会话与任务，用它判断修改文件和执行命令的授权申请，只批准单次。"
          details={'只处理原本就需要你授权的操作。普通文件直接读取，不经过这个模型；敏感文件和发布命令始终由你确认；发现具体危害时转交你处理。'
            + '审核时会把你最近最多 4 条消息或任务目标与范围、工作目录、操作目标与完整工具参数发送给所选模型。未配置或模型不可用时不回退到其他模型，全部由你审核。'}
          hintId={reviewModelHintId}
          error={reviewModelMessage}
          errorId={reviewModelErrorId}
        >
          <SavedMark saved={saved} target="reviewModel" />
          <TaskFilter
            label="工具审核模型"
            name="工具审核模型"
            icon={ScanEye}
            appearance="field"
            className="compact-select summary-model-select"
            portal
            disabled={saving || (!modelSnapshot && !modelLoadError)}
            describedBy={reviewModelMessage ? `${reviewModelHintId} ${reviewModelErrorId}` : reviewModelHintId}
            invalid={Boolean(reviewModelSaveError || reviewModelView.warning)}
            value={reviewModelView.value}
            options={reviewModelView.options}
            onChange={(id) => void changeReviewModel(toolReviewModelFromOption(id))}
          />
        </SettingsRow>
        <SettingsRow
          label="临时目录清理"
          labelId={retentionLabelId}
          hint="不属于项目的会话归档后，临时目录里的文件保留多久，到期移到废纸篓。"
          details="移到废纸篓后可以找回；到期前恢复会话则取消。修改后按归档时间重新计算，已超过新时长的随即移到废纸篓。"
          hintId={retentionHintId}
          error={saveError}
          errorId={retentionErrorId}
        >
          <SavedMark saved={saved} target="retention" />
          <TaskFilter label="临时目录清理" name="临时目录清理" icon={Trash2} appearance="field" className="compact-select" portal disabled={saving}
            describedBy={saveError ? `${retentionHintId} ${retentionErrorId}` : retentionHintId}
            invalid={Boolean(saveError)}
            value={retentionOptionValue(preferences.tempRetentionDays)}
            options={TEMP_RETENTION_CHOICES.map((choice) => ({ id: retentionOptionValue(choice.value), label: choice.label }))}
            onChange={(id) => void changeRetention(retentionFromOption(id))} />
        </SettingsRow>
        <SettingsRow
          label="临时目录占用"
          hint={usage
            ? `${usage.directories} 个临时目录，含归档后等待清理的。只显示，不提醒。`
            : '全部会话临时目录的总大小。只显示，不提醒。'}
        >
          <span className="preference-value" aria-live="polite">
            {usageState === 'measuring' && !usage ? (
              <>
                <LoaderCircle className="spin" aria-hidden="true" />
                正在统计
              </>
            ) : usageState === 'error' && !usage ? '统计失败' : usage ? (
              <strong>
                {formatBytes(usage.bytes)}{usage.truncated ? ' 以上' : ''}
              </strong>
            ) : null}
          </span>
          <Tooltip content="重新统计">
            <button
              type="button"
              className="icon-button"
              aria-label="重新统计临时目录占用"
              disabled={usageState === 'measuring'}
              onClick={() => void measure()}
            >
              <RefreshCw aria-hidden="true" />
            </button>
          </Tooltip>
        </SettingsRow>
      </SettingsCard>
      <SettingsCard title="工作会话每轮额度"
        description="普通工作会话中，主智能体与本轮子智能体共享额度。任一项用尽即停止本轮。"
        details="修改从下一轮开始生效，不影响正在运行的轮次。任务会话只使用任务树预算。">
        {turnRows.map(({ key, label, hint, choices }) => {
          const hintId = `${turnId}-${key}`;
          const errorId = `${hintId}-error`;
          const error = budgetErrors[key] ?? '';
          return <SettingsRow key={key} label={label} hint={hint} hintId={hintId} error={error} errorId={errorId}>
            <SavedMark saved={saved} target={key} />
            <TaskFilter label={label} name={label} icon={Timer} appearance="field" className="compact-select" portal disabled={saving}
              describedBy={error ? `${hintId} ${errorId}` : hintId} invalid={Boolean(error)}
              value={String(preferences[key] ?? DEFAULT_PREFERENCES[key])} options={choices}
              onChange={id => {
                const choice = choices.find(option => option.id === id);
                if (choice) void changeBudget(key, choice.value);
              }} />
          </SettingsRow>;
        })}
      </SettingsCard>
      <SettingsCard
        title="任务执行"
        description="任务在共享预算内运行，预算耗尽时暂停并说明原因。"
        details="任务执行使用独立目录。任务树共享的运行次数与输出字节沿用固定上限。"
      >
        <SettingsRow label="新建任务的默认执行智能体"
          hint="未指定智能体且无法从父任务继承时使用，不改变已有任务。"
          hintId={defaultTaskAgentHintId} error={defaultTaskAgentMessage} errorId={defaultTaskAgentErrorId}>
          <SavedMark saved={saved} target="defaultTaskAgent" />
          {!agentList.data && agentList.error && <button type="button" className="secondary-button" onClick={() => void agentList.load()}>重试</button>}
          <TaskFilter label="新建任务的默认执行智能体" name="新建任务的默认执行智能体" icon={Bot} appearance="field" className="compact-select" portal
            disabled={saving || !agentList.data} invalid={Boolean(defaultTaskAgentSaveError || defaultTaskAgentView.warning)}
            describedBy={defaultTaskAgentMessage ? `${defaultTaskAgentHintId} ${defaultTaskAgentErrorId}` : defaultTaskAgentHintId}
            value={defaultTaskAgentView.value} options={defaultTaskAgentView.options} onChange={(id) => void changeDefaultTaskAgent(id)} />
        </SettingsRow>
        <SettingsRow label="执行时长上限" labelId={budgetLabelId} hint={taskBudgetHint()} details={taskBudgetDetails()} hintId={budgetHintId} error={budgetSaveError} errorId={budgetErrorId}>
          <SavedMark saved={saved} target="taskBudgetMillis" />
          <TaskFilter label="执行时长上限" name="执行时长上限" icon={Timer} appearance="field" className="compact-select" portal disabled={saving}
            describedBy={budgetSaveError ? `${budgetHintId} ${budgetErrorId}` : budgetHintId}
            invalid={Boolean(budgetSaveError)}
            value={String(preferences.taskBudgetMillis ?? DEFAULT_TASK_BUDGET_MILLIS)}
            options={TASK_BUDGET_MILLIS_CHOICES.map((choice) => ({ id: String(choice.value), label: choice.label }))}
            onChange={(id) => void changeBudget('taskBudgetMillis', taskBudgetMillisFromOption(id))} />
        </SettingsRow>
      </SettingsCard>
      <NotePasswordCard />
      <SettingsCard title="诊断" description="对所有会话与任务生效，不保存对话内容、代码或凭据。" details="仅记录时间、状态和计数；日志最多保留约 8 MiB。">
        <SettingsRow label="执行诊断" labelId={diagnosticsLabelId}
          hint="记录请求阶段、执行活动和服务心跳，帮助排查长时间无响应。"
          details="修改立即生效，关闭后停止采集并保留已有日志；完整请求记录从开启后的新请求开始。"
          hintId={diagnosticsHintId} error={diagnosticsSaveError} errorId={diagnosticsErrorId}>
          <SavedMark saved={saved} target="diagnostics" />
          <button type="button" role="switch" className="preference-switch"
            aria-labelledby={diagnosticsLabelId}
            aria-describedby={diagnosticsSaveError ? `${diagnosticsHintId} ${diagnosticsErrorId}` : diagnosticsHintId}
            aria-checked={preferences.executionDiagnosticsEnabled ?? DEFAULT_PREFERENCES.executionDiagnosticsEnabled}
            aria-invalid={diagnosticsSaveError ? true : undefined} disabled={saving}
            onClick={() => void changeDiagnostics(!(preferences.executionDiagnosticsEnabled ?? DEFAULT_PREFERENCES.executionDiagnosticsEnabled))}>
            <span aria-hidden="true" />
          </button>
        </SettingsRow>
      </SettingsCard>
    </div>
  );
}
