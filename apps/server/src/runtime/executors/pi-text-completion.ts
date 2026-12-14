import type { CoordinatorModelConfig } from '@multivac/contracts';
import { ImageError } from '../../application/validate-image.js';
import type { CoordinatorImage } from '../../modules/sessions/coordinator-adapter.js';
import { equalModelEndpoints, safeModelProtocol } from '../../modules/sessions/model-selection-recovery.js';
import { resolvePiRequestEndpoint } from './pi-model-auth.js';
import { createPiRequestRuntime } from './pi-request-runtime.js';
import type { ModelUsageRecorder } from '../../modules/usage/model-usage.js';
import { usageModelRuntime } from './usage-model-runtime.js';
import { securePiAuthFile } from './pi-credential-security.js';

export async function completePiText(selected: CoordinatorModelConfig, systemPrompt: string, text: string,
  signal: AbortSignal, paths: { agentDir: string; authPath: string; temporaryRoot: string }, images: readonly CoordinatorImage[] = [],
  options?: { purpose: 'progress_summary' | 'tool_review'; maxTokens: number; usage: { sessionId: string; runtimeSessionId: string; recorder: ModelUsageRecorder } }) {
  await securePiAuthFile(paths.authPath);
  const runtime = await createPiRequestRuntime(selected, { ...paths, signal });
  const model = runtime.getModel(selected.provider, selected.modelId);
  if (!model || !safeModelProtocol(model.api) || (selected.protocol && model.api !== selected.protocol)) throw new Error('模型不可用。');
  if (images.length && !model.input?.includes('image')) throw new ImageError(422, '全局默认模型未声明支持图片输入，请选择支持图片的模型后重试。');
  const endpoint = await resolvePiRequestEndpoint(runtime, model, selected.source === 'controlled' ? selected.endpoint ?? null : null,
    selected.source ?? 'base', signal);
  if (!endpoint || (selected.resolvedEndpoint && (endpoint.mode !== 'fixed' || !equalModelEndpoints(endpoint.endpoint, selected.resolvedEndpoint)))) {
    throw new Error('模型端点与默认配置不一致。');
  }
  const content = images.length ? [
    { type: 'text' as const, text },
    ...images.map(({ data, mimeType }) => ({ type: 'image' as const, data, mimeType })),
  ] : text;
  const completion = options
    ? usageModelRuntime(runtime, options.usage.sessionId, options.usage.runtimeSessionId, options.usage.recorder, () => options.purpose)
    : runtime;
  const result = await completion.completeSimple(model, { systemPrompt, messages: [{ role: 'user', content, timestamp: Date.now() }] }, {
    signal, timeoutMs: 30_000, maxRetries: 0, maxTokens: options?.maxTokens ?? 5000,
    ...(selected.thinkingLevel && selected.thinkingLevel !== 'off' ? { reasoning: selected.thinkingLevel } : {}),
  });
  if (options?.purpose === 'tool_review' && (result.content.length !== 1 || result.content[0]?.type !== 'text')) throw new Error('审核结果不是单段文本。');
  if (result.stopReason !== 'stop') throw new Error(options ? '模型未完成进展摘要。' : '模型未完成拆分。');
  return result.content.flatMap(part => part.type === 'text' ? [part.text] : []).join('');
}
