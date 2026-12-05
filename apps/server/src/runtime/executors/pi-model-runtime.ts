import { ModelRuntime, type CreateModelRuntimeOptions } from '@earendil-works/pi-coding-agent';
import type { StreamOptions } from '@earendil-works/pi-ai';
import { azureProvider } from '@earendil-works/pi-ai/providers/azure';
import { Guard } from 'typebox/guard';

const LEGACY_AZURE_PROVIDER = 'azure-openai-responses';
const RESPONSES_APIS = new Set(['openai-responses', 'azure-openai-responses', 'openai-codex-responses']);

function responsesOptions<T extends StreamOptions>(api: string, options: T | undefined): T | undefined {
  if (!RESPONSES_APIS.has(api)) return options;
  const onPayload: NonNullable<StreamOptions['onPayload']> = async (payload, model) => {
    const replacement = await options?.onPayload?.(payload, model);
    const body = replacement === undefined ? payload : replacement;
    // 保留调用方和协议自带的指令，只在缺省时补短指令，减少上游默认提示的输入开销。
    if (Guard.IsObjectNotArray(body) && body.instructions === undefined) {
      return { ...body, instructions: '请遵循对话中已有的开发者指令。' };
    }
    return replacement;
  };
  return Object.assign({}, options, { onPayload });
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
  runtime.stream = (model, context, options) => stream(model, context, responsesOptions(model.api, options));
  runtime.streamSimple = (model, context, options) => streamSimple(model, context, responsesOptions(model.api, options));
  return runtime;
}
