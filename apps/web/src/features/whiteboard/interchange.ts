import { restoreElements, exportToBlob, exportToSvg, exportToClipboard, serializeAsJSON } from '@excalidraw/excalidraw';
import type { ExcalidrawElement, FileId } from '@excalidraw/excalidraw/element/types';
import type { BinaryFiles, DataURL, BinaryFileData } from '@excalidraw/excalidraw/types';
import { WHITEBOARD_LIMITS as limits, type WhiteboardScene } from '@multivac/contracts';
import { Type } from 'typebox';
import { Check } from 'typebox/value';
import { digest, type Content } from '../../data/whiteboard-api.js';
import { project, remap, select } from './scene-codec.js';

const portable = Type.Object({ type: Type.Literal('excalidraw'), elements: Type.Array(Type.Unknown(), { maxItems: limits.elements }),
  appState: Type.Optional(Type.Object({ viewBackgroundColor: Type.Optional(Type.String()) })),
  files: Type.Optional(Type.Record(Type.String(), Type.Object({ dataURL: Type.String() }))) });

export function restore(scene: WhiteboardScene) {
  // 契约只保留可持久化字段；品牌类型与编辑器默认值由 restoreElements 补齐。
  const elements = restoreElements(structuredClone(scene.elements) as unknown as ExcalidrawElement[], null);
  if (elements.length !== scene.elements.length) throw Error('编辑器无法完整还原白板。');
  return elements;
}

export function dataURL(blob: Blob) {
  return new Promise<DataURL>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => typeof reader.result === 'string' && reader.result.startsWith('data:image/')
      ? resolve(reader.result as DataURL) : reject(Error('图片格式错误。'));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

export async function binary({ scene, files }: Content) {
  const output: BinaryFiles = {};
  for (const e of scene.elements) {
    if (e.type !== 'image' || output[e.fileId]) continue;
    const blob = files[e.fileId];
    if (!blob) throw Error('白板缺少图片。');
    output[e.fileId] = { id: e.fileId as FileId, dataURL: await dataURL(blob), created: Date.now(), mimeType: blob.type as BinaryFileData['mimeType'] };
  }
  return output;
}

export async function decode(url: string) {
  const match = /^data:(image\/(?:png|jpeg|webp|gif));base64,/.exec(url);
  if (!match || url.length > limits.imageBytes * 1.4) throw Error('仅支持 10 MiB 内的静态位图。');
  const blob = new Blob([Uint8Array.from(atob(url.slice(match[0].length)), ch => ch.charCodeAt(0))], { type: match[1]! });
  if (blob.size > limits.imageBytes) throw Error('图片过大。');
  return { blob, id: await digest(blob) };
}

export async function importFile(file: File): Promise<Content> {
  if (!/\.excalidraw$/i.test(file.name) || file.size > 150 * 1024 ** 2) throw Error('请选择 150 MiB 以内的 .excalidraw 文件。');
  const input: unknown = JSON.parse(await file.text());
  if (!Check(portable, input)) throw Error('不是有效的 Excalidraw 场景。');
  const files: Content['files'] = {};
  let bytes = 0;
  for (const element of input.elements) {
    if (!Check(Type.Object({ type: Type.Literal('image'), fileId: Type.String() }), element)) continue;
    const data = input.files?.[element.fileId];
    if (!data) throw Error('缺少内嵌图片。');
    const { blob, id } = await decode(data.dataURL);
    if (!files[id]) bytes += blob.size;
    files[id] = blob;
    if (bytes > limits.sceneImageBytes || Object.keys(files).length > limits.sceneImages) throw Error('图片总量超限。');
    element.fileId = id;
  }
  const scene = project(input.elements, input.appState?.viewBackgroundColor ?? '#ffffff');
  scene.elements = remap(scene.elements);
  restore(scene);
  return { scene, files };
}

export type Format = 'excalidraw' | 'png' | 'svg' | 'clipboard';
export async function download(content: Content, format: Format, selection?: Set<string>) {
  const scene = selection ? select(content.scene, selection) : content.scene;
  if (selection && !scene.elements.length) throw Error('请先选择要导出的元素。');
  const elements = restore(scene);
  const files = await binary({ scene, files: content.files });
  const appState = { viewBackgroundColor: scene.background, exportBackground: true, exportEmbedScene: false };
  const options = { elements, files, appState, maxWidthOrHeight: 5600 };
  if (format === 'clipboard') return exportToClipboard({ ...options, type: 'png' });
  const blob = format === 'excalidraw' ? new Blob([serializeAsJSON(elements, appState, files, 'local')], { type: 'application/json' })
    : format === 'svg' ? new Blob([(await exportToSvg(options)).outerHTML], { type: 'image/svg+xml' })
      : await exportToBlob(options);
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `白板.${format}`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}
