import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { SpeechKeySchema } from '@multivac/contracts';
import { Type } from 'typebox';
import { Check } from 'typebox/value';

const PrivateSettingsSchema = Type.Object({
  revision: Type.Integer({ minimum: 0 }), enabled: Type.Boolean(), provider: Type.String(),
  apiKey: Type.Union([Type.Null(), SpeechKeySchema]),
}, { additionalProperties: false });
type PrivateSettings = Type.Static<typeof PrivateSettingsSchema>;

export class SpeechSettingsStore {
  constructor(private readonly path: string) {}

  read(): PrivateSettings {
    try {
      const data: unknown = JSON.parse(readFileSync(this.path, 'utf8'));
      if (!Check(PrivateSettingsSchema, data)) throw new Error('Invalid speech settings');
      return data;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { revision: 0, enabled: false, provider: 'deepseek', apiKey: null };
      throw error;
    }
  }

  save(state: PrivateSettings): void {
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    const temporaryPath = `${this.path}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temporaryPath, `${JSON.stringify(state)}\n`, { mode: 0o600, flag: 'wx' });
      chmodSync(temporaryPath, 0o600);
      renameSync(temporaryPath, this.path);
    } finally {
      rmSync(temporaryPath, { force: true });
    }
  }
}
