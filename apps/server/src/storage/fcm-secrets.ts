import { randomUUID, createPrivateKey } from 'node:crypto';
import { closeSync, constants, fsyncSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync,
  renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Type } from 'typebox';
import { MobileId, MobileRev } from '@multivac/contracts';
import { checkSchema } from '../modules/validation.js';

const accountSchema = Type.Object({
  type: Type.Literal('service_account'), project_id: Type.String({ pattern: '^[a-z][a-z0-9-]{4,28}[a-z0-9]$' }),
  client_email: Type.String({ pattern: '^[^\\s@]+@[^\\s@]+\\.gserviceaccount\\.com$' }), private_key: Type.String(),
});

function readPrivate(path: string, limit: number): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o777) !== 0o600 || stat.size > limit) throw new Error();
    return readFileSync(fd, 'utf8');
  } finally { closeSync(fd); }
}

/** token 文件按设备与版本不可变；数据库只保存已提交的版本。 */
export class FcmSecrets {
  private readonly root: string;
  private readonly tokens: string;
  constructor(private readonly dataDir: string) {
    this.root = join(dataDir, 'private', 'fcm');
    this.tokens = join(this.root, 'tokens');
  }
  private directories(create: boolean, tokens = true): boolean {
    const paths = [join(this.dataDir, 'private'), this.root];
    if (tokens) paths.push(this.tokens);
    for (const path of paths) {
      let stat = lstatSync(path, { throwIfNoEntry: false });
      if (!stat) {
        if (!create) return false;
        mkdirSync(path, { mode: 0o700 });
        stat = lstatSync(path);
      }
      if (!stat.isDirectory() || (stat.mode & 0o022)) throw new Error('推送私有目录不可用。');
    }
    return true;
  }
  account() {
    try {
      if (!this.directories(false, false)) return null;
      const value: unknown = JSON.parse(readPrivate(join(this.root, 'service-account.json'), 64 * 1024));
      if (!checkSchema(accountSchema, value) || createPrivateKey(value.private_key).asymmetricKeyType !== 'rsa') return null;
      return { projectId: value.project_id, email: value.client_email, key: value.private_key };
    } catch { return null; }
  }
  private path(id: string, revision: number): string {
    if (!checkSchema(MobileId, id) || !checkSchema(MobileRev, revision)) throw new Error('推送引用无效。');
    return join(this.tokens, `${id}.${revision}`);
  }
  read(id: string, revision: number): string | null {
    if (!this.directories(false)) return null;
    const path = this.path(id, revision);
    if (!lstatSync(path, { throwIfNoEntry: false })) return null;
    const token = readPrivate(path, 16 * 1024);
    if (!token || /[\p{Cc}\p{Cs}]/u.test(token)) throw new Error('推送资料无效。');
    return token;
  }
  write(id: string, revision: number, token: string): void {
    const target = this.path(id, revision);
    this.directories(true);
    const temp = join(this.tokens, `.${randomUUID()}.tmp`);
    const fd = openSync(temp, 'wx', 0o600);
    try {
      try { writeFileSync(fd, token); fsyncSync(fd); } finally { closeSync(fd); }
      renameSync(temp, target);
      const dir = openSync(this.tokens, 'r');
      try { fsyncSync(dir); } finally { closeSync(dir); }
    } finally {
      if (lstatSync(temp, { throwIfNoEntry: false })) unlinkSync(temp);
    }
  }
  /** 只清理本模块生成的文件；无法确认引用时由调用者保留文件。 */
  sweep(keep: (id: string, revision: number) => boolean): void {
    if (!this.directories(false)) return;
    for (const file of readdirSync(this.tokens)) {
      const [id, revision, extra] = file.split('.');
      if (!/^\.[a-f0-9-]{36}\.tmp$/.test(file)) {
        if (!checkSchema(MobileId, id) || extra !== undefined || !checkSchema(MobileRev, Number(revision)) ||
          String(Number(revision)) !== revision || keep(id, Number(revision))) continue;
      }
      unlinkSync(join(this.tokens, file));
    }
  }
}
