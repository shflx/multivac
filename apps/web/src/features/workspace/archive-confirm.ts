import { Archive, RotateCcw } from 'lucide-react';
import type { SessionArchivePreview } from '@multivac/contracts';
import type { ConfirmOptions } from '../../components/confirm-card.js';
import { previewSessionArchive } from '../../data/workspace-api.js';
import { archiveDirectoryDetails } from './temp-retention.js';

type ConfirmContentOptions = Pick<ConfirmOptions, 'title' | 'description' | 'details' | 'icon' | 'confirmLabel'>;
type ConfirmInput = { sessionId: string; title: string } & Pick<ConfirmOptions, 'action' | 'fallbackFocus'>;

/**
 * 归档会话的确认卡内容，各处归档共用同一套文案。
 * 归档可以恢复，按普通操作确认（焦点在“归档”上，Enter 直接确认）。
 *
 * 工作目录的去留按归档前的核对写明（提示一次）：临时目录里有文件时列出文件与保留时长，
 * 为空时归档一并删除；preview 为 null（没能核对）时写出通用规则。
 */
export function archiveConfirmOptions(title: string, preview: SessionArchivePreview | null): ConfirmContentOptions {
  return {
    title: `归档「${title}」`,
    description: '归档后不再出现在工作区中。',
    details: [...archiveDirectoryDetails(preview), '可以在“设置 · 归档”中恢复。'],
    icon: Archive,
    confirmLabel: '归档',
  };
}

/**
 * 重置会话的确认卡内容：原会话归档（目录去留沿用归档规则），新会话保留工作配置但不继承历史。
 * 原会话可以恢复，按普通操作确认（焦点在“重置”上，Enter 直接确认）。
 */
export function resetConfirmOptions(title: string, preview: SessionArchivePreview | null): ConfirmContentOptions {
  // 临时目录的会话由服务端为新会话分配新的临时目录；项目会话继续使用项目目录。
  const directory = preview?.workingDirectory.kind === 'session-temp'
    ? '新会话使用新的临时目录。'
    : preview ? '新会话继续使用项目目录。' : null;
  return {
    title: `重置「${title}」`,
    description: '在原位置以相同配置开始新会话，原会话归档。',
    details: [
      '保留名称、所属工作区、当前模型、推理等级与常驻智能体；不继承对话历史、草稿与临时选择的智能体。',
      ...archiveDirectoryDetails(preview).map((line) => `原会话：${line}`),
      ...(directory ? [directory] : []),
      '原会话可以在“设置 · 归档”中恢复。',
    ],
    icon: RotateCcw,
    confirmLabel: '重置',
  };
}

/** 先核对会话的工作目录，再打开确认卡；核对失败不妨碍操作，卡上改写通用规则。 */
async function confirmWithPreview(
  confirm: (options: ConfirmOptions) => Promise<boolean>,
  input: ConfirmInput,
  content: (title: string, preview: SessionArchivePreview | null) => ConfirmContentOptions,
): Promise<boolean> {
  const preview = await previewSessionArchive(input.sessionId).catch(() => null);
  return confirm({
    ...content(input.title, preview),
    ...(input.action ? { action: input.action } : {}),
    ...(input.fallbackFocus ? { fallbackFocus: input.fallbackFocus } : {}),
  });
}

/** 打开归档确认卡（先核对临时目录里是否有文件、当前保留时长）。 */
export function confirmArchive(confirm: (options: ConfirmOptions) => Promise<boolean>, input: ConfirmInput): Promise<boolean> {
  return confirmWithPreview(confirm, input, archiveConfirmOptions);
}

/** 打开重置确认卡：原会话的目录去留与归档一致，同样先核对一次。 */
export function confirmReset(confirm: (options: ConfirmOptions) => Promise<boolean>, input: ConfirmInput): Promise<boolean> {
  return confirmWithPreview(confirm, input, resetConfirmOptions);
}
