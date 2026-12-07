import type { IncomingMessage, ServerResponse } from 'node:http';
import { checkSchema as Check } from '../../modules/validation.js';
import { BookUploadSchema, BOOK_SOURCE_LIMIT_BYTES, BOOK_BINARY_LIMIT_BYTES, ImportBookSchema, AnnotationCommandSchema, ReadingScopeCommandSchema, ReadingNotesCommandSchema, CreateReadingDiscussionSchema, CollectReadingCommandSchema, CreateReadingCollectionTargetSchema } from '@multivac/contracts';
import type { ReadingService } from '../../application/reading-service.js';
import { ReadingError } from '../../modules/reading/book-import.js';
import { readingImageType } from '../../modules/reading/epub-content.js';
import { sendPdfFile } from '../../modules/reading/pdf-source.js';
import { pdfResources } from '../../modules/reading/pdf-outline.js';
import { join } from 'node:path';

export function createReadingRequestHandler(service: ReadingService) {
  return async (request: IncomingMessage, response: ServerResponse): Promise<boolean> => {
    const path = new URL(request.url ?? '/', 'http://localhost').pathname;
    if (!path.startsWith('/api/reading/')) return false;
    const send = (status: number, value: unknown) => { response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); response.end(JSON.stringify(value)); };
    try {
      const asset = /^\/api\/reading\/pdf-assets\/(cmaps|standard_fonts|wasm)\/([A-Za-z0-9_-][A-Za-z0-9_.-]*)$/u.exec(path);
      if (asset && (request.method === 'GET' || request.method === 'HEAD')) {
        const resources = pdfResources();
        const root = asset[1] === 'cmaps' ? resources.cMapUrl : asset[1] === 'wasm' ? resources.wasmUrl : resources.standardFontDataUrl;
        await sendPdfFile(request, response, join(root, asset[2]!), 'application/octet-stream'); return true;
      }
      const pdf = /^\/api\/reading\/books\/([^/]+)\/pdf\/(source|pages\/\d+)$/u.exec(path);
      if (pdf && (request.method === 'GET' || request.method === 'HEAD')) {
        const id = decodeURIComponent(pdf[1]!);
        if (pdf[2] === 'source') await sendPdfFile(request, response, service.pdfSource(id));
        else send(200, service.pdfPage(id, Number(pdf[2]!.split('/')[1])));
        return true;
      }
      if (request.method === 'POST' && path === '/api/reading/books/upload') {
        if (!request.headers['content-type']?.startsWith('application/octet-stream')) throw new ReadingError('导入请求必须使用文件流。', 415);
        const input = Object.fromEntries(new URL(request.url!, 'http://localhost').searchParams);
        if (!Check(BookUploadSchema, input)) throw new ReadingError('书籍导入信息无效。');
        const controller = new AbortController();
        const closed = () => { if (!response.writableEnded) controller.abort(); };
        response.once('close', closed);
        const timeout = setTimeout(() => { controller.abort(); request.destroy(); }, 30 * 60 * 1000);
        try { send(200, await service.importStream(input, request, controller.signal)); }
        finally { clearTimeout(timeout); response.off('close', closed); }
        return true;
      }
      const image = /^\/api\/reading\/books\/([^/]+)\/images\/([a-f0-9]{64})$/u.exec(path);
      if (image && request.method === 'GET') {
        const data = await service.image(decodeURIComponent(image[1]!), image[2]!);
        // 路径以内容哈希寻址，同一地址的字节永不改变，可长期缓存；跳页重挂载和重试不再重复下载。
        response.writeHead(200, { 'content-type': readingImageType(data), 'content-length': data.length, 'cache-control': 'private, max-age=31536000, immutable', 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'; sandbox" });
        response.end(data); return true;
      }
      const content = /^\/api\/reading\/books\/([^/]+)\/(index|content)$/u.exec(path);
      if (content && request.method === 'GET') {
        const id = decodeURIComponent(content[1]!);
        send(200, content[2] === 'index' ? await service.prepareIndex(id) : service.window(id, Number(new URL(request.url!, 'http://localhost').searchParams.get('block') ?? '0')));
        return true;
      }
      if (request.method === 'GET' && path === '/api/reading/collection-targets') { send(200, { targets: service.targets() }); return true; }
      if (request.method === 'GET' && path === '/api/reading/collections') { send(200, { items: service.collectionItems(new URL(request.url!, 'http://localhost').searchParams.get('targetId') ?? 'reading-inbox') }); return true; }
      if (request.method === 'POST' && (path === '/api/reading/collections' || path === '/api/reading/collection-targets')) {
        let size = 0; const chunks: Buffer[] = [];
        for await (const chunk of request) { const b = Buffer.from(chunk); size += b.length; if (size > 400000) throw new ReadingError('收集参数超过限制。', 413); chunks.push(b); }
        const input: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (path === '/api/reading/collection-targets') {
          if (!Check(CreateReadingCollectionTargetSchema, input)) throw new ReadingError('接收目标参数无效。');
          send(200, service.createCollectionTarget(input.commandId, input.title));
        } else {
          if (!Check(CollectReadingCommandSchema, input)) throw new ReadingError('收集来源参数无效。');
          send(200, await service.collect(input));
        }
        return true;
      }
      if (request.method === 'GET' && path === '/api/reading/discussions') { send(200, { discussions: service.discussions() }); return true; }
      const discussions = /^\/api\/reading\/books\/([^/]+)\/discussions$/u.exec(path);
      if (discussions && request.method === 'GET') { send(200, { discussions: service.discussions(decodeURIComponent(discussions[1]!)) }); return true; }
      if (discussions && request.method === 'POST') {
        let size = 0; const chunks: Buffer[] = [];
        for await (const chunk of request) { const b = Buffer.from(chunk); size += b.length; if (size > 400000) throw new ReadingError('讨论来源超过限制。', 413); chunks.push(b); }
        const input: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!Check(CreateReadingDiscussionSchema, input)) throw new ReadingError('讨论来源参数无效。');
        send(200, await service.createDiscussion(decodeURIComponent(discussions[1]!), input)); return true;
      }
      const notes = /^\/api\/reading\/books\/([^/]+)\/notes$/u.exec(path);
      if (notes && request.method === 'GET') { send(200, service.notes(decodeURIComponent(notes[1]!))); return true; }
      if (notes && request.method === 'POST') {
        let size = 0; const chunks: Buffer[] = [];
        for await (const chunk of request) { const b = Buffer.from(chunk); size += b.length; if (size > 500000) throw new ReadingError('笔记请求超限。', 413); chunks.push(b); }
        const input: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!Check(ReadingNotesCommandSchema, input)) throw new ReadingError('笔记请求参数无效。');
        const id = decodeURIComponent(notes[1]!); await service.prepareNotes(id, input);
        send(200, service.mutateNotes(id, input)); return true;
      }
      const resource = /^\/api\/reading\/books\/([^/]+)\/(scope|companion)$/u.exec(path);
      if (resource) {
        const id = decodeURIComponent(resource[1]!);
        if (resource[2] === 'companion' && request.method === 'POST') { send(200, service.ensureCompanion(id)); return true; }
        if (resource[2] === 'scope' && request.method === 'GET') { send(200, service.scope(id)); return true; }
        if (resource[2] === 'scope' && request.method === 'POST') {
          let size = 0; const chunks: Buffer[] = [];
          for await (const chunk of request) { const b = Buffer.from(chunk); size += b.length; if (size > 4096) throw new ReadingError('边界参数超限。', 413); chunks.push(b); }
          const input: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (!Check(ReadingScopeCommandSchema, input)) throw new ReadingError('已读边界参数无效。');
          send(200, service.setScope(id, input)); return true;
        }
        throw new ReadingError('不支持的阅读操作。', 405);
      }
      const annotations = /^\/api\/reading\/books\/([^/]+)\/annotations$/u.exec(path);
      if (annotations && request.method === 'GET') { send(200, { records: service.annotations(decodeURIComponent(annotations[1]!)) }); return true; }
      if (annotations && request.method === 'POST') {
        let size = 0; const chunks: Buffer[] = [];
        for await (const chunk of request) { const buffer = Buffer.from(chunk); size += buffer.length; if (size > 400000) throw new ReadingError('标注超过大小限制。', 413); chunks.push(buffer); }
        const input: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!Check(AnnotationCommandSchema, input)) throw new ReadingError('标注参数无效。');
        send(200, service.annotate(decodeURIComponent(annotations[1]!), input)); return true;
      }
      if (request.method === 'GET' && path === '/api/reading/books') send(200, { books: service.list() });
      else if (request.method === 'GET' && /^\/api\/reading\/books\/[^/]+$/u.test(path)) send(200, service.get(decodeURIComponent(path.split('/').at(-1)!)));
      else if (request.method === 'DELETE' && /^\/api\/reading\/books\/[^/]+$/u.test(path)) send(200, service.remove(decodeURIComponent(path.split('/').at(-1)!)));
      else if (request.method === 'POST' && path === '/api/reading/books') {
        if (!request.headers['content-type']?.startsWith('application/json')) throw new ReadingError('导入请求必须使用 JSON。', 415);
        let size = 0; const chunks: Buffer[] = [];
        for await (const chunk of request) {
          const buffer = Buffer.from(chunk); size += buffer.length;
          if (size > Math.max(BOOK_SOURCE_LIMIT_BYTES * 6, Math.ceil(BOOK_BINARY_LIMIT_BYTES / 3) * 4) + 4096) throw new ReadingError('导入请求超过限制。', 413);
          chunks.push(buffer);
        }
        const input: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!Check(ImportBookSchema, input)) throw new ReadingError('导入信息无效。支持 TXT、Markdown、PDF、EPUB。');
        send(200, await service.import(input));
      } else throw new ReadingError('不支持的读书接口。', 405);
    } catch (error) {
      const status = error instanceof ReadingError ? error.status : error instanceof SyntaxError || error instanceof URIError ? 400 : 500;
      send(status, { error: { code: status === 500 ? 'INTERNAL_ERROR' : 'INVALID_REQUEST', message: status === 500 ? '书籍保存或读取失败，请重试。' : (error as Error).message } });
    }
    return true;
  };
}
