import { timingSafeEqual } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { MobileDevice, type MobileStart } from '@multivac/contracts';
import type { MobileRepository, Registration, Snapshot } from '../modules/mobile/ports.js';
import { checkSchema } from '../modules/validation.js';
import type { SqliteNotificationChannelRepository } from './sqlite-notification-channel-repository.js';

export const MOBILE_MIGRATION = `
  CREATE TABLE IF NOT EXISTS mobile_auth_epoch (
    instance_id TEXT PRIMARY KEY, token_tag BLOB NOT NULL CHECK(length(token_tag)=32),
    root_tag BLOB NOT NULL CHECK(length(root_tag)=32), generation INTEGER NOT NULL CHECK(generation>=1)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS mobile_device (
    id TEXT PRIMARY KEY, instance_id TEXT NOT NULL REFERENCES mobile_auth_epoch(instance_id),
    origin TEXT NOT NULL, name TEXT NOT NULL, paired_at TEXT NOT NULL, last_connected_at TEXT,
    generation INTEGER NOT NULL, revoked_at TEXT, pair_nonce BLOB NOT NULL CHECK(length(pair_nonce)=32),
    push_revision INTEGER NOT NULL DEFAULT 0 CHECK(push_revision>=0),
    push_state TEXT NOT NULL DEFAULT 'unconfigured' CHECK(push_state IN ('unconfigured','denied','removed','ready'))
  ) STRICT;
  CREATE INDEX IF NOT EXISTS mobile_device_active ON mobile_device(instance_id,revoked_at);
`;

/** 由同一 store 注入通知仓储；跨表操作统一从渠道事务入口进入。 */
export class SqliteMobileRepository implements MobileRepository {
  constructor(private readonly db: DatabaseSync, private readonly channels: SqliteNotificationChannelRepository,
    readonly instanceId: string) {}

  hasEpoch(): boolean {
    return !!this.db.prepare('SELECT 1 FROM mobile_auth_epoch WHERE instance_id=?').get(this.instanceId);
  }

  reconcile(rootTag: Buffer, tokenTag: Buffer | null, now: string) {
    return this.channels.transaction(() => {
      const row = this.db.prepare('SELECT * FROM mobile_auth_epoch WHERE instance_id=?').get(this.instanceId);
      const revoked: string[] = [];
      if (!row) {
        if (!tokenTag) throw new Error('未初始化手机身份。');
        this.db.prepare('INSERT INTO mobile_auth_epoch(instance_id,token_tag,root_tag,generation) VALUES (?,?,?,1)')
          .run(this.instanceId, tokenTag, rootTag);
        return { generation: 1, revoked };
      }
      // 单独验证根，不能把等长损坏误判为用户主动更换了访问 token。
      if (!(row.root_tag instanceof Uint8Array) || !timingSafeEqual(rootTag, row.root_tag) || !(row.token_tag instanceof Uint8Array)) {
        throw new Error('无法核对手机根密钥。');
      }
      let generation = Number(row.generation);
      if (tokenTag && !timingSafeEqual(tokenTag, row.token_tag)) {
        this.db.prepare('UPDATE mobile_auth_epoch SET token_tag=?,generation=generation+1 WHERE instance_id=?')
          .run(tokenTag, this.instanceId);
        generation++;
        for (const { deviceId } of this.devices()) {
          this.revoke(deviceId, now);
          revoked.push(deviceId);
        }
      }
      return { generation, revoked };
    });
  }

  devices(): MobileDevice[] {
    return this.db.prepare(`SELECT id AS deviceId,name,paired_at AS pairedAt,last_connected_at AS lastConnectedAt,
      'fcm:'||id AS channelId FROM mobile_device WHERE instance_id=? AND revoked_at IS NULL ORDER BY paired_at DESC,rowid DESC`)
      .all(this.instanceId).map(row => {
        const device = { ...row };
        if (!checkSchema(MobileDevice, device)) throw new Error('手机设备记录无效。');
        return device;
      });
  }

  known(id: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM mobile_device WHERE instance_id=? AND id=?').get(this.instanceId, id);
  }

  device(id: string) {
    const row = this.db.prepare(`SELECT d.* FROM mobile_device d JOIN mobile_auth_epoch e USING(instance_id)
      WHERE instance_id=? AND id=? AND revoked_at IS NULL AND d.generation=e.generation`).get(this.instanceId, id);
    if (!row) return null;
    const state = row.push_state;
    if (!(row.pair_nonce instanceof Uint8Array) || typeof row.origin !== 'string' ||
      (state !== 'ready' && state !== 'denied' && state !== 'removed' && state !== 'unconfigured')) throw new Error('手机设备记录无效。');
    return { origin: row.origin, pairNonce: Buffer.from(row.pair_nonce).toString('base64url'),
      generation: Number(row.generation), revision: Number(row.push_revision), state } as const;
  }

  pair(start: MobileStart, name: string, generation: number, now: string): void {
    this.channels.transaction(() => {
      this.db.prepare(`INSERT INTO mobile_device(id,instance_id,origin,name,paired_at,generation,pair_nonce) VALUES (?,?,?,?,?,?,?)`)
        .run(start.deviceId, this.instanceId, start.origin, name, now, generation, Buffer.from(start.clientNonce, 'base64url'));
      this.channels.ensureChannel(`fcm:${start.deviceId}`, 'fcm');
    });
  }

  connected(id: string, now: number, issued: boolean): void {
    this.db.prepare(`UPDATE mobile_device SET last_connected_at=? WHERE instance_id=? AND id=? AND revoked_at IS NULL
      AND (? OR last_connected_at IS NULL OR last_connected_at<=?)`)
      .run(new Date(now).toISOString(), this.instanceId, id, Number(issued), new Date(now - 60_000).toISOString());
  }

  private reset(id: string, now: string): void {
    const channel = this.channels.channel(`fcm:${id}`);
    if (!channel) throw new Error('手机通知渠道缺失。');
    this.channels.resetBinding(channel.id, channel.version, now);
  }

  revoke(id: string, now: string): boolean {
    return this.channels.transaction(() => {
      const result = this.db.prepare(`UPDATE mobile_device SET revoked_at=?,push_state='removed'
        WHERE instance_id=? AND id=? AND revoked_at IS NULL`).run(now, this.instanceId, id);
      if (result.changes) this.reset(id, now);
      return !!result.changes || this.known(id);
    });
  }

  expirePush(id: string, snapshot: Snapshot, now: string): void {
    this.channels.transaction(() => {
      const result = this.db.prepare(`UPDATE mobile_device SET push_state='removed'
        WHERE instance_id=? AND id=? AND revoked_at IS NULL AND generation=? AND push_revision=? AND push_state='ready'`)
        .run(this.instanceId, id, snapshot.generation, snapshot.revision);
      if (result.changes) this.reset(id, now);
    });
  }

  commitPush(input: Registration, generation: number, now: string): void {
    this.channels.transaction(() => {
      const previous = this.device(input.deviceId);
      if (!previous || previous.generation !== generation) throw new Error('DEVICE_INVALID');
      if (input.revision <= previous.revision) throw new Error('STALE_PUSH');
      this.db.prepare('UPDATE mobile_device SET push_state=?,push_revision=? WHERE instance_id=? AND id=?')
        .run(input.state, input.revision, this.instanceId, input.deviceId);
      if (previous.state === 'ready' && input.state !== 'ready') this.reset(input.deviceId, now);
    });
  }
}
