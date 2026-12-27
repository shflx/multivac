import { LoaderCircle } from 'lucide-react';
import type { ReactNode } from 'react';
import type { ProjectDirectoryKind } from '@multivac/contracts';
import { PROJECT_DIRECTORY_KINDS } from './project-directories.js';

/**
 * 项目确认卡的共用内容（设计 5.5：对话创建与“新建项目…”共用同一张卡）：新建项目卡的标题、说明与“执行”一行，
 * 目录的类型、路径与规则，以及挂载、卸载目录时的说明。界面上的确认卡与对话中 Multivac 提出的确认卡都用这里，
 * 两条路径的内容一致。
 */

/** 新建项目卡的外壳文字（原型 ProjectCard）。 */
export const NEW_PROJECT_CARD = {
  title: '新建项目',
  description: '确认后自动带一个同名工作区',
  confirmLabel: '创建项目',
} as const;

/** 新建项目与挂载目录确认卡共用的读写范围说明。 */
export const PROJECT_EXECUTION_NOTE = '项目内的工作会话和新启动的任务可直接读写这个目录及其子目录，不再逐次确认；读写获准范围外的文件仍按原规则确认。';

/** 设置与对话中的挂载确认卡共用，说明生效时间、命令风险和适用范围。 */
export const MOUNT_DIRECTORY_NOTES: readonly string[] = [
  '已有会话也会生效，从下一次操作开始。',
  '命令也可以在这里运行；目录不是隔离边界，命令仍可能访问目录外的文件。',
  '主目录和已有会话的工作目录不变。',
  '不适用于全局 Multivac、书伴、笔记助手和旧的隔离任务。',
];

/** 卸载时说明保留的文件与访问权限；卸载主目录时另提示接替规则。 */
export function unmountDirectoryNotes(primary: boolean): string[] {
  return [
    ...(primary ? ['它是主目录，卸载后由下一个目录接替。'] : []),
    '目录和其中的文件不会被删除，之后可以重新挂载。',
    '以它为工作目录的已有会话，以及你单独授权过的访问，不受影响。',
  ];
}

/** 切换主目录只改变新会话的默认工作目录，不改变访问范围。 */
export const PRIMARY_DIRECTORY_NOTES: readonly string[] = [
  '之后新建的会话默认在这里工作，已有会话的工作目录不变。',
  '项目可访问的目录不变。',
];

interface ProjectDirectoryRuleProps {
  kind: ProjectDirectoryKind;
  /** 将使用的路径；还不知道时为 null（显示 placeholder）。 */
  path: string | null;
  /** 正在向服务端核对。 */
  checking?: boolean;
  /** 路径还不知道时的说明。 */
  placeholder?: ReactNode;
  /** 需要读屏随核对结果播报时（可编辑的新建项目卡）。 */
  live?: boolean;
}

/** 目录的类型、路径与这类目录的规则（新建项目卡的“目录”一栏）。 */
export function ProjectDirectoryRule({ kind, path, checking = false, placeholder, live = false }: ProjectDirectoryRuleProps) {
  const rule = PROJECT_DIRECTORY_KINDS[kind];
  return (
    <span className="directory-rule" {...(live ? { 'aria-live': 'polite' as const } : {})} data-directory-kind={kind}>
      <span>
        <strong>{rule.label}</strong>
        {checking ? (
          <small className="directory-rule-checking">
            <LoaderCircle className="spin" aria-hidden="true" />
            正在核对目录
          </small>
        ) : path ? (
          <code>{path}</code>
        ) : (
          <small>{placeholder ?? '未能核对这个目录'}</small>
        )}
      </span>
      <small>{rule.rule}</small>
    </span>
  );
}
