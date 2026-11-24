import type { ReactNode } from 'react';
import { SavedMark, type SavedFlash } from '../../components/saved-mark.js';
import { InfoTip } from '../../components/info-tip.js';

/** 模型页里会显示“已保存”的几处：“配置”与“API Key”小节标题旁。 */
export type ModelSavedPart = 'config' | 'key';

/** 详情里带小节标题的一节（配置、API Key、连接检查共用）：标题旁可放低频规则说明与“已保存”。 */
export function ModelSection({
  title,
  saved,
  target,
  className,
  info,
  status,
  children,
}: {
  title: string;
  /** 低频但需要可查的规则，收进标题旁的说明气泡，不占正文。 */
  info?: ReactNode;
  /** 标题后的简短状态，例如 API Key 是否已保存。 */
  status?: ReactNode;
  saved?: SavedFlash<ModelSavedPart>;
  target?: ModelSavedPart;
  className?: string;
  children: ReactNode;
}) {
  return (
    <section className={`detail-section model-section${className ? ` ${className}` : ''}`}>
      <div className="section-title">
        <h3>{title}</h3>
        {info && <InfoTip label={`${title}说明`}>{info}</InfoTip>}
        {status}
        {saved && target && <SavedMark saved={saved} target={target} />}
      </div>
      {children}
    </section>
  );
}
