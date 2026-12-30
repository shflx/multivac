import type { DailySessionLifecycle } from '../../application/daily-session-lifecycle.js';
import type { WorkbenchEventPublisher } from '../../application/workbench-events.js';
import { DailyService } from '../../application/daily-service.js';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { checkSchema as Check } from '../../modules/validation.js';
import { ASSISTANT_DRAFT_MAX_UTF8_BYTES, DailyReferenceIdSchema, DailyCommandSchema, DailyConvertSchema, DailyImageUploadSchema, DailyOpenSessionSchema, DailyPreviewInputSchema, DailyViewSchema, IMAGE_LIMITS, truncateUtf8, WORKSPACE_SESSION_TITLE_MAX_LENGTH } from '@multivac/contracts';
import { DailyError, type DailyRepository } from '../../modules/daily/repository.js';
import type { DailyImageService } from '../../modules/daily/daily-images.js';
import { readJsonBody, RequestBodyTooLargeError } from './json-body.js';

import type { TaskService } from '../../application/task-service.js';
import type { TaskAttachmentService } from '../../application/task-attachment-service.js';
import { ImageError, type ImageService } from '../../application/image-service.js';
import { TaskServiceError } from '../../modules/tasks/task-error.js';
import type { ProjectService } from '../../application/project-service.js';
import { ProjectServiceError } from '../../application/project-service.js';
import type { DailyPreview } from '../../modules/daily/preview.js';
import { WorkspaceSessionServiceError, type WorkspaceSessionService } from '../../application/workspace-session-service.js';
import { deviceScope } from './remote-policy.js';
import { assertDeviceAccess, DeviceBusinessError } from './device-business.js';
import { DailyQuery } from '../../application/daily-query.js';
import type { TerminalService } from '../../application/terminal-service.js';
import type { RemoteAccess } from './remote-access.js';
import { DailyLinkCommandSchema, DailyReadsSchema, DailyUnassignedInputSchema } from '@multivac/contracts';
import { isMobileRequest, terminalSourceDenial } from './terminal-entry.js';
import { terminalUnavailable } from '../../host/pty.js';
import { requestOrigin } from './window-origin.js';

// Base64 编码、每张图的填充，以及 JSON 文本最坏情况下的转义开销。
const previewBodyLimit = Math.ceil(IMAGE_LIMITS.totalBytes / 3) * 4 + 128 * 1024;
const imageUploadLimit = Math.ceil(IMAGE_LIMITS.bytes / 3) * 4 + 64 * 1024;

export function createDailyRequestHandler(
  daily: DailyRepository,
  preview?: DailyPreview,
  tasks?: TaskService,
  sessions?: WorkspaceSessionService,
  dailyImages?: DailyImageService,
  taskAttachments?: TaskAttachmentService,
  sessionImages?: Pick<ImageService, 'upload'>,
  dailySessions?: DailySessionLifecycle,
  projects?: Pick<ProjectService, 'listProjects'>,
  access?: RemoteAccess,
  terminals?: Pick<TerminalService, 'agentActivity'>,
  events?: WorkbenchEventPublisher,
) {
  const service = new DailyService(daily, events, dailySessions);
  return async (request: IncomingMessage, response: ServerResponse): Promise<boolean> => {
    const url = new URL(request.url ?? '/', 'http://localhost');
    const imageMatch = /^\/api\/daily\/images\/([^/]+)$/u.exec(url.pathname);
    if (!imageMatch && !['/api/daily/task-links', '/api/daily', '/api/daily/links', '/api/daily/page', '/api/daily/unassigned', '/api/daily/projects', '/api/daily/reference-candidates', '/api/daily/preview', '/api/daily/convert', '/api/daily/session', '/api/daily/images'].includes(url.pathname)) return false;
    const send = (status: number, data: unknown) => {
      response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      response.end(JSON.stringify(data));
    };
    try {
      const device = deviceScope(request);
      const current = () => assertDeviceAccess(request, url);
      current();
      const restricted = !!device || isMobileRequest(request);
      const desktopOnly = ['/api/daily/links', '/api/daily/page', '/api/daily/unassigned', '/api/daily/reference-candidates', '/api/daily/session'];
      if (restricted && (desktopOnly.includes(url.pathname) || (!device && url.pathname === '/api/daily/convert'))) {
        throw new DailyError('该操作仅限本机桌面。', 403);
      }
      const desktop = !restricted && access && terminalSourceDenial(request, access) === null;
      const terminalDenial = desktop ? terminalUnavailable() : '终端仅限本机桌面。';
      const query = new DailyQuery(daily.work, terminalDenial ? undefined : terminals);
      if (url.pathname === '/api/daily/task-links') {
        const ids = url.searchParams.get('ids')?.split(',');
        if (request.method !== 'GET' || url.searchParams.size !== 1 || !ids || ids.length > 100 ||
          !ids.every(id => Check(DailyReferenceIdSchema, id))) throw new DailyError('请提供 1 至 100 个有效事项标识。');
        send(200, { links: daily.taskLinks({ ids }) });
      } else if (url.pathname === '/api/daily/unassigned') {
        if (request.method !== 'POST') throw new DailyError('不支持的未归入查询。', 405);
        const input = await readJsonBody(request, 2 * 1024 * 1024);
        if (!Check(DailyUnassignedInputSchema, input)) throw new DailyError('未归入查询参数无效。');
        if (!desktop) throw new DailyError('该操作仅限本机桌面。', 403);
        send(200, query.unassigned(input));
      } else if (url.pathname === '/api/daily/links') {
        if (request.method !== 'POST') throw new DailyError('不支持的关联操作。', 405);
        const input = await readJsonBody(request);
        if (!Check(DailyLinkCommandSchema, input)) throw new DailyError('关联参数无效。');
        if (input.ref.type === 'terminal' && (terminalDenial || !terminals)) throw new DailyError(terminalDenial ?? '终端组件不可用。', 403);
        send(200, service.command(input, query));
      } else if (imageMatch) {
        if (request.method !== 'GET') throw new DailyError('不支持的图片操作。', 405);
        if (!dailyImages) throw new DailyError('图片服务不可用。', 503);
        const { image, data } = await dailyImages.read(decodeURIComponent(imageMatch[1]!));
        current();
        response.writeHead(200, {
          'content-type': image.mimeType,
          'content-length': String(data.length),
          'x-content-type-options': 'nosniff',
          'cache-control': device ? 'no-store' : 'private, max-age=31536000, immutable',
        });
        response.end(data);
        return true;
      } else if (url.pathname === '/api/daily/reference-candidates') {
        if (request.method !== 'GET') throw new DailyError('不支持的事项列表操作。', 405);
        const projectId = url.searchParams.get('projectId');
        if (!Check(DailyReferenceIdSchema, projectId)) throw new DailyError('项目参数无效。');
        send(200, { items: daily.referenceCandidates(projectId) });
      } else if (url.pathname === '/api/daily/projects') {
        if (request.method !== 'GET') throw new DailyError('不支持的项目列表操作。', 405);
        // 仅返回日常归属所需的稳定项目 ID 与名称，不暴露目录路径或工作区配置。
        const list = projects?.listProjects().projects.map(({ projectId, name }) => ({ projectId, name })) ?? [];
        send(200, { projects: list });
      } else if (url.pathname === '/api/daily/images') {
        if (request.method !== 'POST') throw new DailyError('不支持的图片操作。', 405);
        if (!dailyImages) throw new DailyError('图片服务不可用。', 503);
        const input = await readJsonBody(request, imageUploadLimit);
        if (!Check(DailyImageUploadSchema, input)) throw new DailyError('图片参数无效或超出大小限制。');
        current();
        const result = await dailyImages.upload(input.name, input.data, current);
        current();
        send(200, result);
      } else if (url.pathname === '/api/daily/session') {
        if (request.method !== 'POST') throw new DailyError('不支持的会话操作。', 405);
        if (!sessions) throw new DailyError('工作会话服务不可用。', 503);
        const input = await readJsonBody(request);
        if (!Check(DailyOpenSessionSchema, input)) throw new DailyError('事项参数无效，请刷新页面后重试。');
        const { item, sessionId } = service.reserveSession(input);
        const title = item.title.slice(0, WORKSPACE_SESSION_TITLE_MAX_LENGTH).replace(/[\uD800-\uDBFF]$/u, '');
        const quote = item.source?.quote;
        const text = quote?.trim() && quote.trim() !== item.title ? `${item.title}\n原话：${quote}` : item.title;
        const draft = truncateUtf8(text, ASSISTANT_DRAFT_MAX_UTF8_BYTES).text;
        const open = async () => {
          const { session, seeded } = await sessions.openWithDraft({ sessionId, title,
            ...(item.projectId ? { workspaceId: item.projectId } : {}),
          }, draft, requestOrigin(request));
          // 只在首次写入草稿时复制图片，用户移除后再次打开不会重新加入。
          const images = [];
          if (seeded && item.images?.length) {
            if (!dailyImages || !sessionImages) throw new DailyError('图片服务不可用。', 503);
            for (const image of item.images) {
              const { data } = await dailyImages.read(image.id);
              images.push({ name: image.name, image: await sessionImages.upload(session.sessionId, data) });
            }
          }
          return { session, images };
        };
        send(200, await (dailySessions ? dailySessions.whileOpening(sessionId, open) : open()));
      } else if (url.pathname === '/api/daily/convert') {
        if (request.method !== 'POST') throw new DailyError('不支持的转换操作。', 405);
        if (!tasks) throw new DailyError('任务服务不可用。', 503);
        const input = await readJsonBody(request);
        if (!Check(DailyConvertSchema, input)) throw new DailyError('请检查事项、任务标题和说明。');
        current();
        if (device && input.kind !== 'convert') throw new DeviceBusinessError(403);
        const receipt = await service.convert(input, tasks, dailyImages, taskAttachments, current);
        current();
        send(200, receipt);
      } else if (url.pathname === '/api/daily/preview') {
        if (request.method !== 'POST') throw new DailyError('不支持的预览操作。', 405);
        if (!preview) throw new DailyError('模型拆分不可用。', 503);
        const input = await readJsonBody(request, previewBodyLimit);
        if (!Check(DailyPreviewInputSchema, input)) throw new DailyError('原文超过 12000 字，或图片参数超出限制。');
        const controller = new AbortController();
        const abort = () => controller.abort();
        response.once('close', abort);
        try {
          current();
          const result = await preview.split(input, controller.signal);
          current();
          send(200, result);
        }
        finally { response.off('close', abort); }
      } else if (request.method === 'GET' || url.pathname === '/api/daily/page') {
        const withReads = url.pathname === '/api/daily/page';
        if (withReads && request.method !== 'POST') throw new DailyError('不支持的列表操作。', 405);
        const reads = withReads ? await readJsonBody(request, 2 * 1024 * 1024) : [];
        if (!Check(DailyReadsSchema, reads)) throw new DailyError('阅读水位无效。');
        const view = url.searchParams.get('view') ?? 'today';
        const offset = Number(url.searchParams.get('offset') ?? 0);
        const limit = Number(url.searchParams.get('limit') ?? 50);
        if (!Check(DailyViewSchema, view) || !Number.isSafeInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > 100) {
          throw new DailyError('列表参数无效。');
        }
        const page = daily.list(view, url.searchParams.get('zone') ?? 'UTC', offset, limit,
          url.searchParams.get('sinceDay') ?? undefined, url.searchParams.get('beforeDay') ?? undefined);
        send(200, restricted ? page : { ...page, ...query.desktop(page.items, reads) });
      } else if (request.method === 'POST') {
        const input = await readJsonBody(request, 2 * 1024 * 1024);
        if (!Check(DailyCommandSchema, input)) throw new DailyError('事项参数无效，请刷新页面后重试。');
        // 门禁未通过时只按事项阶段决定是否确认，不通过错误或查询泄露是否有关联。
        current();
        send(200, service.command(input, desktop ? query : undefined));
      } else throw new DailyError('不支持的事项操作。', 405);
    } catch (error) {
      if (error instanceof DeviceBusinessError) error.send(response);
      else if (error instanceof DailyError) send(error.status, { error: { message: error.message, code: error.code, current: error.current } });
      else if (error instanceof TaskServiceError) send(error.code === 'TASK_CONFLICT' || error.code === 'COMMAND_ID_CONFLICT' ? 409 : 400, { error: { message: error.message } });
      else if (error instanceof WorkspaceSessionServiceError) {
        let status = 503;
        if (error.code === 'NOT_FOUND') status = 404;
        if (error.code === 'COMMAND_STATE_MISMATCH' || error.code === 'SESSION_ID_CONFLICT') status = 409;
        if (error.code === 'INVALID_REQUEST') status = 400;
        send(status, { error: { message: error.message } });
      } else if (error instanceof ImageError) send(error.status, { error: { message: error.message } });
      else if (error instanceof ProjectServiceError) send(400, { error: { message: error.message } });
      else if (error instanceof RequestBodyTooLargeError) send(413, { error: { message: '事项内容过长。' } });
      else if (error instanceof SyntaxError) send(400, { error: { message: '请求格式无效。' } });
      else send(503, { error: { message: '日常服务暂不可用，请重试。' } });
    }
    return true;
  };
}
