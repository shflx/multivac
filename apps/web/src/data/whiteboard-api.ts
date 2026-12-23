import {
  WhiteboardSnapshotSchema, WhiteboardReceiptSchema, WhiteboardPointsSchema, WhiteboardImageMetaSchema,
  type WhiteboardScene, type WhiteboardWrite,
} from '@multivac/contracts';
import { Type } from 'typebox';
import { Check } from 'typebox/value';
import { requestJson, type JsonRequestErrors } from './http.js';

const root = '/api/whiteboard';
const failure = Type.Object({ error: Type.Object({ code: Type.String(), message: Type.String() }) });
export class Rejected extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}
export class Unconfirmed extends Error {
  constructor(readonly status: number) { super('无法核对白板响应。'); }
}
const invalid = (status: number) => new Unconfirmed(status);
const errors: JsonRequestErrors = {
  unreadable: invalid, invalid,
  failed: (body, status) => status < 500 && Check(failure, body)
    ? new Rejected(body.error.code, body.error.message) : invalid(status),
};
const timeout = () => AbortSignal.timeout(30000);
export type Content = { scene: WhiteboardScene; files: Record<string, Blob> };

export async function digest(blob: Blob) {
  const bytes = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
  return Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, '0')).join('');
}

async function image(id: string) {
  const response = await fetch(`${root}/images/${id}`, { signal: timeout() });
  if (response.status === 404) return null;
  if (!response.ok) throw invalid(response.status);
  const blob = await response.blob();
  if (await digest(blob) !== id) throw invalid(response.status);
  return blob;
}

export const points = (before = Number.MAX_SAFE_INTEGER) =>
  requestJson(`${root}/points?before=${before}`, WhiteboardPointsSchema, { signal: timeout() }, errors);

export const whiteboardApi = {
  async read() {
    const { images, ...head } = await requestJson(root, WhiteboardSnapshotSchema, { signal: timeout() }, errors);
    const files: Content['files'] = {};
    for (const { id } of images) {
      const blob = await image(id);
      if (!blob) throw new Error('白板缺少图片，请重试。');
      files[id] = blob;
    }
    return { ...head, files };
  },
  async receipt(id: string) {
    try { return await requestJson(`${root}/commands/${id}`, WhiteboardReceiptSchema, { signal: timeout() }, errors); }
    catch (error) {
      if (error instanceof Rejected && error.code === 'RECEIPT_NOT_FOUND') return null;
      throw error;
    }
  },
  async write(command: WhiteboardWrite, files: Content['files']) {
    for (const [id, blob] of Object.entries(files)) {
      if (await image(id)) continue;
      await requestJson(`${root}/images/${id}`, WhiteboardImageMetaSchema, {
        method: 'PUT', signal: timeout(), body: blob,
        headers: { 'Content-Type': 'application/octet-stream', 'X-Whiteboard-Scope': command.scope },
      }, errors);
    }
    return requestJson(`${root}/commands`, WhiteboardReceiptSchema, {
      method: 'POST', signal: timeout(), body: JSON.stringify(command), headers: { 'Content-Type': 'application/json' },
    }, errors);
  },
};
