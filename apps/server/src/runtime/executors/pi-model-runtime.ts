import { ModelRuntime, type CreateModelRuntimeOptions } from '@earendil-works/pi-coding-agent';
import type { Context, StreamOptions } from '@earendil-works/pi-ai';
import { azureProvider } from '@earendil-works/pi-ai/providers/azure';
import { Guard } from 'typebox/guard';
import { MULTIVAC_SYSTEM_DYNAMIC_BOUNDARY } from './controlled-resource-loader.js';

const LEGACY_AZURE_PROVIDER = 'azure-openai-responses';
const RESPONSES_APIS = new Set(['openai-responses', 'azure-openai-responses', 'openai-codex-responses']);
const ANTHROPIC_API = 'anthropic-messages';

function stripBoundaryMarker(text: string): string {
  if (!text.includes(MULTIVAC_SYSTEM_DYNAMIC_BOUNDARY)) return text;
  const index = text.indexOf(MULTIVAC_SYSTEM_DYNAMIC_BOUNDARY);
  const before = text.slice(0, index).trimEnd();
  const after = text.slice(index + MULTIVAC_SYSTEM_DYNAMIC_BOUNDARY.length).trimStart();
  return before && after ? `${before}\n\n${after}` : before || after;
}

/** 非 Anthropic 协议不需要内部拆块标记，发包前将其清理为普通分段。 */
function stripBoundaryFromContext(api: string, context: Context): Context {
  if (api === ANTHROPIC_API) return context;
  let changed = false;
  const systemPrompt = typeof context.systemPrompt === 'string' && context.systemPrompt.includes(MULTIVAC_SYSTEM_DYNAMIC_BOUNDARY)
    ? (changed = true, stripBoundaryMarker(context.systemPrompt))
    : context.systemPrompt;
  const messages = context.messages.map(message => {
    if (message.role !== 'system' || typeof message.content !== 'string' || !message.content.includes(MULTIVAC_SYSTEM_DYNAMIC_BOUNDARY)) {
      return message;
    }
    changed = true;
    return { ...message, content: stripBoundaryMarker(message.content) };
  });
  return changed ? { ...context, ...(systemPrompt !== undefined ? { systemPrompt } : {}), messages } : context;
}

/**
 * Anthropic 路径按边界标记把系统提示拆分为“公共前缀块 + 动态尾部块”：
 * - 保留 SDK 已有块（如 OAuth 身份块）与原有的 cache_control 位置；
 * - 仅将包含标记的文本块拆为两块，原 cache_control 留在公共前缀块，动态尾部块不新增断点。
 */
function splitAnthropicSystemPayload(body: Record<string, unknown>): Record<string, unknown> | undefined {
  if (!Array.isArray(body.system)) return undefined;
  let split = false;
  const nextSystem: unknown[] = [];
  for (const block of body.system) {
    if (
      Guard.IsObjectNotArray(block) &&
      block.type === 'text' &&
      typeof block.text === 'string' &&
      block.text.includes(MULTIVAC_SYSTEM_DYNAMIC_BOUNDARY)
    ) {
      split = true;
      const index = block.text.indexOf(MULTIVAC_SYSTEM_DYNAMIC_BOUNDARY);
      const shared = block.text.slice(0, index).trimEnd();
      const dynamic = block.text.slice(index + MULTIVAC_SYSTEM_DYNAMIC_BOUNDARY.length).trimStart();
      if (shared && dynamic) {
        nextSystem.push({ ...block, text: shared });
        nextSystem.push({ type: 'text', text: dynamic });
      } else {
        nextSystem.push({ ...block, text: shared || dynamic });
      }
      continue;
    }
    nextSystem.push(block);
  }
  return split ? { ...body, system: nextSystem } : undefined;
}

function protocolOptions<T extends StreamOptions>(api: string, options: T | undefined): T | undefined {
  if (!RESPONSES_APIS.has(api) && api !== ANTHROPIC_API) return options;
  const onPayload: NonNullable<StreamOptions['onPayload']> = async (payload, model) => {
    const replacement = await options?.onPayload?.(payload, model);
    const body = replacement === undefined ? payload : replacement;
    if (!Guard.IsObjectNotArray(body)) return replacement;
    if (RESPONSES_APIS.has(api) && body.instructions === undefined) {
      // 保留调用方和协议自带的指令，只在缺省时补短指令，减少上游默认提示的输入开销。
      return { ...body, instructions: '请遵循对话中已有的开发者指令。' };
    }
    if (api === ANTHROPIC_API) {
      const updated = splitAnthropicSystemPayload(body);
      if (updated) return updated;
    }
    return replacement;
  };
  // OpenAI Responses 24h 缓存保留无额外写入溢价，调用方未显式指定 cacheRetention 时默认启用 long；
  // Anthropic 1h 缓存有写溢价，保持 SDK 默认 short。
  const defaultRetention = RESPONSES_APIS.has(api) && options?.cacheRetention === undefined
    ? { cacheRetention: 'long' as const }
    : {};
  return Object.assign({}, options, defaultRetention, { onPayload });
}

export async function createPiModelRuntime(options: CreateModelRuntimeOptions): Promise<ModelRuntime> {
  const runtime = await ModelRuntime.create(options);
  const azure = azureProvider();
  // 旧会话和凭据按 provider ID 绑定。沿用旧 ID、认证和动态端点解析。
  const getModels = () => azure.getModels().filter(model => model.api === LEGACY_AZURE_PROVIDER)
    .map(model => ({ ...model, provider: LEGACY_AZURE_PROVIDER }));
  runtime.registerNativeProvider({ ...azure, id: LEGACY_AZURE_PROVIDER, getModels, getAllModels: getModels });
  await runtime.refresh({ providers: [LEGACY_AZURE_PROVIDER], allowNetwork: false,
    ...(options.signal ? { signal: options.signal } : {}) });
  // Pi 的 complete 和 completeSimple 分别委托给这两个入口，包括无工具的单次请求。
  const stream = runtime.stream.bind(runtime);
  const streamSimple = runtime.streamSimple.bind(runtime);
  runtime.stream = (model, context, options) => stream(model, stripBoundaryFromContext(model.api, context), protocolOptions(model.api, options));
  runtime.streamSimple = (model, context, options) => streamSimple(model, stripBoundaryFromContext(model.api, context), protocolOptions(model.api, options));
  return runtime;
}
