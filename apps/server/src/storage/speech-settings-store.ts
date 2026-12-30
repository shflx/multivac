import { randomUUID } from 'node:crypto';
import { closeSync, rmSync, writeFileSync } from 'node:fs';
import { openPrivateOutput, privateDirectory, readPrivateText } from '../host/private-storage.js';
import { publishFileSync } from '../host/durable-files.js';
import { dirname } from 'node:path';
import { SpeechKeySchema } from '@multivac/contracts';
import { Type } from 'typebox';
import { Check } from 'typebox/value';
import type { SpeechSettingsStore, StoredSpeechSettings } from '../modules/speech/speech-settings.js';

const PrivateSettingsSchema = Type.Object({
  revision: Type.Integer({ minimum: 0 }), enabled: Type.Boolean(), provider: Type.String(),
  apiKey: Type.Union([Type.Null(), SpeechKeySchema]),
}, { additionalProperties: false });
export class FileSpeechSettingsStore implements SpeechSettingsStore {
  constructor(private readonly path: string) {}

  read(): StoredSpeechSettings {
    try {
      const data: unknown = JSON.parse(readPrivateText(this.path));
      if (!Check(PrivateSettingsSchema, data)) throw new Error('Invalid speech settings');
      return data;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { revision: 0, enabled: false, provider: 'deepseek', apiKey: null };
      throw error;
    }
  }

  save(state: StoredSpeechSettings): void {
    privateDirectory(dirname(this.path));
    const temporaryPath = `${this.path}.${randomUUID()}.tmp`;
    const descriptor = openPrivateOutput(temporaryPath);
    try {
      try { writeFileSync(descriptor, `${JSON.stringify(state)}\n`, { flush: true }); }
      finally { closeSync(descriptor); }
      publishFileSync(temporaryPath, this.path, 'replace');
    } finally {
      rmSync(temporaryPath, { force: true });
    }
  }
}
