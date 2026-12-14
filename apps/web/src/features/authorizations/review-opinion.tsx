import { ScanEye } from 'lucide-react';
import type { ToolAuthorizationReview } from '@multivac/contracts';
import { REVIEW_STATE_LABELS, reviewElapsedText, reviewModelText } from '../assistant/tool-authorizations.js';

/**
 * 转人工时附带的只读审核意见：授权卡与 Inbox 详情共用。
 * 只呈现审核模型给出的结论与理由，不预选决定，也不改变可选的允许范围。
 */
export function ReviewOpinion({ review }: { review: ToolAuthorizationReview | undefined }) {
  if (review?.state !== 'asked' && review?.state !== 'error') return null;
  const elapsed = reviewElapsedText(review.elapsedMs);
  return (
    <section className="review-opinion" aria-label="审核意见">
      <div className="review-opinion-head">
        <ScanEye aria-hidden="true" />
        <span>审核意见 · {REVIEW_STATE_LABELS[review.state]}</span>
      </div>
      <p>{review.reason}</p>
      <small>审核模型 {reviewModelText(review)}{elapsed ? ` · 用时 ${elapsed}` : ''} · 仅供参考，由你决定</small>
    </section>
  );
}
