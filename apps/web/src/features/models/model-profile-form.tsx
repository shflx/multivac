import { Cable, Check, LoaderCircle } from 'lucide-react';
import { useId, useRef, type KeyboardEvent, type ReactNode } from 'react';
import { MODEL_CONTEXT_WINDOW_MAX } from '@multivac/contracts';
import { InfoTip } from '../../components/info-tip.js';
import { TaskFilter } from '../tasks/task-filter.js';
import type { CoordinatorThinkingLevel, ModelProfile, ModelProfileInput, ModelProtocol } from '@multivac/contracts';
import {
  draftDefaultContextWindow,
  draftReasoningLevels,
  draftCapabilitySource,
  MODEL_PROTOCOLS,
  CAPABILITY_MODES,
  THINKING_LEVEL_LABELS,
  type ReasoningLevelsView,
} from './model-profile-view.js';

export interface ModelProfileFormProps {
  /** 表单 id：保存按钮在详情头里，经 form 属性提交本表单。 */
  formId: string;
  draft: ModelProfileInput;
  /** 正在编辑的已保存配置；新建时为 null。 */
  saved: ModelProfile | null;
  locked: boolean;
  /** 保存结果未知、冲突等需要处理的问题，写在表单顶部，靠近详情头的保存按钮。 */
  issue: ReactNode;
  onChange: <K extends keyof ModelProfileInput>(key: K, value: ModelProfileInput[K]) => void;
  onSave: () => void;
}

/** 能否保存：必填项齐全，编辑已有配置时还要有改动。 */
export function modelProfileSaveDisabled(draft: ModelProfileInput, creating: boolean, dirty: boolean, locked: boolean): boolean {
  return locked || (!creating && !dirty) || !draft.profileId.trim() ||
    !draft.displayName.trim() || !draft.provider.trim() || !draft.modelId.trim();
}

/**
 * 编辑时的“取消 / ✓ 保存”：放在详情头原来“编辑”的位置，点了编辑就在原处出现，
 * 详情头在编辑期间吸顶，滚到表单下方也能直接保存。
 */
export function ModelFormActions({ formId, saveDisabled, locked, onDiscard }: {
  formId: string;
  saveDisabled: boolean;
  locked: boolean;
  onDiscard: () => void;
}) {
  return (
    <div className="model-detail-actions">
      <button type="button" className="secondary-button" onClick={onDiscard} disabled={locked}>
        取消
      </button>
      <button type="submit" form={formId} className="primary-button" disabled={saveDisabled}>
        {locked ? <LoaderCircle className="spin" aria-hidden="true" /> : <Check aria-hidden="true" />}
        保存
      </button>
    </div>
  );
}

/** 编辑表单中的一行：与只读配置相同的“左名称、右取值”，低频规则收进名称旁的说明气泡。 */
function FormRow({ label, info, className = '', children }: {
  label: ReactNode; info?: ReactNode; className?: string; children: ReactNode;
}) {
  // 说明按钮不带字段名，避免与输入框的无障碍名称混淆；说明内容经 aria-describedby 读出。
  return <div className={`model-form-row ${className}`}>
    <span className="model-form-label">{label}{info && <InfoTip label="说明">{info}</InfoTip>}</span>
    <div className="model-form-control">{children}</div>
  </div>;
}

/**
 * “配置”小节里的原地编辑表单：沿用只读配置的行式布局与字段顺序，取值原地换成输入控件，
 * 进入编辑时结构不跳变。推理能力与默认推理等级是分段单选，默认推理等级的选项即 Pi 给出的可选等级。
 * 新建时多一个配置 ID。规则说明放在名称旁，正文只保留随输入变化的提示。
 */
export function ModelProfileForm({
  formId,
  draft,
  saved,
  locked,
  issue,
  onChange,
  onSave,
}: ModelProfileFormProps) {
  const creating = saved === null;
  const contextHintId = useId();
  const nativeSearchLabelId = useId();
  const nativeSearchSwitchId = useId();
  const nativeSearchHintId = useId();
  const imageId = useId();
  const reasoningId = useId();
  const levelId = useId();
  const nativeSearchAllowed = draft.protocol === 'openai-responses';
  const nativeSearchEnabled = nativeSearchAllowed && draft.nativeWebSearch === true;
  const source = draftCapabilitySource(draft, saved, 'reasoning');
  const imageSource = draftCapabilitySource(draft, saved, 'imageInput');
  const reasoning = draft.reasoning ?? 'auto';
  const levels = draftReasoningLevels(draft, saved);
  return (
    <form id={formId} className="model-profile-form" onSubmit={(event) => { event.preventDefault(); onSave(); }}>
      {issue}
      <div className="model-form-rows">
        {creating && (
          <FormRow label="配置 ID" info="保存后保持稳定，用于默认模型和会话引用。">
            <input autoFocus aria-label="配置 ID" value={draft.profileId} disabled={locked}
              onChange={(event) => onChange('profileId', event.target.value)} placeholder="例如 openai-main" />
          </FormRow>
        )}
        <FormRow label="显示名称">
          <input autoFocus={!creating} aria-label="显示名称" value={draft.displayName} disabled={locked}
            onChange={(event) => onChange('displayName', event.target.value)} placeholder="例如 GPT 主模型" />
        </FormRow>
        <FormRow label="提供方">
          <input aria-label="提供方" value={draft.provider} disabled={locked}
            onChange={(event) => onChange('provider', event.target.value)} placeholder="例如 openai" />
        </FormRow>
        <FormRow label="协议">
          {/* 与页面其他下拉一致的自绘菜单，选项附简短说明。 */}
          <TaskFilter label="协议" name="协议" icon={Cable} appearance="field" floating value={draft.protocol} disabled={locked}
            options={MODEL_PROTOCOLS.map((protocol) => ({ id: protocol.value, label: protocol.label, description: protocol.description }))}
            onChange={(id) => onChange('protocol', id as ModelProtocol)} />
        </FormRow>
        <FormRow label="模型 ID">
          <input className="model-mono" aria-label="模型 ID" value={draft.modelId} disabled={locked}
            onChange={(event) => onChange('modelId', event.target.value)} placeholder="例如 gpt-5" />
        </FormRow>
        <FormRow label="API 端点" info={<>兼容提供方必须填写 HTTP(S) 地址，且不得包含用户名或密码。{creating ? '保存后再配置 API Key 并检查连接。' : '保存后，使用此配置的会话会在下一轮前更新。改了提供方、协议、模型 ID 或端点，可重新检查连接。'}</>}>
          <input className="model-mono" aria-label="API 端点" value={draft.endpoint ?? ''} disabled={locked}
            onChange={(event) => onChange('endpoint', event.target.value || null)} placeholder="官方提供方可留空" />
        </FormRow>
        <FormRow label="上下文窗口" info="单位为 token，留空沿用内置值；已打开的会话空闲时生效，运行中的会话会等待本轮结束。">
          {/* 单位内嵌在输入框右侧。 */}
          <span className="model-input-unit">
          <input aria-label="上下文窗口（token）" type="number" min={1} max={MODEL_CONTEXT_WINDOW_MAX} step={1}
            value={draft.contextWindow ?? ''} disabled={locked} placeholder="留空沿用内置值"
            aria-describedby={contextHintId}
            onInvalid={event => event.currentTarget.setCustomValidity(`上下文窗口必须是 1 至 ${MODEL_CONTEXT_WINDOW_MAX.toLocaleString('en-US')} 的整数（token），或留空沿用内置值。`)}
            onChange={event => {
              event.currentTarget.setCustomValidity('');
              onChange('contextWindow', event.currentTarget.value === '' ? undefined : event.currentTarget.valueAsNumber);
            }} />
          <small aria-hidden="true">token</small>
          </span>
          <small id={contextHintId}>{draftDefaultContextWindow(draft, saved)}</small>
        </FormRow>
        <FormRow className="model-field" label={<span id={nativeSearchLabelId}>原生网页搜索</span>} info="仅适用于支持托管搜索的 OpenAI Responses 端点。使用当前模型认证，可能额外计费。">
          <div className="model-form-inline model-switch-row">
            <button
              id={nativeSearchSwitchId}
              type="button"
              role="switch"
              className="preference-switch"
              aria-labelledby={nativeSearchLabelId}
              aria-describedby={nativeSearchHintId}
              aria-checked={nativeSearchEnabled}
              disabled={locked || !nativeSearchAllowed}
              onClick={() => onChange('nativeWebSearch', !nativeSearchEnabled)}
            >
              <span aria-hidden="true" />
            </button>
            <label
              htmlFor={nativeSearchSwitchId}
              className={`model-switch-state${nativeSearchEnabled ? ' active' : ''}${locked || !nativeSearchAllowed ? ' disabled' : ''}`}
            >
              {nativeSearchEnabled ? '已开启' : '未开启'}
            </label>
            <span id={nativeSearchHintId} className="reasoning-source">
              {nativeSearchAllowed ? '需确认模型与端点支持' : '仅 OpenAI Responses 协议支持'}
            </span>
          </div>
        </FormRow>
        <FormRow className="model-field" label={<span id={imageId}>图片输入</span>} info="选择支持后，图片可发送至此模型端点。请先确认模型支持图片且端点可信。">
          <div className="model-form-inline">
            <SegmentedRadio labelledBy={imageId} options={CAPABILITY_MODES} value={draft.imageInput ?? 'auto'} disabled={locked}
              onChange={(mode) => onChange('imageInput', mode)} />
            <span className="reasoning-source">来源：{imageSource ?? '保存后自动判断'}</span>
          </div>
          {imageSource === '默认规则' && <p className="reasoning-hint">内置目录未收录此模型，自动模式仅允许文本。确认模型支持图片且端点可信后，可手动选择“支持”。</p>}
          {imageSource === null && <small>未收录的模型默认仅允许文本，确认支持图片后可手动开启。</small>}
        </FormRow>
        <FormRow className="model-field" label={<span id={reasoningId}>推理能力</span>} info="只决定能不能开启推理，不保证模型一定返回可展示的思考内容；已开着的会话在下一次发送时按新设置生效。">
          <div className="model-form-inline">
            <SegmentedRadio labelledBy={reasoningId} options={CAPABILITY_MODES} value={reasoning} disabled={locked}
              onChange={(mode) => onChange('reasoning', mode)} />
            <span className="reasoning-source">来源：{source ?? '保存后自动判断'}</span>
          </div>
          {reasoning === 'auto' && source === '默认规则' && (
            <p className="reasoning-hint">
              该模型不在内置模型目录中，自动模式默认视为不支持推理。如果确认它支持（例如自建地址的 Responses 模型），请选择“支持”。
            </p>
          )}
          {reasoning === 'auto' && source === null && <small>不在内置模型目录中的模型（如自定义端点）在自动模式下默认视为不支持推理；确认它支持时请选择“支持”。</small>}
        </FormRow>
        <DefaultThinkingLevel id={levelId} value={draft.defaultThinkingLevel} levels={levels} disabled={locked}
          onChange={(level) => onChange('defaultThinkingLevel', level)} />
      </div>
    </form>
  );
}

/** 默认推理等级的取值：未设置用空串表示，便于和等级放进同一个分段单选。 */
type DefaultLevelValue = CoordinatorThinkingLevel | '';

/**
 * 默认推理等级：“未设置”加 Pi 给出的可选等级，一组分段单选同时说明能选什么、选了什么。
 * 不支持推理时只有“关闭”；草稿改了连到的模型或推理设置时，等保存后由 Pi 给出等级。
 * 已选的等级不在可选范围内时保留为“待核对”，由服务端保存时核对，不静默改掉。
 */
function DefaultThinkingLevel({ id, value, levels, disabled, onChange }: {
  id: string;
  value: CoordinatorThinkingLevel | undefined;
  levels: ReasoningLevelsView;
  disabled: boolean;
  onChange: (level: CoordinatorThinkingLevel | undefined) => void;
}) {
  const available: CoordinatorThinkingLevel[] = levels.kind === 'levels' ? levels.levels : levels.kind === 'none' ? ['off'] : [];
  const options: Array<{ value: DefaultLevelValue; label: string; stale?: boolean }> = [
    { value: '', label: '未设置' },
    ...(value && !available.includes(value) ? [{ value, label: `${THINKING_LEVEL_LABELS[value]}（待核对）`, stale: true }] : []),
    ...available.map((level) => ({ value: level, label: THINKING_LEVEL_LABELS[level] })),
  ];
  return (
    <FormRow className="model-field" label={<span id={id}>默认推理等级</span>} info="应用到使用此模型配置的会话。会话手动设置的推理等级优先。">
      <SegmentedRadio labelledBy={id} options={options} value={value ?? ''} disabled={disabled}
        onChange={(level) => onChange(level || undefined)} />
      {levels.kind === 'pending' && <small>可选等级保存后自动给出。</small>}
    </FormRow>
  );
}

/**
 * 分段单选，按 WAI-ARIA 的 radiogroup：只有选中项在 Tab 序列里，方向键切换并选中。
 * 标为 stale 的选项只用来如实显示当前值，方向键不会切到它。
 */
function SegmentedRadio<T extends string>({ labelledBy, options, value, disabled, onChange }: {
  labelledBy: string;
  options: ReadonlyArray<{ value: T; label: string; stale?: boolean }>;
  value: T;
  disabled: boolean;
  onChange: (value: T) => void;
}) {
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const selectable = options.flatMap((option, index) => option.stale ? [] : [index]);

  function moveSelection(event: KeyboardEvent<HTMLButtonElement>, index: number): void {
    const step = event.key === 'ArrowRight' || event.key === 'ArrowDown' ? 1
      : event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : 0;
    if (step === 0 || selectable.length === 0) return;
    event.preventDefault();
    const position = selectable.indexOf(index);
    const next = selectable[position < 0 ? 0 : (position + step + selectable.length) % selectable.length]!;
    onChange(options[next]!.value);
    optionRefs.current[next]?.focus();
  }

  return (
    <div className="segmented model-segmented" role="radiogroup" aria-labelledby={labelledBy}>
      {options.map((option, index) => {
        const checked = option.value === value;
        return (
          <button
            key={option.value}
            ref={(element) => { optionRefs.current[index] = element; }}
            type="button"
            role="radio"
            aria-checked={checked}
            tabIndex={checked ? 0 : -1}
            className={[checked ? 'active' : '', option.stale ? 'stale' : ''].filter(Boolean).join(' ')}
            disabled={disabled}
            onClick={() => onChange(option.value)}
            onKeyDown={(event) => moveSelection(event, index)}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}
