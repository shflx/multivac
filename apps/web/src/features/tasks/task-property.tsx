import type { ReactNode } from 'react';

/** 任务详情属性列表中的一行：左侧名称，右侧取值或编辑入口。 */
export function TaskProperty({ label, children }: { label: string; children: ReactNode }) {
  return <div className="task-prop"><dt>{label}</dt><dd>{children}</dd></div>;
}
