import {
  WHITEBOARD_LIMITS as limits, WhiteboardSceneSchema, WhiteboardWriteSchema,
  type WhiteboardImageMeta, type WhiteboardPoints, type WhiteboardReceipt,
  type WhiteboardScene, type WhiteboardSnapshot, type WhiteboardWrite,
} from '@multivac/contracts';
import { checkSchema } from '../validation.js';

export interface WhiteboardRepository {
  snapshot(): WhiteboardSnapshot;
  apply(write: WhiteboardWrite, fingerprint: string, now: string): WhiteboardReceipt;
  receipt(id: string): WhiteboardReceipt | undefined;
  points(before: number, limit: number, now: string): WhiteboardPoints;
  putImage(scope: string, meta: WhiteboardImageMeta, data: Buffer, now: string): WhiteboardImageMeta;
  image(id: string): { meta: WhiteboardImageMeta; data: Uint8Array } | undefined;
  prune(now: string, batch: number): boolean;
}

export class WhiteboardError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly currentRevision?: number) {
    super(message);
  }
}

function invalid(): never {
  throw new WhiteboardError(400, 'INVALID_WHITEBOARD', '白板格式或元素引用无效。');
}

function overLimit(): never {
  throw new WhiteboardError(413, 'SCENE_LIMIT', '白板场景超出容量限制。');
}

function checkStructure(value: unknown, depth = 1): void {
  if (!value || typeof value !== 'object') return;
  if (depth > limits.depth) overLimit();
  if (Array.isArray(value)) {
    for (const child of value) checkStructure(child, depth + 1);
    return;
  }
  for (const [key, child] of Object.entries(value)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') invalid();
    if (Array.isArray(child) && key === 'elements' && child.length > limits.elements) overLimit();
    checkStructure(child, depth + 1);
  }
}

export function inspectScene(scene: WhiteboardScene) {
  const json = JSON.stringify(scene);
  const bytes = Buffer.byteLength(json);
  if (bytes > limits.sceneBytes) overLimit();
  const elements = new Map(scene.elements.map(element => [element.id, element]));
  if (elements.size !== scene.elements.length) invalid();
  const images = new Set<string>();
  let frames = 0;
  let points = 0;
  for (const element of scene.elements) {
    if (element.type === 'frame') frames++;
    if (element.frameId && (element.type === 'frame' || elements.get(element.frameId)?.type !== 'frame')) invalid();
    if (element.type === 'image') images.add(element.fileId);
    if ('points' in element) points += element.points.length;
    if (element.type === 'text' && element.containerId) {
      const target = elements.get(element.containerId);
      if (!target || !['rectangle', 'ellipse', 'diamond', 'arrow'].includes(target.type)) invalid();
    }
    if (element.type === 'arrow' || element.type === 'line') {
      for (const binding of [element.startBinding, element.endBinding]) {
        if (!binding) continue;
        const target = elements.get(binding.elementId);
        if (!target || ['line', 'arrow', 'freedraw'].includes(target.type)
          || (target.type === 'text' && target.containerId)) invalid();
      }
    }
    for (const ref of element.boundElements ?? []) {
      const child = elements.get(ref.id);
      if (!child || child.type !== ref.type) invalid();
      if (child.type === 'text' && child.containerId !== element.id) invalid();
      if (child.type === 'arrow' && child.startBinding?.elementId !== element.id && child.endBinding?.elementId !== element.id) invalid();
    }
  }
  if (points > limits.points || images.size > limits.sceneImages) overLimit();
  return { scene, images, frames, json, bytes };
}

export function readScene(value: unknown) {
  checkStructure(value);
  if (!checkSchema(WhiteboardSceneSchema, value)) invalid();
  return inspectScene(value);
}

export function readWrite(value: unknown): WhiteboardWrite {
  checkStructure(value);
  if (!checkSchema(WhiteboardWriteSchema, value)) invalid();
  return value;
}
