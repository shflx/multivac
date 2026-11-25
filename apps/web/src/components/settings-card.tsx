import { useId, type ReactNode } from 'react';
import { ChevronDown } from 'lucide-react';
import { InfoTip } from './info-tip.js';

interface SettingsCardProps {
  title?: string;
  /** 卡片说明：一句话写这组设置的作用范围。 */
  description?: ReactNode;
  /** 共同规则等细节，收在“了解更多”里按需展开。 */
  details?: ReactNode;
  /** 标题旁 ⓘ 气泡里的说明，不占正文空间；与 details 二选一。 */
  info?: ReactNode;
  children: ReactNode;
}

/**
 * 设置卡片（按原型 SettingsCard）：白底描边卡片，可选标题与说明，里面一般是若干 SettingsRow。
 * 有标题时卡片以标题命名，读屏可按区域跳转。
 */
export function SettingsCard({ title, description, details, info, children }: SettingsCardProps) {
  const titleId = useId();
  return (
    <section className="settings-card" aria-labelledby={title ? titleId : undefined}>
      {(title || description) && (
        <header>
          {title && <div className="settings-card-title"><h2 id={titleId}>{title}</h2>{info && <InfoTip label={`${title}说明`}>{info}</InfoTip>}</div>}
          {description && <p>{description}</p>}
          {details && <SettingsMore>{details}</SettingsMore>}
        </header>
      )}
      {children}
    </section>
  );
}

interface SettingsRowProps {
  label: ReactNode;
  /** 一句话说明这项设置做什么；控件经 hintId 引用它。 */
  hint?: ReactNode;
  /** 生效时机、边界等细节，收在“了解更多”里按需展开。 */
  details?: ReactNode;
  /** 名称与说明的 id：控件经 aria-labelledby / aria-describedby 引用它们。 */
  labelId?: string;
  hintId?: string;
  /** 保存失败等原因：写在这一行下方（role="alert"）；控件可经 errorId 用 aria-describedby 关联。 */
  error?: string;
  errorId?: string;
  /** 右侧控件区；“已保存”标记（SavedMark）放在控件前面，与原型一致显示在控件左侧。 */
  children: ReactNode;
}

/**
 * 设置行（按原型 SettingsRow）：左边是名称与说明，右边是控件；宽度不够时控件折到说明下方。
 */
export function SettingsRow({ label, hint, details, labelId, hintId, error, errorId, children }: SettingsRowProps) {
  return (
    <div className="settings-row">
      <div className="settings-row-label">
        <strong id={labelId}>{label}</strong>
        {hint && <small id={hintId}>{hint}</small>}
        {details && <SettingsMore>{details}</SettingsMore>}
      </div>
      <div className="settings-row-control">{children}</div>
      {error && (
        <p className="form-error settings-row-error" id={errorId} role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

/** 说明的展开部分：默认收起，避免每项设置都堆着两三行规则。 */
function SettingsMore({ children }: { children: ReactNode }) {
  return (
    <details className="settings-more">
      <summary>了解更多<ChevronDown aria-hidden="true" /></summary>
      <div>{children}</div>
    </details>
  );
}
