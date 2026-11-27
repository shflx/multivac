import type { CoordinatorModelConfig } from '@multivac/contracts';
import { equalModelEndpoints, safeModelProtocol } from '../../modules/sessions/model-selection-recovery.js';
import { resolvePiRequestEndpoint } from './pi-model-auth.js';
import { createPiRequestRuntime } from './pi-request-runtime.js';
import { securePiAuthFile } from './pi-credential-security.js';

export async function completePiText(selected: CoordinatorModelConfig, systemPrompt: string, text: string,
  signal: AbortSignal, paths: { agentDir: string; authPath: string; temporaryRoot: string }) {
  await securePiAuthFile(paths.authPath);
  const runtime = await createPiRequestRuntime(selected, { ...paths, signal });
  const model = runtime.getModel(selected.provider, selected.modelId);
  if (!model || !safeModelProtocol(model.api) || (selected.protocol && model.api !== selected.protocol)) throw new Error('模型不可用。');
  const endpoint = await resolvePiRequestEndpoint(runtime, model, selected.source === 'controlled' ? selected.endpoint ?? null : null,
    selected.source ?? 'base', signal);
  if (!endpoint || (selected.resolvedEndpoint && (endpoint.mode !== 'fixed' || !equalModelEndpoints(endpoint.endpoint, selected.resolvedEndpoint)))) {
    throw new Error('模型端点与默认配置不一致。');
  }
  const result = await runtime.completeSimple(model, { systemPrompt, messages: [{ role: 'user', content: text, timestamp: Date.now() }] }, {
    signal, timeoutMs: 30_000, maxRetries: 0, maxTokens: 5000,
    ...(selected.thinkingLevel && selected.thinkingLevel !== 'off' ? { reasoning: selected.thinkingLevel } : {}),
  });
  if (result.stopReason !== 'stop') throw new Error('模型未完成拆分。');
  return result.content.flatMap(part => part.type === 'text' ? [part.text] : []).join('');
}
