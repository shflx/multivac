import { Type, type Static, type TSchema } from 'typebox';

const MiB = 1024 ** 2;
export const WHITEBOARD_LIMITS = {
  sceneBytes: 8 * MiB, commandBytes: 8 * MiB + 16384, elements: 10000, depth: 16, points: 200000,
  imageBytes: 10 * MiB, dimension: 8192, pixels: 16000000,
  sceneImages: 200, sceneImageBytes: 100 * MiB, scenePixels: 64000000,
  libraryImages: 1000, libraryBytes: 512 * MiB, recoveryBytes: 512 * MiB,
  recoveryDays: 30, orphanDays: 7,
} as const;

const strict = { additionalProperties: false } as const;
const nullable = <T extends TSchema>(schema: T) => Type.Union([schema, Type.Null()]);
const choices = <const T extends string[]>(...values: T) => Type.Enum<T>(values);
const count = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const timestamp = Type.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$' });
export const WhiteboardScopeSchema = Type.String({ pattern: '^[a-f0-9]{32}$' });
export const WhiteboardCommandIdSchema = Type.String({ pattern: '^[a-zA-Z0-9._:-]{1,128}$' });
export const WhiteboardPointIdSchema = Type.String({ pattern: '^[a-f0-9]{32}$' });
export const WhiteboardImageIdSchema = Type.String({ pattern: '^[a-f0-9]{64}$' });
const id = Type.String({ minLength: 1, maxLength: 128 });
const color = Type.String({ pattern: '^(transparent|#[0-9a-fA-F]{3,4}|#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?)$' });
const number = Type.Number({ minimum: -Number.MAX_VALUE, maximum: Number.MAX_VALUE });
const size = Type.Number({ minimum: 0, maximum: Number.MAX_VALUE });
const pair = Type.Tuple([number, number]);
const base = {
  id, x: number, y: number, width: size, height: size, angle: number, version: count,
  versionNonce: Type.Optional(Type.Integer()), seed: Type.Optional(Type.Integer()), updated: Type.Optional(count),
  index: Type.Optional(nullable(Type.String({ pattern: '^[A-Za-z][A-Za-z0-9]+$' }))),
  groupIds: Type.Optional(Type.Array(id)), frameId: Type.Optional(nullable(id)), locked: Type.Optional(Type.Boolean()),
  boundElements: Type.Optional(nullable(Type.Array(Type.Object({ id, type: choices('arrow', 'text') }, strict)))),
  strokeColor: Type.Optional(color), backgroundColor: Type.Optional(color),
  fillStyle: Type.Optional(choices('hachure', 'cross-hatch', 'solid', 'zigzag')),
  strokeStyle: Type.Optional(choices('solid', 'dashed', 'dotted')), strokeWidth: Type.Optional(size),
  roughness: Type.Optional(size), opacity: Type.Optional(Type.Number({ minimum: 0, maximum: 100 })),
  roundness: Type.Optional(nullable(Type.Object({ type: Type.Integer({ minimum: 1, maximum: 3 }), value: Type.Optional(size) }, strict))),
};
const binding = Type.Optional(nullable(Type.Object({ elementId: id, focus: number, gap: number, fixedPoint: Type.Optional(pair) }, strict)));
const arrowhead = Type.Optional(nullable(choices('arrow', 'bar', 'dot', 'circle', 'circle_outline', 'triangle', 'triangle_outline',
  'diamond', 'diamond_outline', 'crowfoot_one', 'crowfoot_many', 'crowfoot_one_or_many')));
const linear = {
  ...base, points: Type.Array(pair, { minItems: 2 }), lastCommittedPoint: Type.Optional(nullable(pair)),
  startBinding: binding, endBinding: binding, startArrowhead: arrowhead, endArrowhead: arrowhead,
};
const flip = Type.Union([Type.Literal(1), Type.Literal(-1)]);
export const WhiteboardElementSchema = Type.Union([
  Type.Object({ ...base, type: choices('rectangle', 'diamond', 'ellipse') }, strict),
  Type.Object({ ...base, type: Type.Literal('frame'), name: nullable(Type.String()) }, strict),
  Type.Object({ ...linear, type: Type.Literal('line') }, strict),
  Type.Object({
    ...linear, type: Type.Literal('arrow'), elbowed: Type.Optional(Type.Boolean()),
    fixedSegments: Type.Optional(nullable(Type.Array(Type.Object({ start: pair, end: pair, index: count }, strict)))),
    startIsSpecial: Type.Optional(nullable(Type.Boolean())), endIsSpecial: Type.Optional(nullable(Type.Boolean())),
  }, strict),
  Type.Object({
    ...base, type: Type.Literal('freedraw'), points: Type.Array(pair, { minItems: 1 }), lastCommittedPoint: Type.Optional(nullable(pair)),
    pressures: Type.Array(Type.Number({ minimum: 0, maximum: 1 })), simulatePressure: Type.Boolean(),
  }, strict),
  Type.Object({
    ...base, type: Type.Literal('text'), text: Type.String(), originalText: Type.String(), fontSize: size, fontFamily: count,
    textAlign: choices('left', 'center', 'right'), verticalAlign: choices('top', 'middle', 'bottom'),
    containerId: nullable(id), autoResize: Type.Boolean(), lineHeight: size,
  }, strict),
  Type.Object({
    ...base, type: Type.Literal('image'), fileId: WhiteboardImageIdSchema, scale: Type.Tuple([flip, flip]),
    crop: Type.Optional(nullable(Type.Object({ x: size, y: size, width: size, height: size, naturalWidth: size, naturalHeight: size }, strict))),
  }, strict),
]);
export const WhiteboardSceneSchema = Type.Object({
  format: Type.Literal(1), background: color, elements: Type.Array(WhiteboardElementSchema, { maxItems: WHITEBOARD_LIMITS.elements }),
}, strict);
const dimension = Type.Integer({ minimum: 1, maximum: WHITEBOARD_LIMITS.dimension });
export const WhiteboardImageMetaSchema = Type.Object({
  id: WhiteboardImageIdSchema, mime: choices('image/png', 'image/jpeg', 'image/webp', 'image/gif'),
  bytes: Type.Integer({ minimum: 1, maximum: WHITEBOARD_LIMITS.imageBytes }), width: dimension, height: dimension,
}, strict);
export const WhiteboardSnapshotSchema = Type.Object({
  scope: WhiteboardScopeSchema, revision: count, updatedAt: nullable(timestamp), scene: WhiteboardSceneSchema,
  images: Type.Array(WhiteboardImageMetaSchema, { maxItems: WHITEBOARD_LIMITS.sceneImages }),
}, strict);
export const WhiteboardPointSchema = Type.Object({
  id: WhiteboardPointIdSchema, sourceRevision: count, reason: choices('clear', 'replace', 'restore'),
  createdAt: timestamp, expiresAt: timestamp, frames: count, elements: count, bytes: count,
}, strict);
export const WhiteboardPointsSchema = Type.Object({ items: Type.Array(WhiteboardPointSchema), nextBefore: nullable(count) }, strict);
const command = { scope: WhiteboardScopeSchema, commandId: WhiteboardCommandIdSchema, expectedRevision: count };
export const WhiteboardWriteSchema = Type.Union([
  Type.Object({ ...command, kind: choices('save', 'replace'), scene: WhiteboardSceneSchema }, strict),
  Type.Object({ ...command, kind: Type.Literal('clear') }, strict),
  Type.Object({ ...command, kind: Type.Literal('restore'), pointId: WhiteboardPointIdSchema }, strict),
]);
export const WhiteboardReceiptSchema = Type.Object({
  commandId: WhiteboardCommandIdSchema, revision: count, updatedAt: timestamp, pointId: nullable(WhiteboardPointIdSchema),
}, strict);
export type WhiteboardElement = Static<typeof WhiteboardElementSchema>;
export type WhiteboardScene = Static<typeof WhiteboardSceneSchema>;
export type WhiteboardImageMeta = Static<typeof WhiteboardImageMetaSchema>;
export type WhiteboardSnapshot = Static<typeof WhiteboardSnapshotSchema>;
export type WhiteboardPoint = Static<typeof WhiteboardPointSchema>;
export type WhiteboardPoints = Static<typeof WhiteboardPointsSchema>;
export type WhiteboardWrite = Static<typeof WhiteboardWriteSchema>;
export type WhiteboardReceipt = Static<typeof WhiteboardReceiptSchema>;
