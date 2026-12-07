import type { SpeechSettings, UpdateSpeechSettings } from '@multivac/contracts';
import { SpeechError } from '../modules/speech/transcription-service.js';
import type { TranscriptionProvider } from '../modules/speech/transcription-provider.js';
import type { SpeechSettingsStore } from '../modules/speech/speech-settings.js';

export class SpeechSettingsService {
  constructor(
    private readonly store: SpeechSettingsStore,
    private readonly providers: SpeechSettings['providers'],
    private readonly createProvider: (name: string, key: string) => TranscriptionProvider | undefined,
    private readonly environment: { name: string; provider: TranscriptionProvider | undefined } | undefined,
    private readonly changed: () => void,
  ) {}

  get(): SpeechSettings {
    if (this.environment) return {
      revision: 0, enabled: !!this.environment.provider, configured: !!this.environment.provider,
      provider: this.environment.name, providers: this.providers, source: 'environment',
    };
    const { revision, enabled, provider, apiKey } = this.store.read();
    return { revision, enabled, provider, configured: !!apiKey, providers: this.providers, source: 'settings' };
  }

  update(input: UpdateSpeechSettings): SpeechSettings {
    if (this.environment) throw new SpeechError(409, 'ENVIRONMENT_LOCKED', '语音由环境变量配置。');
    // 校验版本与原子替换之间不让出执行权，同一服务进程内的并发保存不会互相覆盖。
    const current = this.store.read();
    if (current.revision !== input.revision) throw new SpeechError(409, 'SETTINGS_CONFLICT', '语音配置已更新，请刷新后重试。');
    if (!this.providers.some(provider => provider.id === input.provider) || (input.apiKey && input.clearKey)) {
      throw new SpeechError(400, 'INVALID_SPEECH_SETTINGS', '请核对服务商和密钥操作。');
    }
    const apiKey = input.clearKey ? null : input.apiKey ?? (input.provider === current.provider ? current.apiKey : null);
    const enabled = input.clearKey ? false : input.enabled;
    if (enabled && (!apiKey || !this.createProvider(input.provider, apiKey))) {
      throw new SpeechError(400, 'SPEECH_KEY_REQUIRED', '启用语音前请填写所选服务商的 API Key。');
    }
    this.store.save({ revision: current.revision + 1, enabled, provider: input.provider, apiKey });
    this.changed();
    return this.get();
  }

  resolve(): TranscriptionProvider | undefined {
    if (this.environment) return this.environment.provider;
    try {
      const { enabled, provider, apiKey } = this.store.read();
      return enabled && apiKey ? this.createProvider(provider, apiKey) : undefined;
    } catch {
      return undefined;
    }
  }
}
