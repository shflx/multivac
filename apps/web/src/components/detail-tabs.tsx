import type { ReactNode } from 'react';

/** 详情内的一个页签；count 大于 0 时以淡色小块跟在名称后。 */
export interface DetailTab<T extends string> {
  id: T;
  label: string;
  count?: number | undefined;
}

/**
 * 详情页签（MCP 服务、Skill 等详情共用）：通栏下划线样式，底线贯穿详情宽度，当前页签以深色文字和下划线标出。
 * 面板由调用方用 DetailTabPanel 渲染，切换时保持挂载，保留各页内的输入与展开状态。
 */
export function DetailTabs<T extends string>({ label, tabs, value, onChange }: {
  label: string; tabs: DetailTab<T>[]; value: T; onChange: (value: T) => void;
}) {
  return <div className="detail-tabs" role="tablist" aria-label={label}>
    {tabs.map((tab) => <button key={tab.id} type="button" role="tab" aria-selected={value === tab.id} className={value === tab.id ? 'active' : undefined} onClick={() => onChange(tab.id)}>
      {tab.label}{tab.count ? <span>{tab.count}</span> : null}
    </button>)}
  </div>;
}

export function DetailTabPanel({ label, hidden, children }: { label: string; hidden: boolean; children: ReactNode }) {
  return <div className="detail-tab-panel" role="tabpanel" aria-label={label} hidden={hidden}>{children}</div>;
}
