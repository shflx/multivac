import { type CoordinatorModelConfig, type ToolAuthorizationRequest, type ToolAuthorizationReview } from '@multivac/contracts';
import { parseAdvice, REVIEW_POLICY, reviewMessage, type ReviewContext } from '../modules/tool-authorization/review-policy.js';
import type { HarnessRuntime } from '../runtime/executors/harness.js';
import { isDeepStrictEqual } from 'node:util';

type Model = Extract<ToolAuthorizationReview, { state: 'allowed' }>['model'];
export type ReviewOutcome = { state: 'allowed'; model: Model; reason: string } |
  { state: 'error' | 'asked'; model: Model | { profileId: string }; reason: string };

export function prepareReview(request: ToolAuthorizationRequest, args: unknown, deps: {
  context: () => ReviewContext | undefined;
  versionGuard: () => () => void;
  resolve: (profileId: string) => Promise<CoordinatorModelConfig | null>;
  complete: HarnessRuntime['reviewToolAuthorization'];
}) {
  const context = deps.context();
  if (!context) return;
  const { profileId, runtimeSessionId } = context;
  let model: Model | { profileId: string } = { profileId };
  const assertVersion = deps.versionGuard();
  const message = reviewMessage(context, request, args);
  function current() {
    assertVersion();
    return isDeepStrictEqual(context, deps.context());
  }
  return {
    profileId, current, model: () => model,
    async run(signal: AbortSignal): Promise<ReviewOutcome> {
      if (!message) return { state: 'asked', model, reason: '意图或参数不完整、超限或需人工确认。' };
      const config = await deps.resolve(profileId);
      if (!config || !deps.complete || !runtimeSessionId || signal.aborted || !current()) throw new Error('审核模型不可用。');
      model = { profileId, provider: config.provider, modelId: config.modelId };
      const text = await deps.complete(request.sessionId, runtimeSessionId, config, REVIEW_POLICY, message, signal);
      const advice = parseAdvice(text);
      if (advice.decision === 'ask') return { state: 'asked', model, reason: advice.reason };
      if (signal.aborted || !current() || !isDeepStrictEqual(config, await deps.resolve(profileId))) throw new Error('审核配置已变更。');
      return { state: 'allowed', model, reason: advice.reason };
    },
  };
}
export type ReviewPlan = NonNullable<ReturnType<typeof prepareReview>>;
