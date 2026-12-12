import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CoordinatorModelConfig, ModelProfileInput } from '@multivac/contracts';
import type { CreateModelRuntimeOptions } from '@earendil-works/pi-coding-agent';
import { createPiModelRuntime } from './pi-model-runtime.js';
import { buildPiModelsConfig, refreshPiModelCatalog } from './pi-model-settings-catalog.js';

/** 会话和无工具的单次请求共用同一模型目录与配置快照。 */
export async function createPiRequestRuntime(model: CoordinatorModelConfig, options: {
  agentDir: string; authPath?: string | undefined; modelsPath?: string | null | undefined;
  temporaryRoot?: string | undefined; signal?: AbortSignal;
}, createRuntime = createPiModelRuntime) {
  const baseOptions: CreateModelRuntimeOptions = {
    authPath: options.authPath ?? join(options.agentDir, 'auth.json'),
    modelsStorePath: join(options.agentDir, 'models-store.json'),
    modelsPath:
      options.modelsPath === undefined
        ? join(options.agentDir, 'models.json')
        : options.modelsPath,
    allowModelNetwork: false,
    ...(options.signal ? { signal: options.signal } : {}),
  };
  const { endpoint, protocol } = model;
  if ((model.source ?? 'base') === 'base') {
    const runtime = await createRuntime(baseOptions);
    await refreshPiModelCatalog(runtime, [model], options.signal);
    return runtime;
  }

  const temporaryRoot = options.temporaryRoot ?? tmpdir();
  await mkdir(temporaryRoot, { recursive: true, mode: 0o700 });
  const directory = await mkdtemp(join(temporaryRoot, 'multivac-session-model-'));
  try {
    const basePath = join(directory, 'base-models.json');
    await writeFile(basePath, '{"providers":{}}\n', { encoding: 'utf8', mode: 0o600 });
    const baseRuntime = await createRuntime({
      ...baseOptions,
      modelsPath: basePath,
      modelsStorePath: join(options.agentDir, 'models-store.json'),
      refreshOnCreate: true,
    });
    const profile: ModelProfileInput = {
      profileId: 'active-default',
      displayName: model.modelId,
      provider: model.provider,
      modelId: model.modelId,
      protocol: protocol as ModelProfileInput['protocol'],
      endpoint: endpoint ?? null,
      // 会话快照中的手动能力与模型配置同源，启动与恢复构建出相同的 Pi 模型。
      ...(model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow }),
      ...(model.imageInput === undefined ? {} : { imageInput: model.imageInput ? 'enabled' : 'disabled' }),
      ...(model.reasoning === undefined ? {}
        : { reasoning: model.reasoning ? 'enabled' as const : 'disabled' as const }),
    };
    await refreshPiModelCatalog(baseRuntime, [profile], options.signal);
    const { config } = buildPiModelsConfig([profile], baseRuntime);
    const candidatePath = join(directory, 'candidate-models.json');
    await writeFile(candidatePath, `${JSON.stringify(config, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    return await createRuntime({
      ...baseOptions,
      modelsPath: candidatePath,
      modelsStorePath: join(options.agentDir, 'models-store.json'),
      refreshOnCreate: true,
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
