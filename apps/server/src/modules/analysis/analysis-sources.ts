import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import type { WebAccessService } from '../../application/web-access-service.js';
import { pdfResources } from '../reading/pdf-outline.js';
import { AnalysisError, analysisName, type AnalysisStore, type StoredSource } from './analysis-store.js';
import { ANALYSIS_IMAGE_TYPES as images, type AnalysisProjects } from './analysis-projects.js';

export const ANALYSIS_UPLOAD_LIMIT = 20 * 1024 * 1024;
function validateImage(bytes: Buffer, mediaType: string): void {
  const valid = mediaType === 'image/png' ? bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))
    : mediaType === 'image/webp' ? bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP'
      : bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255;
  if (!valid) throw new AnalysisError('图片内容与文件格式不符。');
}

function describePdf(pages: string[]) {
  const emptyPages = pages.flatMap((page, index) => page.trim() ? [] : [index + 1]);
  const description = `${pages.length} 页 · ${emptyPages.length === pages.length ? '没有可提取的文字' : '已提取文字'}`;
  return { pageCount: pages.length, emptyPages, description };
}

async function pdfPages(bytes: Buffer): Promise<string[]> {
  if (!bytes.subarray(0, 1024).includes('%PDF-')) throw new AnalysisError('文件不是有效的 PDF。');
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const loading = getDocument({ data: new Uint8Array(bytes), useSystemFonts: false, disableFontFace: true, useWorkerFetch: false, verbosity: 0, ...pdfResources() });
  try {
    const pdf = await loading.promise;
    if (pdf.numPages > 1000) throw new AnalysisError('PDF 最多 1000 页。', 413);
    const pages: string[] = [];
    let total = 0;
    for (let number = 1; number <= pdf.numPages; number++) {
      const page = await pdf.getPage(number);
      const { items } = await page.getTextContent();
      const text = items.map(item => 'str' in item ? item.str + (item.hasEOL ? '\n' : '') : '').join('');
      total += Buffer.byteLength(text);
      if (total > 8 * 1024 * 1024) throw new AnalysisError('PDF 提取文字超过 8 MiB。', 413);
      pages.push(text);
      page.cleanup();
    }
    return pages;
  } catch (error) {
    if (error instanceof AnalysisError) throw error;
    throw new AnalysisError((error as Error).name === 'PasswordException' ? 'PDF 已加密，请先解密。' : 'PDF 无法读取，请检查文件。');
  } finally { await loading.destroy(); }
}

export class AnalysisSources {
  constructor(private readonly store: AnalysisStore, readonly projects: AnalysisProjects, private readonly web: Pick<WebAccessService, 'fetch'>) {}

  get(bookId: string, sourceId: string): StoredSource {
    const row = this.store.db.prepare('SELECT data FROM source WHERE notebook_id=? AND id=?').get(bookId, sourceId);
    if (!row) throw new AnalysisError('资料不存在。', 404);
    return JSON.parse(String(row.data)) as StoredSource;
  }

  private save(bookId: string, source: StoredSource, bytes?: Buffer) {
    this.store.require(bookId);
    const dir = this.store.files(bookId);
    const path = join(dir, source.id);
    if (bytes) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileSync(path, bytes, { flag: 'wx', mode: 0o600 });
      source.file = source.id;
    }
    try {
      this.store.db.prepare('INSERT INTO source VALUES(?,?,?)').run(source.id, bookId, JSON.stringify(source));
    } catch (error) {
      if (bytes) rmSync(path, { force: true });
      throw error;
    }
    this.store.touch(bookId);
    return this.store.get(bookId);
  }

  async add(bookId: string, input: Record<string, unknown>, signal: AbortSignal) {
    const base = { id: randomUUID(), checked: true, pageCount: 1 };
    if (input.kind === 'paste') {
      if (typeof input.text !== 'string' || !input.text.trim()) throw new AnalysisError('请输入资料正文。');
      return this.save(bookId, { ...base, kind: 'text', name: analysisName(input.name), description: `${input.text.length.toLocaleString('zh-CN')} 字`, pages: [input.text] });
    }
    if (input.kind === 'project') {
      const item = this.projects.listResources(bookId).find(item => item.projectId === input.projectId && item.resourceId === input.resourceId);
      if (!item) throw new AnalysisError('请选择仍可读取的关联项目资料。');
      const source: StoredSource = { ...base, kind: 'project', name: item.name, description: `${item.projectName} · 项目资料`, projectId: item.projectId, resourceId: item.resourceId };
      if (item.mediaType) {
        const bytes = this.projects.readResourceBytes(bookId, item.projectId, item.resourceId);
        source.mediaType = item.mediaType;
        if (item.mediaType === 'application/pdf') {
          const info = describePdf(await pdfPages(bytes));
          Object.assign(source, info, { kind: 'pdf', description: `${source.description} · ${info.description}` });
        } else {
          validateImage(bytes, item.mediaType);
          source.kind = 'image';
        }
      }
      signal.throwIfAborted();
      if (!this.projects.listResources(bookId).some(resource => resource.projectId === item.projectId && resource.resourceId === item.resourceId)) {
        throw new AnalysisError('项目资料已不可用，请重新选择。', 409);
      }
      return this.save(bookId, source);
    }
    if (input.kind === 'web') {
      if (typeof input.url !== 'string') throw new AnalysisError('请输入网页地址。');
      let page: { url: string; title: string; content: string; truncated: boolean };
      try { page = JSON.parse(await this.web.fetch(`analysis:${bookId}`, { url: input.url }, signal)); }
      catch (error) { throw new AnalysisError((error as Error).message); }
      const snapshotAt = new Date().toISOString();
      const domain = new URL(page.url).hostname;
      return this.save(bookId, { ...base, kind: 'web', name: (page.title.trim() || domain).slice(0, 200), url: page.url, snapshotAt,
        description: `${domain} · 快照 ${snapshotAt.slice(0, 10)}${page.truncated ? ' · 已截断' : ''}`, pages: [page.content] });
    }
    if (input.kind !== 'upload') throw new AnalysisError('不支持的资料来源。');
    const name = analysisName(input.name);
    const ext = extname(name).toLowerCase();
    if (!images[ext] && !['.pdf', '.md', '.txt'].includes(ext)) throw new AnalysisError('只支持 PDF、PNG、JPG、WebP、MD 和 TXT。Word 请先导出为 PDF。');
    if (typeof input.data !== 'string') throw new AnalysisError('上传内容无效。');
    const bytes = Buffer.from(input.data, 'base64');
    if (bytes.length > ANALYSIS_UPLOAD_LIMIT) throw new AnalysisError('单个文件不能超过 20 MB。', 413);
    if (!bytes.length || bytes.toString('base64') !== input.data) throw new AnalysisError('上传内容为空或编码无效。');
    if (ext === '.pdf') {
      const pages = await pdfPages(bytes);
      signal.throwIfAborted();
      return this.save(bookId, { ...base, kind: 'pdf', name, mediaType: 'application/pdf', pages, ...describePdf(pages) }, bytes);
    }
    const mediaType = images[ext];
    if (mediaType) {
      validateImage(bytes, mediaType);
      return this.save(bookId, { ...base, kind: 'image', name, mediaType, description: '交给模型识别' }, bytes);
    }
    let text: string;
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
    catch { throw new AnalysisError('文本必须使用 UTF-8 编码。'); }
    return this.save(bookId, { ...base, kind: 'text', name, description: `${text.length.toLocaleString('zh-CN')} 字`, pages: [text] }, bytes);
  }

  update(bookId: string, sourceId: string, input: Record<string, unknown>) {
    const source = this.get(bookId, sourceId);
    if ('name' in input) source.name = analysisName(input.name);
    if ('checked' in input) {
      if (typeof input.checked !== 'boolean') throw new AnalysisError('资料勾选状态无效。');
      source.checked = input.checked;
    }
    this.store.db.prepare('UPDATE source SET data=? WHERE notebook_id=? AND id=?').run(JSON.stringify(source), bookId, sourceId);
    this.store.touch(bookId);
    return this.store.get(bookId);
  }

  remove(bookId: string, sourceId: string) {
    const source = this.get(bookId, sourceId);
    if (source.file) rmSync(join(this.store.files(bookId), source.file), { force: true });
    this.store.db.prepare('DELETE FROM source WHERE notebook_id=? AND id=?').run(bookId, sourceId);
    this.store.touch(bookId);
    return this.store.get(bookId);
  }

  async read(bookId: string, sourceId: string, page: number, requireChecked = false, offset = 0) {
    const source = this.get(bookId, sourceId);
    if (requireChecked && !source.checked) throw new AnalysisError('资料已取消勾选。', 403);
    const live = source.projectId && source.resourceId ? { projectId: source.projectId, resourceId: source.resourceId } : undefined;
    const project = live && source.kind === 'project' ? this.projects.readResource(bookId, live.projectId, live.resourceId) : undefined;
    const pages = live && source.kind === 'pdf' ? await pdfPages(this.binary(bookId, sourceId, requireChecked).bytes) : source.pages;
    const pageCount = pages?.length ?? source.pageCount;
    if (!Number.isSafeInteger(page) || page < 1 || page > pageCount) throw new AnalysisError('资料页码无效。');
    const full = project?.text ?? pages?.[page - 1] ?? '';
    const text = full.slice(offset, offset + 48_000);
    const current = this.get(bookId, sourceId);
    if (requireChecked && !current.checked) throw new AnalysisError('资料已取消勾选。', 403);
    if (live && !this.store.projects(bookId).includes(live.projectId)) throw new AnalysisError('项目已解除关联。', 403);
    return { id: sourceId, name: current.name, kind: source.kind, page, pageCount, offset, text, empty: !full.trim(), truncated: project?.truncated === true || offset + text.length < full.length };
  }

  binary(bookId: string, sourceId: string, requireChecked = false) {
    const source = this.get(bookId, sourceId);
    if (requireChecked && !source.checked) throw new AnalysisError('资料已取消勾选。', 403);
    const { mediaType } = source;
    if (!mediaType) throw new AnalysisError('此资料没有可预览的原件。', 404);
    const bytes = source.projectId && source.resourceId ? this.projects.readResourceBytes(bookId, source.projectId, source.resourceId)
      : source.file ? readFileSync(join(this.store.files(bookId), source.file)) : undefined;
    if (!bytes) throw new AnalysisError('此资料没有可预览的原件。', 404);
    if (source.kind === 'image') validateImage(bytes, mediaType);
    if (source.kind === 'pdf' && !bytes.subarray(0, 1024).includes('%PDF-')) throw new AnalysisError('文件不是有效的 PDF。');
    return { mediaType, bytes };
  }
}
