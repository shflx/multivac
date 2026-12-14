import type { ModelProfile, ModelSettingsSnapshot, SessionSummaryModelProfileId } from '@multivac/contracts';
import type { TaskFilterOption } from '../tasks/task-filter.js';

export const FOLLOW_SESSION_MODEL_OPTION_ID = '';

export interface SessionSummaryModelView {
  /** 下拉控件的当前选中值；空字符串代表“跟随当前会话模型”。 */
  value: string;
  /** 下拉选项列表：首项为跟随当前会话模型，其次是已移除的失效占位（如有）与已配置的模型。 */
  options: TaskFilterOption[];
  /** 已选模型被移除或当前不可用时的明确提示；正常或跟随默认时为 null。 */
  warning: string | null;
}

export function isProfileUsable(profile: ModelProfile, snapshot: ModelSettingsSnapshot): boolean {
  const availability = snapshot.availability.find((item) => item.profileId === profile.profileId);
  return availability?.authenticated === true && availability.available === true && profile.capabilities !== null;
}

/**
 * 组装「会话摘要模型」下拉选项与失效提示。
 * 若先前选择的模型已被删除或当前不可用，仍保留选中展示并提示将回退到会话模型，方便用户改选或恢复默认。
 */
export function buildSessionSummaryModelView(
  selectedProfileId: SessionSummaryModelProfileId,
  snapshot: ModelSettingsSnapshot | null,
): SessionSummaryModelView {
  const options: TaskFilterOption[] = [{
    id: FOLLOW_SESSION_MODEL_OPTION_ID,
    label: '跟随当前会话模型',
    description: '使用会话自身当前所选模型生成摘要',
  }];

  if (!snapshot) {
    if (selectedProfileId !== null) {
      options.push({
        id: selectedProfileId,
        label: selectedProfileId,
        description: '正在读取模型配置…',
        disabled: true,
      });
    }
    return { value: selectedProfileId ?? FOLLOW_SESSION_MODEL_OPTION_ID, options, warning: null };
  }

  let warning: string | null = null;
  const current = selectedProfileId === null
    ? null
    : snapshot.profiles.find((profile) => profile.profileId === selectedProfileId) ?? null;

  if (selectedProfileId !== null && !current) {
    options.push({
      id: selectedProfileId,
      label: '已移除的模型（不可用）',
      description: '已不可用，将回退到会话模型',
      disabled: true,
    });
    warning = '所选会话摘要模型已被移除，将回退到会话模型；请重新选择或恢复为“跟随当前会话模型”。';
  }

  for (const profile of snapshot.profiles) {
    const usable = isProfileUsable(profile, snapshot);
    if (selectedProfileId === profile.profileId && !usable) {
      warning = `所选会话摘要模型「${profile.displayName}」当前不可用，将回退到会话模型；请重新选择或恢复为“跟随当前会话模型”。`;
    }
    options.push({
      id: profile.profileId,
      label: usable ? profile.displayName : `${profile.displayName}（不可用）`,
      description: `${profile.provider} / ${profile.modelId}`,
      disabled: !usable,
    });
  }

  return {
    value: selectedProfileId ?? FOLLOW_SESSION_MODEL_OPTION_ID,
    options,
    warning,
  };
}

/** 下拉控件值转换为偏好字段：空字符串表示恢复默认（null）。 */
export function sessionSummaryModelFromOption(optionId: string): SessionSummaryModelProfileId {
  return optionId ? optionId : null;
}
