import { stat } from 'node:fs/promises';
import type { ReviewPaths } from '../modules/tool-authorization/sensitive-path.js';
import { type CoordinatorModelConfig, type ToolAuthorizationRequest, type ToolAuthorizationReview } from '@multivac/contracts';
import { parseAdvice, REVIEW_POLICY, reviewMessage, type ReviewContext } from '../modules/tool-authorization/review-policy.js';
import type { HarnessRuntime } from '../runtime/executors/harness.js';
import { isDeepStrictEqual } from 'node:util';

type Model = Extract<ToolAuthorizationReview, { state: 'allowed' }>['model'];
export type ReviewOutcome = { state: 'allowed'; model: Model; reason: string } |
  { state: 'error' | 'asked'; model: Model | { profileId: string }; reason: string };

export function prepareReview(request: ToolAuthorizationRequest, args: unknown, deps: {
  paths: ReviewPaths;
  context: () => ReviewContext | undefined;
  versionGuard: () => () => void;
  resolve: (profileId: string) => Promise<CoordinatorModelConfig | null>;
  complete: HarnessRuntime['reviewToolAuthorization'];
}, resolvedTargets?: readonly string[]) {
  const context = deps.context();
  if (!context) return;
  const { profileId, runtimeSessionId } = context;
  let model: Model | { profileId: string } = { profileId };
  const assertVersion = deps.versionGuard();
  const route = reviewMessage(context, request, args, deps.paths, resolvedTargets);
  function current() {
    try {
      assertVersion();
      return isDeepStrictEqual(context, deps.context());
    } catch { return false; }
  }
  const base = {
    profileId, current,
    changed: () => ({ state: 'asked' as const, model, reason: '审核配置或执行上下文已变化。' }),
    unavailable: () => ({ state: 'error' as const, model, reason: '模型不可用或结果无效' }),
    timeout: () => ({ state: 'error' as const, model, reason: '审核超时' }),
  };
  if (route.kind === 'read') return {
    ...base, kind: 'read' as const,
    async checkRead(): Promise<Exclude<ReviewOutcome, { state: 'allowed' }> | undefined> {
      const [file, config] = await Promise.all([stat(request.targetPath).then(info => info.isFile(), () => false), deps.resolve(profileId)]);
      if (!file) return { state: 'asked', model, reason: '无法确认普通文件' };
      if (!config) return base.unavailable();
    },
  };
  return {
    ...base, kind: 'review' as const,
    async run(signal: AbortSignal): Promise<ReviewOutcome> {
      if (route.kind === 'manual') return { state: 'asked', model, reason: route.reason };
      const config = await deps.resolve(profileId);
      if (!config || !deps.complete || !runtimeSessionId) return base.unavailable();
      if (signal.aborted || !current()) return base.changed();
      model = { profileId, provider: config.provider, modelId: config.modelId };
      const text = await deps.complete(request.sessionId, runtimeSessionId, config, REVIEW_POLICY, route.message, signal);
      const advice = parseAdvice(text);
      if (advice.decision === 'ask') return { state: 'asked', model, reason: advice.reason };
      if (signal.aborted || !current() || !isDeepStrictEqual(config, await deps.resolve(profileId))) {
        return base.changed();
      }
      return { state: 'allowed', model, reason: advice.reason };
    },
  };
}
export type ReviewPlan = NonNullable<ReturnType<typeof prepareReview>>;
