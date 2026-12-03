import { closeSync, constants, fstatSync, openSync, opendirSync, readSync, realpathSync } from 'node:fs';
import { extname, isAbsolute, resolve } from 'node:path';
import type { AnalysisProject } from '@multivac/contracts';
import { GitReadService, workingGitBoundary, type GitReadInput } from '../../application/git-read-service.js';
import type { ControlledGitChannel } from '../../application/controlled-git-channel.js';
import type { ProjectService } from '../../application/project-service.js';
import type { ProjectResourceService } from '../../application/project-resource-service.js';
import { isPathWithin } from '../sessions/working-directory.js';
import { runInTransaction } from '../../storage/sqlite-transaction.js';
import { AnalysisError, type AnalysisStore } from './analysis-store.js';

export const ANALYSIS_IMAGE_TYPES: Readonly<Record<string, string>> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' };

export class AnalysisProjects {
  // 同目录并发只读 read_git 排队执行，避免触发底层通道互斥报错导致模型多轮重试。
  private readonly gitQueues = new Map<string, Promise<void>>();

  constructor(
    private readonly store: AnalysisStore,
    private readonly projects: Pick<ProjectService, 'listProjects' | 'getProject'>,
    private readonly resources: Pick<ProjectResourceService, 'list' | 'read' | 'readBytes'>,
    private readonly channel: ControlledGitChannel,
    private readonly protectedPaths: readonly string[],
  ) {}

  list(): AnalysisProject[] {
    return this.projects.listProjects().projects.map(project => ({
      id: project.projectId, name: project.name, directories: project.directories.map(item => item.path),
      resourceCount: this.resources.list(project.projectId).resources.length,
    }));
  }

  link(bookId: string, ids: unknown) {
    this.store.require(bookId);
    const available = new Set(this.projects.listProjects().projects.map(project => project.projectId));
    if (!Array.isArray(ids) || ids.length > 100 || new Set(ids).size !== ids.length || ids.some(id => typeof id !== 'string' || !available.has(id))) {
      throw new AnalysisError('请选择当前存在的项目，每个项目仅选择一次。');
    }
    runInTransaction(this.store.db, () => {
      this.store.db.prepare('DELETE FROM project_link WHERE notebook_id=?').run(bookId);
      const insert = this.store.db.prepare('INSERT INTO project_link VALUES(?,?,?)');
      ids.forEach((id, index) => insert.run(bookId, id, index));
      this.store.touch(bookId);
    });
    return this.store.get(bookId);
  }

  private linked(bookId: string, projectId: string) {
    if (!this.store.projects(bookId).includes(projectId)) throw new AnalysisError('项目未关联到此分析本。', 403);
    return this.projects.getProject(projectId);
  }

  private denied(path: string): boolean {
    return this.protectedPaths.some(root => {
      if (isPathWithin(resolve(root), path)) return true;
      try { return isPathWithin(realpathSync(root), path); } catch { return false; }
    });
  }

  private roots(bookId: string, projectId: string) {
    return this.linked(bookId, projectId).directories.flatMap(directory => {
      try {
        const root = realpathSync(directory.path);
        // 分析助手不将符号链接挂载点作为文件访问入口。
        return root === directory.path && !this.denied(root) ? [root] : [];
      } catch { return []; }
    });
  }

  private checkedPath(bookId: string, projectId: string, root: string, path: string) {
    if (!this.roots(bookId, projectId).includes(root)) throw new AnalysisError('所选目录未挂载或不可用。', 403);
    if (path.length > 4096 || isAbsolute(path) || /[\\\0]/u.test(path) || path.split('/').some(part => ['.', '..', '.git'].includes(part))) {
      throw new AnalysisError('路径必须是项目目录内的安全相对路径。');
    }
    const target = resolve(root, path);
    let actual: string;
    try { actual = realpathSync(target); } catch { throw new AnalysisError('文件或目录不存在。', 404); }
    if (actual !== target || !isPathWithin(root, actual) || this.denied(actual)) throw new AnalysisError('路径超出允许范围或经过符号链接。', 403);
    return actual;
  }

  readFile(bookId: string, projectId: string, root: string, path: string, offset: number, limit: number) {
    const target = this.checkedPath(bookId, projectId, root, path);
    const file = openSync(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const max = 768 * 1024;
      const stat = fstatSync(file);
      if (!stat.isFile() || stat.size > max) throw new AnalysisError('只支持 768 KiB 以内的 UTF-8 常规文件。');
      const bytes = Buffer.alloc(stat.size);
      const length = readSync(file, bytes, 0, bytes.length, 0);
      const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length));
      if (text.includes('\0')) throw new AnalysisError('该文件不是 UTF-8 文本。');
      const lines = text.split('\n');
      const content = lines.slice(offset, offset + limit).join('\n');
      if (content.length > 48_000) throw new AnalysisError('片段过长，请缩小读取范围。');
      return { path, startLine: offset + 1, totalLines: lines.length, content, version: '工作树内容。使用 read_git 的 file 操作取得可引用的提交版本。' };
    } finally { closeSync(file); }
  }

  browse(bookId: string, projectId: string, root: string, path: string, query?: string) {
    const needle = query?.trim().toLowerCase();
    const pending = [path];
    const entries: { path: string; kind: 'file' | 'directory' }[] = [];
    let scanned = 0;
    while (pending.length && entries.length < 150 && scanned < 8000) {
      const relative = pending.shift()!;
      const target = this.checkedPath(bookId, projectId, root, relative);
      const directory = opendirSync(target);
      try {
        while (entries.length < 150 && scanned < 8000) {
          const entry = directory.readSync();
          if (!entry) break;
          scanned++;
          if (entry.name === '.git' || (!entry.isDirectory() && !entry.isFile())) continue;
          const child = relative ? `${relative}/${entry.name}` : entry.name;
          if (this.denied(resolve(target, entry.name))) continue;
          if (!needle || (entry.isFile() && entry.name.toLowerCase().includes(needle))) entries.push({ path: child, kind: entry.isFile() ? 'file' : 'directory' });
          if (needle && entry.isDirectory() && !['node_modules', '.worktrees'].includes(entry.name)) pending.push(child);
        }
      } finally { directory.closeSync(); }
    }
    return { entries, limited: pending.length > 0 || entries.length === 150 || scanned === 8000 };
  }

  private async enqueueGit<T>(key: string, signal: AbortSignal, run: () => Promise<T>): Promise<T> {
    signal.throwIfAborted();
    const previous = this.gitQueues.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>(resolve => { release = resolve; });
    const tail = previous.then(() => current);
    this.gitQueues.set(key, tail);
    try {
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => reject(signal.reason ?? new DOMException('已取消。', 'AbortError'));
        if (signal.aborted) { onAbort(); return; }
        signal.addEventListener('abort', onAbort, { once: true });
        previous.then(() => { signal.removeEventListener('abort', onAbort); resolve(); }, () => { signal.removeEventListener('abort', onAbort); resolve(); });
      });
      signal.throwIfAborted();
      return await run();
    } finally {
      release();
      if (this.gitQueues.get(key) === tail) this.gitQueues.delete(key);
    }
  }

  git(bookId: string, projectId: string, root: string, input: GitReadInput, signal: AbortSignal) {
    const service = new GitReadService({
      channel: this.channel, lease: () => 1024 * 1024,
      boundary: async () => {
        const target = this.checkedPath(bookId, projectId, root, '');
        const boundary = await workingGitBoundary(target, this.protectedPaths, path => this.roots(bookId, projectId).some(dir => isPathWithin(dir, path)));
        const roots = this.roots(bookId, projectId);
        if (!roots.includes(boundary.directory) || ![boundary.gitDirectory, boundary.commonDirectory].every(path => roots.some(dir => isPathWithin(dir, path)))) {
          throw new AnalysisError('Git 元数据超出项目当前挂载范围。', 403);
        }
        return { ...boundary, identity: `${bookId}:${projectId}:${root}` };
      },
    });
    return this.enqueueGit(root, signal, () => service.read(bookId, input, signal));
  }

  listResources(bookId: string) {
    const available = new Set(this.projects.listProjects().projects.map(project => project.projectId));
    return this.store.projects(bookId).filter(id => available.has(id)).flatMap(projectId => {
      const project = this.linked(bookId, projectId);
      return this.resources.list(projectId).resources.flatMap(item => {
        if (item.file.status !== 'available') return [];
        const ext = extname(item.fileName).toLowerCase();
        const mediaType = item.text ? undefined : ext === '.pdf' ? 'application/pdf' : ANALYSIS_IMAGE_TYPES[ext];
        if (!item.text && !mediaType) return [];
        return [{ projectId, projectName: project.name, resourceId: item.resourceId, name: item.title ?? item.fileName, mediaType }];
      });
    });
  }

  private resource(bookId: string, projectId: string, resourceId: string) {
    this.linked(bookId, projectId);
    const item = this.resources.list(projectId).resources.find(resource => resource.resourceId === resourceId);
    if (!item) throw new AnalysisError('项目资料不存在。', 404);
    if (item.source === 'directory') {
      const roots = this.roots(bookId, projectId);
      const root = roots.find(dir => isPathWithin(dir, item.path));
      if (!root) throw new AnalysisError('资料文件所在目录已卸载。', 403);
      this.checkedPath(bookId, projectId, root, item.path.slice(root.length + 1));
    }
    return item;
  }

  readResource(bookId: string, projectId: string, resourceId: string) {
    const item = this.resource(bookId, projectId, resourceId);
    const { text, truncated } = this.resources.read(projectId, resourceId);
    return { name: item.title ?? item.fileName, text, truncated };
  }

  readResourceBytes(bookId: string, projectId: string, resourceId: string) {
    this.resource(bookId, projectId, resourceId);
    return this.resources.readBytes(projectId, resourceId);
  }
}
