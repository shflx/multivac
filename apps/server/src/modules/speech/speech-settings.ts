/** 语音能力的私有配置；密钥只在服务端读写，不进入公共响应。 */
export interface StoredSpeechSettings {
  revision: number;
  enabled: boolean;
  provider: string;
  apiKey: string | null;
}

/** 私有配置的读写端口，由存储层提供具体实现。 */
export interface SpeechSettingsStore {
  read(): StoredSpeechSettings;
  save(state: StoredSpeechSettings): void;
}
