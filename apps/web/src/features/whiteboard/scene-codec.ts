import { WhiteboardElementSchema, WhiteboardSceneSchema, WHITEBOARD_LIMITS, type WhiteboardElement, type WhiteboardScene } from '@multivac/contracts';
import { Check } from 'typebox/value';
import { Type } from 'typebox';
import { newCommandId } from '../../data/command-id.js';

const raw = Type.Object({ type: Type.String(), isDeleted: Type.Optional(Type.Boolean()) });
export function project(elements: readonly unknown[], background: string): WhiteboardScene {
  const output: unknown[] = [];
  for (const input of elements) {
    if (!Check(raw, input)) throw Error('无法识别元素。');
    if (input.isDeleted) continue;
    const branch = WhiteboardElementSchema.anyOf.find(schema => Check(schema.properties.type, input.type));
    if (!branch || ('link' in input && input.link) || ('customData' in input && input.customData)) {
      throw Error('不支持外链、嵌入或扩展元素。');
    }
    output.push(Object.fromEntries(Object.entries(input).filter(([key]) => Object.hasOwn(branch.properties, key))));
  }
  const scene = { format: 1, background, elements: output };
  if (!Check(WhiteboardSceneSchema, scene)) throw Error('白板包含不完整或不支持的元素。');
  if (new Blob([JSON.stringify(scene)]).size > WHITEBOARD_LIMITS.sceneBytes) throw Error('白板超出 8 MiB。');
  return scene;
}

export function remap(elements: WhiteboardElement[], center?: { x: number; y: number }) {
  const copy = structuredClone(elements);
  const ids = new Map(copy.map(e => [e.id, newCommandId()]));
  if (ids.size !== copy.length) throw Error('元素标识重复。');
  const groups = new Map<string, string>();
  const dx = center ? center.x - (Math.min(...copy.map(e => e.x)) + Math.max(...copy.map(e => e.x + e.width))) / 2 : 0;
  const dy = center ? center.y - (Math.min(...copy.map(e => e.y)) + Math.max(...copy.map(e => e.y + e.height))) / 2 : 0;
  const ref = (id: string) => {
    const mapped = ids.get(id);
    if (!mapped) throw Error('元素引用无效。');
    return mapped;
  };
  for (const element of copy) {
    element.x += dx;
    element.y += dy;
    element.id = ref(element.id);
    delete element.index;
    if (element.frameId) element.frameId = ref(element.frameId);
    if (element.type === 'text' && element.containerId) element.containerId = ref(element.containerId);
    for (const item of element.boundElements ?? []) item.id = ref(item.id);
    if ('startBinding' in element && element.startBinding) element.startBinding.elementId = ref(element.startBinding.elementId);
    if ('endBinding' in element && element.endBinding) element.endBinding.elementId = ref(element.endBinding.elementId);
    if (element.groupIds) element.groupIds = element.groupIds.map(id => {
      const mapped = groups.get(id) ?? newCommandId();
      groups.set(id, mapped);
      return mapped;
    });
  }
  return copy;
}

export function select(scene: WhiteboardScene, ids: Set<string>): WhiteboardScene {
  for (const e of scene.elements) if (e.frameId && ids.has(e.frameId)) ids.add(e.id);
  for (const e of scene.elements) if (e.type === 'text' && e.containerId && ids.has(e.containerId)) ids.add(e.id);
  const elements = structuredClone(scene.elements.filter(e => ids.has(e.id)));
  for (const e of elements) {
    if (e.frameId && !ids.has(e.frameId)) e.frameId = null;
    if (e.type === 'text' && e.containerId && !ids.has(e.containerId)) e.containerId = null;
    if (e.boundElements) e.boundElements = e.boundElements.filter(item => ids.has(item.id));
    if ('startBinding' in e && e.startBinding && !ids.has(e.startBinding.elementId)) e.startBinding = null;
    if ('endBinding' in e && e.endBinding && !ids.has(e.endBinding.elementId)) e.endBinding = null;
  }
  return { ...scene, elements };
}
