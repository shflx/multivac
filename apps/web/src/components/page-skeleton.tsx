import { LoaderCircle } from 'lucide-react';
import './page-skeleton.css';

export type PageSkeletonVariant = 'canvas' | 'split' | 'cards' | 'list';

/**
 * 管理页通用加载骨架：替代裸露在左上角的纯文字加载提示，
 * 通过 220ms 延迟渐入避免快速加载闪烁，并通过屏幕阅读器播报当前加载文案。
 */
export function PageSkeleton({
  variant = 'cards',
  label = '正在加载…',
}: {
  variant?: PageSkeletonVariant;
  label?: string;
}) {
  if (variant === 'canvas') {
    return (
      <div className="page-skeleton canvas" role="status" aria-live="polite">
        <span className="page-skeleton-pill">
          <LoaderCircle className="spin" aria-hidden="true" />
          <span>{label}</span>
        </span>
      </div>
    );
  }

  if (variant === 'split') {
    return (
      <div className="page-skeleton split" role="status" aria-label={label}>
        <div className="page-skeleton-pane-left" aria-hidden="true">
          <span className="sk-bar" style={{ width: '42%', height: 14, marginBottom: 4 }} />
          {[78, 64, 86, 58].map((w, i) => (
            <div className="page-skeleton-row" key={i}>
              <span className="sk-bar" style={{ width: `${w}%`, height: 13 }} />
              <span className="sk-bar" style={{ width: `${Math.max(36, w - 26)}%`, height: 10 }} />
            </div>
          ))}
        </div>
        <div className="page-skeleton-pane-right" aria-hidden="true">
          <span className="sk-bar" style={{ width: '36%', height: 22 }} />
          <span className="sk-bar" style={{ width: '24%', height: 12, marginBottom: 8 }} />
          <span className="sk-bar" style={{ width: '92%', height: 13 }} />
          <span className="sk-bar" style={{ width: '84%', height: 13 }} />
          <span className="sk-bar" style={{ width: '68%', height: 13 }} />
          <div className="page-skeleton-card" style={{ marginTop: 10 }}>
            <span className="sk-bar" style={{ width: '45%', height: 13 }} />
            <span className="sk-bar" style={{ width: '76%', height: 12 }} />
          </div>
        </div>
        <span className="sr-only">{label}</span>
      </div>
    );
  }

  if (variant === 'list') {
    return (
      <div className="page-skeleton list" role="status" aria-label={label}>
        {[62, 48, 74, 54].map((w, i) => (
          <div className="page-skeleton-list-item" key={i} aria-hidden="true">
            <span className="sk-bar" style={{ width: 16, height: 16, borderRadius: 999, flexShrink: 0 }} />
            <span className="sk-bar" style={{ width: `${w}%`, height: 13 }} />
          </div>
        ))}
        <span className="sr-only">{label}</span>
      </div>
    );
  }

  return (
    <div className="page-skeleton cards" role="status" aria-label={label}>
      {[0, 1].map((idx) => (
        <div className="page-skeleton-card" key={idx} aria-hidden="true">
          <span className="sk-bar" style={{ width: idx === 0 ? '32%' : '28%', height: 16 }} />
          <span className="sk-bar" style={{ width: idx === 0 ? '78%' : '66%', height: 12 }} />
          <span className="sk-bar" style={{ width: idx === 0 ? '56%' : '48%', height: 12 }} />
        </div>
      ))}
      <span className="sr-only">{label}</span>
    </div>
  );
}
