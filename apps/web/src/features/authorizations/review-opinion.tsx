import { ScanEye } from 'lucide-react';
import type { ToolAuthorizationReview } from '@multivac/contracts';
import { REVIEW_STATE_LABELS, reviewElapsedText, reviewModelName } from '../assistant/tool-authorizations.js';

export function hasReviewOpinion(review: ToolAuthorizationReview | undefined): boolean {
  return review?.state === 'asked' || review?.state === 'error';
}

/**
 * 转人工时附带的只读审核意见：授权卡与 Inbox 详情共用。
 * 只呈现审核模型给出的结论与理由，不预选决定，也不改变可选的允许范围。
 */
export function ReviewOpinion({
  review,
  variant = 'card',
}: {
  review: ToolAuthorizationReview | undefined;
  variant?: 'card' | 'inline';
}) {
  if (review?.state !== 'asked' && review?.state !== 'error') return null;
  const elapsed = reviewElapsedText(review.elapsedMs);
  const meta = [reviewModelName(review), elapsed].filter(Boolean).join(' · ');
  return (
    <section className={`review-opinion${variant === 'inline' ? ' inline' : ''}`} aria-label="审核意见">
      <div className="review-opinion-head">
        {variant === 'card' && <ScanEye aria-hidden="true" />}
        <span className="review-opinion-title">
          {variant === 'inline' ? REVIEW_STATE_LABELS[review.state] : `审核意见 · ${REVIEW_STATE_LABELS[review.state]}`}
        </span>
        {meta && <small className="review-opinion-meta">{meta}</small>}
      </div>
      <p className="review-opinion-reason">{review.reason}</p>
    </section>
  );
}
