import { lstatSync, realpathSync } from 'node:fs';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { AssistantMessageView, SessionFileReference } from '@multivac/contracts';
import { isPathWithin } from '../modules/sessions/working-directory.js';

export interface MessageFileSourceRepository {
  get(sessionId: string, runtimeSessionId: string, entryId: string): SessionFileReference[] | null;
  putIfAbsent(sessionId: string, runtimeSessionId: string, entryId: string, references: SessionFileReference[]): void;
}

/** 仅检查根目录内的真实路径，逐段拒绝符号链接，避免沿链接探测外部目录。 */
function existingPathKind(root: string, filePath: string): 'file' | 'directory' | undefined {
  try {
    const canonicalRoot = realpathSync(root);
    const absolute = resolve(canonicalRoot, filePath);
    if (!isPathWithin(canonicalRoot, absolute)) return;
    let current = canonicalRoot;
    for (const segment of relative(canonicalRoot, absolute).split(sep).filter(Boolean)) {
      current = join(current, segment);
      const stat = lstatSync(current);
      if (stat.isSymbolicLink()) return;
      if (stat.isFile()) return current === absolute ? 'file' : undefined;
      if (!stat.isDirectory()) return;
    }
    return 'directory';
  } catch {
    return;
  }
}

/** 路径识别只记录来源，实际读取仍由会话文件服务校验权限。 */
export function messageFileReferences(text: string, root: string, includeImages = false, onlyExistingFiles = false): SessionFileReference[] {
  if (text.length > 512 * 1024) return [];
  const tree = fromMarkdown(text);
  type Node = (typeof tree)['children'][number] | typeof tree;
  const definitions = new Map<string, string>();
  const collectDefinitions = (node: Node) => {
    if (node.type === 'definition') definitions.set(node.identifier, node.url);
    if ('children' in node) for (const child of node.children) collectDefinitions(child);
  };
  collectDefinitions(tree);
  const references: SessionFileReference[] = [];
  const parse = (href: string, startOffset: number, endOffset: number, image = false): SessionFileReference | undefined => {
    if (href.length > 8192 || references.length >= 20) return;
    try {
      if (href.startsWith('#') || href.startsWith('//')) return;
      let rawPath: string;
      let fragment: string;
      if (/^file:/i.test(href)) {
        const url = new URL(href);
        if (url.protocol !== 'file:' || url.host || url.search) return;
        rawPath = decodeURIComponent(url.pathname); fragment = decodeURIComponent(url.hash.slice(1));
      } else {
        const parts = href.split('#');
        if (!parts[0] || parts[0].includes('?')) return;
        rawPath = decodeURIComponent(parts[0]); fragment = decodeURIComponent(parts.slice(1).join('#'));
      }
      const suffix = /:(\d+)(?:[-–](\d+))?$/u.exec(rawPath);
      if (suffix) rawPath = rawPath.slice(0, suffix.index);
      // 冒号仅可用于行号；拒绝 URL、盘符及不完整的定位。
      if (!rawPath || rawPath.includes(':') || rawPath.includes('\0') || rawPath.includes('\\') || rawPath.split('/').includes('..')) return;
      if (suffix && fragment) return;
      const absolute = isAbsolute(rawPath) ? resolve(rawPath) : resolve(root, rawPath);
      if (!isPathWithin(resolve(root), absolute)) return;
      const path = relative(resolve(root), absolute).split(sep).join('/');
      if (!path || path.length > 4096) return;
      const lines = /^L(\d+)(?:[-–]L?(\d+))?$/u.exec(fragment);
      if (fragment.startsWith('L') && !lines) return;
      const location = suffix ?? lines;
      const line = location ? Number(location[1]) : undefined;
      const endLine = location?.[2] ? Number(location[2]) : undefined;
      if ((line !== undefined && (!Number.isSafeInteger(line) || line < 1 || line > 20000)) || (endLine !== undefined && (!Number.isSafeInteger(endLine) || endLine > 20000 || endLine < line!)) || fragment.length > 500) return;
      const reference: SessionFileReference = { root, path, href, startOffset, endOffset, ...(image ? { kind: 'image' as const } : {}), ...(line ? { line } : {}), ...(endLine ? { endLine } : {}), ...(!lines && fragment ? { section: fragment } : {}) };
      return reference;
    } catch { return; /* 非法 URL 或编码不产生可操作来源。 */ }
  };
  const add = (...args: Parameters<typeof parse>) => {
    const reference = parse(...args);
    if (reference) references.push(reference);
    return reference;
  };
  const newContext = () => ({ paths: new Set<string>(), ambiguousFrom: Infinity });
  const fragments = new Set<number>();
  const visit = (node: Node, context: ReturnType<typeof newContext>, inListItem = false) => {
    // 列表项独立持有上下文；普通段落之间不继承文件。
    if (node.type === 'listItem') { context = newContext(); inListItem = true; }
    else if ((node.type === 'paragraph' || node.type === 'heading') && !inListItem) context = newContext();
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (start === undefined || end === undefined) return;
    if (node.type === 'paragraph' || node.type === 'heading') {
      // 用原文区间跨过 Markdown 硬换行和行内标记；即使后半段不是候选文件，也要阻断后续省略引用。
      // 网址整段跳过；file: 指向本地路径，保留完整 URI 供 parse 解码并判断目录是否存在。
      const lineTail = /(?<![a-z\d+.-])(?!file:)(?:[a-z][a-z\d+.-]*:\/\/|www\.)[^\s<>，。；：、！？（）【】“”‘’]*|(?<![\p{L}\p{N}_@+./-])(file:\/[\p{L}\p{N}_@+.%/-]*|[\p{L}\p{N}_@+./-]+)(:(?:\d+[-–])?)?\\?[ \t]*\r?\n/giu;
      for (const match of text.slice(start, end).matchAll(lineTail)) {
        const path = match[1];
        if (!path) continue;
        const slash = path.lastIndexOf('/');
        // 行号未写完时也可能只有文件名；普通换行则保留已有扩展名的完整路径，隐藏名前导点不算扩展名。
        const hasExtension = path.lastIndexOf('.') > slash + 1;
        const brokenLocation = match[2] !== undefined && (slash >= 0 || hasExtension);
        const brokenName = slash >= 0 && !hasExtension;
        if (!brokenLocation && !brokenName) continue;

        const first = start + match.index!;
        // 无尾斜杠的真实文件或目录优先视作完整路径。
        const reference = onlyExistingFiles && !brokenLocation && !path.endsWith('/')
          ? parse(path, first, first + path.length) : undefined;
        if (reference && existingPathKind(root, reference.path)) continue;
        context.ambiguousFrom = Math.min(context.ambiguousFrom, first);
        fragments.add(first);
        if (brokenLocation) continue;

        // and/or 一类文字足以让省略行号不可信，但不足以否定下一行自带目录的路径。
        const next = first + match[0].length;
        let content = next;
        while (content < end && /[ \t`*_]/u.test(text[content]!)) content++;
        if (text[content] === '/') continue;
        if (onlyExistingFiles) {
          // 根外的命令或路由只阻断省略行号；尾斜杠仍可能是断开的目录前缀。
          if (/^(?:file:|\.{1,2})?\//iu.test(path)) {
            if (!path.endsWith('/') && !reference) continue;
          } else if (existingPathKind(root, path.slice(0, path.indexOf('/'))) !== 'directory') continue;
        } else {
          const explicit = path.endsWith('/') || /^(?:file:|\.)?\//iu.test(path);
          if (!explicit && /^[\p{L}\p{N}_@+.-]+\//u.test(text.slice(content, end))) continue;
        }
        // 下划线既可能是强调标记，也可能属于文件名。
        for (let offset = next; offset <= content; offset++) fragments.add(offset);
      }
    }
    if (node.type === 'link' || node.type === 'linkReference' || (includeImages && (node.type === 'image' || node.type === 'imageReference'))) {
      const href = 'url' in node ? node.url : definitions.get(node.identifier);
      const image = node.type === 'image' || node.type === 'imageReference';
      const reference = href ? add(href, start, end, image) : undefined;
      if (reference && !image) context.paths.add(reference.path);
      else if (href && !image && !/^(?:[a-z][a-z\d+.-]*:\/|mailto:|multivac:|#)/i.test(href)) context.paths.add(href);
      return; // 链接标签与图片替代文字不重复识别。
    }
    if (node.type === 'text' || node.type === 'inlineCode') {
      let valueStart = start;
      if (node.type === 'inlineCode') valueStart += /^`+/u.exec(text.slice(start, end))?.[0].length ?? 0;
      // Markdown 转义和代码空白归一化无法直接映射时保守退化。
      if (text.slice(valueStart, valueStart + node.value.length) !== node.value) return;
      if (node.type === 'inlineCode' && fragments.has(valueStart)) return;
      // 含空格路径优先整体识别；只有脚本或 bin 命令才允许回退到逐词识别，避免误绑同名后缀。
      if (node.type === 'inlineCode' && /^\.?\//u.test(node.value) && node.value.includes(' ')
        && !/ \.?\//u.test(node.value) && /^[\p{L}\p{N}_@+./ -]+(?::\d+(?:[-–]\d+)?)?$/u.test(node.value)) {
        const reference = parse(node.value, valueStart, valueStart + node.value.length);
        const first = node.value.slice(0, node.value.indexOf(' '));
        const command = /^\.?\/(?:usr\/(?:local\/)?)?bin\/[^/]+$/u.test(first)
          || (reference && /\.(?:sh|bash|zsh|py|js|mjs|cjs)$/u.test(first));
        if (!command || (onlyExistingFiles && reference && existingPathKind(root, reference.path) === 'file')) {
          if (reference) references.push(reference);
          context.paths.add(reference?.path ?? node.value);
          return;
        }
      }
      const pattern = /(?:^|(?<=[\s（(\[，。；：、]))((?:[\p{L}\p{N}_@+./-]+\/[\p{L}\p{N}_@+.-]+|[\p{L}\p{N}_@+-][\p{L}\p{N}_@+.-]*\.[\p{L}_][\p{L}\p{N}_+-]*)(?::\d+(?:[-–]\d+)?)?|:\d+(?:[-–]\d+)?)(?=$|[\s）)\]，。；、!?！？,]|[.;](?:\s|$))/gu;
      for (const match of node.value.matchAll(pattern)) {
        const offset = valueStart + match.index!;
        if (fragments.has(offset)) continue;
        const literal = node.type === 'text' ? match[1]!.replace(/\.$/u, '') : match[1]!;
        if (literal.startsWith('www.')) continue;
        if (literal.startsWith(':')) {
          if (offset < context.ambiguousFrom && context.paths.size === 1) {
            add(`${[...context.paths][0]}${literal}`, offset, offset + literal.length);
          }
        } else {
          const reference = add(literal, offset, offset + literal.length);
          if (reference) context.paths.add(reference.path);
          else context.paths.add(literal); // 无效或越界的前置文件不能让后续省略引用沿用更早来源。
        }
      }
      return;
    }
    if ('children' in node) for (const child of node.children) visit(child, context, inListItem);
  };
  visit(tree, newContext());
  return references;
}

function recordKey(sessionId: string, message: AssistantMessageView): string {
  return `${sessionId}\0${message.runtimeSessionId}\0${message.runtimeEntryId}`;
}

export class MessageFileSources {
  // 来源只写入一次、之后不变：记住已有记录的消息，每次采集只处理新增消息，不随历史长度逐条回查。
  private readonly recorded = new Set<string>();
  private readonly onlyExistingFiles: boolean;

  constructor(private readonly repository: MessageFileSourceRepository, options?: { onlyExistingFiles?: boolean }) {
    this.onlyExistingFiles = options?.onlyExistingFiles ?? false;
  }

  seed(sessionId: string, messages: readonly AssistantMessageView[]): void {
    for (const message of messages) {
      const key = recordKey(sessionId, message);
      if (this.recorded.has(key)) continue;
      this.repository.putIfAbsent(sessionId, message.runtimeSessionId, message.runtimeEntryId, []);
      this.recorded.add(key);
    }
  }

  capture(sessionId: string, root: string, messages: readonly AssistantMessageView[]): void {
    for (const message of messages) {
      const key = recordKey(sessionId, message);
      if (this.recorded.has(key)) continue;
      if (this.repository.get(sessionId, message.runtimeSessionId, message.runtimeEntryId) === null) {
        const extracted = message.role === 'assistant' ? messageFileReferences(message.text, root, true, this.onlyExistingFiles) : [];
        const references = this.onlyExistingFiles
          ? extracted.filter(ref => ref.kind === 'image' || existingPathKind(root, ref.path) === 'file')
          : extracted;
        this.repository.putIfAbsent(sessionId, message.runtimeSessionId, message.runtimeEntryId, references);
      }
      this.recorded.add(key);
    }
  }
  project(sessionId: string, message: AssistantMessageView): AssistantMessageView {
    const references = this.repository.get(sessionId, message.runtimeSessionId, message.runtimeEntryId) ?? [];
    return references.length ? { ...message, fileReferences: references } : message;
  }
}
