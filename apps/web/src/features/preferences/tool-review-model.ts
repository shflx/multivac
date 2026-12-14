import type { ModelSettingsSnapshot, SessionSummaryModelProfileId } from '@multivac/contracts';
import type { TaskFilterOption } from '../tasks/task-filter.js';
import { isProfileUsable } from './session-summary-model.js';

export const UNCONFIGURED_REVIEW_MODEL_OPTION_ID = '';

export interface ToolReviewModelView {
  /** 下拉控件的当前选中值；空字符串代表未配置。 */
  value: string;
  /** 首项为未配置，其次是已移除的失效占位（如有）与已配置的模型。 */
  options: TaskFilterOption[];
  /** 已选模型被移除或当前不可用时的提示：此时不会回退到其他模型，申请全部交给你审核。 */
  warning: string | null;
}

/**
 * 组装「工具审核模型」下拉选项与失效提示。
 * 与会话摘要模型不同，这里没有回退项：未配置、模型被移除或不可用时都不会改用其他模型，申请交给你审核。
 */
export function buildToolReviewModelView(
  selectedProfileId: SessionSummaryModelProfileId,
  snapshot: ModelSettingsSnapshot | null,
): ToolReviewModelView {
  const options: TaskFilterOption[] = [{
    id: UNCONFIGURED_REVIEW_MODEL_OPTION_ID,
    label: '未配置',
    description: '全部授权申请由你审核',
  }];
  const value = selectedProfileId ?? UNCONFIGURED_REVIEW_MODEL_OPTION_ID;

  if (!snapshot) {
    if (selectedProfileId !== null) {
      options.push({ id: selectedProfileId, label: selectedProfileId, description: '正在读取模型配置…', disabled: true });
    }
    return { value, options, warning: null };
  }

  let warning: string | null = null;
  if (selectedProfileId !== null && !snapshot.profiles.some((profile) => profile.profileId === selectedProfileId)) {
    options.push({ id: selectedProfileId, label: '已移除的模型（不可用）', description: '申请将交给你审核', disabled: true });
    warning = '所选工具审核模型已被移除，申请将交给你审核；请重新选择或改为“未配置”。';
  }

  for (const profile of snapshot.profiles) {
    const usable = isProfileUsable(profile, snapshot);
    if (selectedProfileId === profile.profileId && !usable) {
      warning = `所选工具审核模型「${profile.displayName}」当前不可用，申请将交给你审核；请重新选择或改为“未配置”。`;
    }
    options.push({
      id: profile.profileId,
      label: usable ? profile.displayName : `${profile.displayName}（不可用）`,
      description: `${profile.provider} / ${profile.modelId}`,
      disabled: !usable,
    });
  }

  return { value, options, warning };
}

/** 下拉控件值转换为偏好字段：空字符串表示未配置（null）。 */
export function toolReviewModelFromOption(optionId: string): SessionSummaryModelProfileId {
  return optionId ? optionId : null;
}
