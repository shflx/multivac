import { Type } from 'typebox';

const strict = { additionalProperties: false } as const;
export const MobileId = Type.String({ pattern: '^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$' });
// 32 字节编码的末字符只有高四位有效，避免同一证明有多种表示。
export const MobileBytes = Type.String({ pattern: '^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$' });
export const MobileTime = Type.Refine(Type.String({ minLength: 24, maxLength: 24 }), value => {
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString() === value;
});
export const MobileOrigin = Type.Refine(Type.String({ minLength: 8, maxLength: 128 }), value => {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  return value === url.origin && url.protocol === 'http:' && url.port !== '0' &&
    /^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d+\.\d+$/.test(url.hostname);
});
export const MobileInstance = Type.String({ pattern: '^[0-9a-f]{24}$' });
export const MobileRev = Type.Integer({ minimum: 1, maximum: 2147483647 });
const text = (maxLength: number) => Type.Refine(Type.String({ minLength: 1, maxLength }),
  value => !/[\p{Cc}\p{Cs}]/u.test(value));
export const MobileName = Type.Refine(text(64), value => value.trim() === value);
const base = { instanceId: MobileInstance, deviceId: MobileId, origin: MobileOrigin };
export const MobileQrRequest = Type.Object({ origin: MobileOrigin }, strict);
export const MobileEmpty = Type.Object({}, strict);
export const MobileOk = Type.Object({ ok: Type.Literal(true) }, strict);
export const MobileQr = Type.Object({ ...base, protocol: Type.Literal(1), key: MobileBytes, expiresAt: MobileTime }, strict);
export const MobileOp = Type.Enum(['pair', 'session', 'push', 'unpair']);
export const MobileStart = Type.Object({ ...base, protocol: MobileRev, bridge: MobileRev, op: MobileOp, clientNonce: MobileBytes }, strict);
export const MobileChallenge = Type.Object({ serverNonce: MobileBytes, serverProof: MobileBytes }, strict);
const proof = { serverNonce: MobileBytes, clientProof: MobileBytes };
export const MobilePair = Type.Object({ ...proof, name: MobileName }, strict);
export const MobileFinish = Type.Object(proof, strict);
export const MobilePush = Type.Union([
  Type.Object({ ...proof, revision: MobileRev, state: Type.Literal('ready'), token: text(4096) }, strict),
  Type.Object({ ...proof, revision: MobileRev, state: Type.Enum(['denied', 'unconfigured', 'removed']) }, strict),
]);
export const MobileSession = Type.Object({
  expiresAt: MobileTime, serverTime: MobileTime, cookieName: Type.String({ pattern: '^multivac_remote(_[a-f0-9]{24})?$' }),
  webBuild: text(128), pushConfigured: Type.Boolean(),
}, strict);
export const MobileManifest = Type.Refine(Type.Object({
  protocol: MobileRev, minBridge: MobileRev, maxBridge: MobileRev, webBuild: text(128),
}, strict), manifest => manifest.minBridge <= manifest.maxBridge);
export const MobileDevice = Type.Object({
  deviceId: MobileId, name: MobileName, pairedAt: MobileTime, lastConnectedAt: Type.Union([MobileTime, Type.Null()]), channelId: text(128),
}, strict);
export const MobileDevices = Type.Object({ enabled: Type.Boolean(), items: Type.Array(MobileDevice) }, strict);
export const MobileErrorCode = Type.Enum([
  'MOBILE_UNAVAILABLE', 'REMOTE_DISABLED', 'ORIGIN_MISMATCH', 'NOT_FOUND', 'INSTANCE_MISMATCH',
  'PAIR_USED', 'PAIR_EXPIRED', 'DEVICE_INVALID', 'WEB_UNAVAILABLE', 'LOGIN_RATE_LIMITED', 'STALE_PUSH',
  'TOKEN_CONFLICT', 'PUSH_UNAVAILABLE', 'INVALID_REQUEST', 'ACCESS_DENIED', 'METHOD_NOT_ALLOWED',
  'BODY_TOO_LARGE', 'UPDATE_APP', 'UPDATE_SERVER', 'BAD_PROOF', 'CHALLENGE_EXPIRED',
]);
export const MobileFailureBody = Type.Object({ error: Type.Object({ code: MobileErrorCode, message: text(512) }, strict) }, strict);

export type MobileId = Type.Static<typeof MobileId>;
export type MobileBytes = Type.Static<typeof MobileBytes>;
export type MobileTime = Type.Static<typeof MobileTime>;
export type MobileOrigin = Type.Static<typeof MobileOrigin>;
export type MobileInstance = Type.Static<typeof MobileInstance>;
export type MobileRev = Type.Static<typeof MobileRev>;
export type MobileName = Type.Static<typeof MobileName>;
export type MobileQrRequest = Type.Static<typeof MobileQrRequest>;
export type MobileEmpty = Type.Static<typeof MobileEmpty>;
export type MobileOk = Type.Static<typeof MobileOk>;
export type MobileQr = Type.Static<typeof MobileQr>;
export type MobileOp = Type.Static<typeof MobileOp>;
export type MobileStart = Type.Static<typeof MobileStart>;
export type MobileChallenge = Type.Static<typeof MobileChallenge>;
export type MobilePair = Type.Static<typeof MobilePair>;
export type MobileFinish = Type.Static<typeof MobileFinish>;
export type MobilePush = Type.Static<typeof MobilePush>;
export type MobileSession = Type.Static<typeof MobileSession>;
export type MobileManifest = Type.Static<typeof MobileManifest>;
export type MobileDevice = Type.Static<typeof MobileDevice>;
export type MobileDevices = Type.Static<typeof MobileDevices>;
export type MobileErrorCode = Type.Static<typeof MobileErrorCode>;
export type MobileFailureBody = Type.Static<typeof MobileFailureBody>;
