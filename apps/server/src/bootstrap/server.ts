import { hostCapabilities } from './host-capabilities.js';
import { createWhiteboardRequestHandler } from '../adapters/http/whiteboard-routes.js';
import type { WhiteboardService } from '../application/whiteboard-service.js';
import { createDailyRequestHandler } from '../adapters/http/daily-routes.js';
import type { DailyPreview } from '../modules/daily/preview.js';
import type { DailyRepository } from '../modules/daily/repository.js';
import type { DailySessionLifecycle } from '../application/daily-session-lifecycle.js';
import type { DailyImageService } from '../modules/daily/daily-images.js';
import { createSubagentRequestHandler } from '../adapters/http/subagent-routes.js';
import type { SubagentQueries } from '../application/subagent-queries.js';
import { createTaskAttachmentHandler } from '../adapters/http/task-attachment-routes.js';
import type { TaskAttachmentService } from '../application/task-attachment-service.js';
import { createScheduleRequestHandler } from '../adapters/http/schedule-routes.js';
import type { ScheduleService } from '../application/schedule-service.js';
import { createNoteVaultRequestHandler } from '../adapters/http/note-vault-routes.js';
import { createNoteEncryptionRequestHandler } from '../adapters/http/note-encryption-routes.js';
import { notesFailure } from '../adapters/http/notes-routes.js';
import type { NoteEncryption } from '../modules/notes/encryption.js';
import type { NoteHttpAccess } from '../adapters/http/note-access.js';
import { createNoteSecurityRequestHandler } from '../adapters/http/note-security-routes.js';
import type { NoteSecurityService } from '../application/note-security-service.js';
import { createTerminalRoutes, attachTerminalWebSockets } from '../adapters/http/terminal-routes.js';
import type { TerminalService } from '../application/terminal-service.js';
import type { SessionContextManagementService } from '../application/session-context-management-service.js';
import { createSpeechSettingsRequestHandler } from '../adapters/http/speech-settings-routes.js';
import type { SpeechSettingsService } from '../application/speech-settings-service.js';
import { createSpeechRequestHandler } from '../adapters/http/speech-routes.js';
import type { TranscriptionService } from '../modules/speech/transcription-service.js';
import { createWebSettingsRequestHandler } from '../adapters/http/web-settings-routes.js';
import { createNotificationChannelRequestHandler } from '../adapters/http/notification-channel-routes.js';
import type { NotificationChannelManagementService } from '../application/notification-channel-management-service.js';
import type { WebSettingsService } from '../application/web-settings-service.js';
import { createNoteSuggestionsRequestHandler } from '../adapters/http/note-suggestions-routes.js';
import type { NoteSuggestionsService } from '../application/note-suggestions-service.js';
import { createNoteAssistantRequestHandler } from '../adapters/http/note-assistant-routes.js';
import type { NoteAssistantService } from '../application/note-assistant-service.js';
import { createNotesRequestHandler } from '../adapters/http/notes-routes.js';
import type { NotesService } from '../application/notes-service.js';
import type { FocusCycleService } from '../application/focus-cycle-service.js';
import { createFocusCycleHandler } from '../adapters/http/focus-cycle-routes.js';
import type { InboxService } from '../application/inbox-service.js';
import type { UsageStatisticsService } from '../application/usage-statistics-service.js';
import { createUsageRequestHandler } from '../adapters/http/usage-routes.js';
import { createInboxHandler } from '../adapters/http/inbox-routes.js';
import type { ManagedProcessService } from '../application/managed-process-service.js';
import { createProcessRequestHandler } from '../adapters/http/process-routes.js';
import type { RunsService } from '../application/runs-service.js';
import { createSkillRequestHandler } from '../adapters/http/skill-routes.js';
import type { SkillService } from '../application/skill-service.js';
import type { McpManagementService } from '../application/mcp-management-service.js';
import { createMcpRequestHandler } from '../adapters/http/mcp-routes.js';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { WINDOW_ID_HEADER } from '@multivac/contracts';
import { DevicePushCommandSchema } from '@multivac/contracts';
import { checkSchema } from '../modules/validation.js';
import { readJsonBody } from '../adapters/http/json-body.js';
import type { MobileAccessService } from '../application/mobile-access-service.js';
import { createMobileRequestHandler } from '../adapters/http/mobile-routes.js';
import { RemoteAccess, accessError } from '../adapters/http/remote-access.js';
import { LocalEntryPolicy } from '../adapters/http/local-entry-policy.js';
import { guardTerminalHttp, isTerminalPath } from '../adapters/http/terminal-entry.js';
import { deviceRouteStatus, markRemoteRequest, type DeviceScope } from '../adapters/http/remote-policy.js';
import type { DeviceSessionPolicy } from '../adapters/http/device-session-policy.js';
import { createWebAssetsHandler, isDiagramScript } from '../adapters/http/web-assets.js';
import type { AssistantSessionService } from '../application/assistant-session-service.js';
import { createAssistantRequestHandler, type AssistantRoutesOptions } from '../adapters/http/assistant-routes.js';
import type { AssistantTurnCommandService } from '../application/assistant-turn-command-service.js';
import type { AssistantEventStream } from '../application/assistant-event-stream.js';
import type { AssistantEventRepository } from '../modules/sessions/assistant-turn.js';
import type { ModelSettingsService } from '../application/model-settings-service.js';
import { createModelSettingsRequestHandler } from '../adapters/http/model-settings-routes.js';
import type { ModelAccessService } from '../application/model-access-service.js';
import { createModelAccessRequestHandler } from '../adapters/http/model-access-routes.js';
import type { SessionModelSelectionService } from '../application/session-model-selection-service.js';
import type { WorkspaceSessionService } from '../application/workspace-session-service.js';
import type { ProjectService } from '../application/project-service.js';
import { createWorkspaceSessionRequestHandler } from '../adapters/http/workspace-session-routes.js';
import {
  createPreferencesRequestHandler,
  type PreferencesRoutesOptions,
} from '../adapters/http/preferences-routes.js';
import {
  createToolAuthorizationRequestHandler,
  type ToolAuthorizationRoutesOptions,
} from '../adapters/http/tool-authorization-routes.js';
import type { WorkbenchEvents } from '../application/workbench-events.js';
import type { ProposalService } from '../application/proposals/proposal-service.js';
import { createProposalRequestHandler } from '../adapters/http/proposal-routes.js';
import { createEventStreamRequestHandler } from '../adapters/http/event-stream-routes.js';
import type { HttpServerTestControls } from '../adapters/http/fake-assistant-test-routes.js';
import type { SessionGit } from '@multivac/contracts';
import { createSessionGitRequestHandler } from '../adapters/http/session-git-routes.js';
import type { SessionFilesService } from '../application/session-files-service.js';
import { createSessionFilesRequestHandler } from '../adapters/http/session-files-routes.js';
import type { ProjectResourceService } from '../application/project-resource-service.js';
import { createProjectResourceRequestHandler } from '../adapters/http/project-resource-routes.js';
import type { TaskService } from '../application/task-service.js';
import type { TaskExecutionService } from '../application/task-execution-service.js';
import type { HumanRequestService } from '../application/human-request-service.js';
import { createHumanRequestHandler } from '../adapters/http/human-request-routes.js';
import type { ArtifactService } from '../application/artifact-service.js';
import { createArtifactHandler } from '../adapters/http/artifact-routes.js';
import { createTaskRequestHandler } from '../adapters/http/task-routes.js';
import { createAgentRequestHandler } from '../adapters/http/agent-routes.js';
import type { AgentService } from '../application/agent-service.js';
import { createReadingRequestHandler } from '../adapters/http/reading-routes.js';
import type { ReadingService } from '../application/reading-service.js';
import type { NoteImagesService } from '../application/note-images-service.js';
import { createNoteImagesRequestHandler } from '../adapters/http/note-images-routes.js';
import { createImageRequestHandler } from '../adapters/http/image-routes.js';
import type { ImageService } from '../application/image-service.js';
import type { ReadResponseCache } from '../adapters/http/read-response-cache.js';

const LOCAL_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '[::1]']);
const LOCAL_HOST_FAST = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::[0-9]{1,5})?$/i;

function hostAllowed(host: string | undefined): boolean {
  if (!host) return false;
  if (LOCAL_HOST_FAST.test(host)) {
    const colon = host.startsWith('[') ? host.indexOf(']:') + 1 : host.indexOf(':');
    if (colon <= 0) return true;
    const port = Number(host.slice(colon + 1));
    return port >= 0 && port <= 65535;
  }
  try {
    return LOCAL_HOSTNAMES.has(new URL(`http://${host}`).hostname);
  } catch {
    return false;
  }
}

/** 常规相对路径直接截取 pathname，仅在含特殊字符/点段/非斜杠开头时回退到 URL 规范化。 */
function parseRequestPathname(rawUrl: string | undefined): string | null {
  if (!rawUrl || rawUrl === '/') return '/';
  if (rawUrl.charCodeAt(0) === 47 && rawUrl.charCodeAt(1) !== 47) {
    const end = rawUrl.indexOf('?');
    const path = end === -1 ? rawUrl : rawUrl.slice(0, end);
    if (!path.includes('\\') && !path.includes('#') && !path.includes('/.') && !path.includes('//')) {
      return path;
    }
  }
  try {
    return new URL(rawUrl, 'http://localhost').pathname;
  } catch {
    return null;
  }
}

/** 提取 `/api/<segment>` 的第一段作为 O(1) 路由分发键。 */
function apiFirstSegment(path: string): string | null {
  if (!path.startsWith('/api/')) return null;
  const nextSlash = path.indexOf('/', 5);
  return nextSlash === -1 ? path.slice(5) : path.slice(5, nextSlash);
}

const fallbackLocalPolicy = new LocalEntryPolicy();

function reject(response: ServerResponse, code: 'HOST_NOT_ALLOWED' | 'ORIGIN_NOT_ALLOWED'): void {
  response.writeHead(403, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  response.end(JSON.stringify({
    error: {
      code,
      message: code === 'HOST_NOT_ALLOWED' ? 'Host 不在本地服务允许范围内。' : 'Origin 不在本地服务允许范围内。',
    },
  }));
}

export interface MultivacHttpServerOptions {
  subagentQueries?: SubagentQueries;
  terminals?: TerminalService;
  speech?: TranscriptionService;
  speechSettings?: SpeechSettingsService;
  webSettings?: WebSettingsService;
  schedules?: ScheduleService;
  notificationChannels?: NotificationChannelManagementService;
  remoteAccess?: RemoteAccess;
  deviceSessions?: DeviceSessionPolicy;
  isRunMessageImage?: Parameters<typeof createImageRequestHandler>[1];
  mobileAccess?: MobileAccessService;
  webRoot?: string;
  skills?: SkillService;
  mcpManagement?: McpManagementService;
  mcpResources?: import('../application/mcp-resource-service.js').McpResourceService;
  reading?: ReadingService;
  usage?: UsageStatisticsService;
  noteSecurity?: NoteSecurityService;
  noteEncryption?: NoteEncryption;
  noteAccess?: NoteHttpAccess;
  daily?: DailyRepository;
  dailySessions?: DailySessionLifecycle;
  dailyImages?: DailyImageService;
  dailyPreview?: DailyPreview;
  whiteboard?: WhiteboardService;
  notes?: NotesService;
  analysis?: (request: IncomingMessage, response: ServerResponse) => Promise<boolean>;
  noteAssistant?: NoteAssistantService;
  noteSuggestions?: NoteSuggestionsService;
  images?: ImageService;
  noteImages?: NoteImagesService;
  managedProcesses?: ManagedProcessService;
  stopSessionProcesses?: (sessionId: string, commandId: string) => Promise<void>;
  runs?: RunsService;
  tasks?: TaskService;
  taskAttachments?: TaskAttachmentService;
  /** 智能体（命名执行配置）；未提供时不开放智能体接口。 */
  agents?: AgentService;
  taskExecution?: TaskExecutionService;
  humanRequests?: HumanRequestService;
  focusCycle?: FocusCycleService;
  inbox?: InboxService;
  artifacts?: ArtifactService;
  service: AssistantSessionService;
  commandService: AssistantTurnCommandService;
  eventRepository: AssistantEventRepository;
  eventStream: AssistantEventStream;
  pageStateBodyLimitBytes?: number;
  turnBodyLimitBytes?: number;
  /** 全局事件流的心跳间隔（毫秒），缺省 15 秒。 */
  heartbeatMs?: number | undefined;
  /** 全局事件流的积压上限；缺省见 `GLOBAL_EVENT_STREAM_MAX_QUEUED_*`。 */
  maxQueuedEvents?: number | undefined;
  maxQueuedBytes?: number | undefined;
  modelSettingsService?: ModelSettingsService;
  modelAccessService?: ModelAccessService;
  selectionService?: SessionModelSelectionService;
  contextService?: SessionContextManagementService | undefined;
  coordinatorProject?: AssistantRoutesOptions['coordinatorProject'];
  /** 工作区与项目接口；两者同时提供时开放。 */
  workspaceSessionService?: WorkspaceSessionService;
  sessionGit?: SessionGit;
  sessionFiles?: SessionFilesService;
  /** 项目资料；未提供时不开放资料接口。 */
  projectResources?: ProjectResourceService;
  projectService?: ProjectService;
  projectLifecycle?: import('../application/project-lifecycle.js').ProjectLifecycle;
  archivedSession?: AssistantRoutesOptions['archivedSession'];
  /** 授权请求的查询与决定；未提供时不开放授权接口。 */
  toolAuthorization?: ToolAuthorizationRoutesOptions;
  /** 全局 Multivac 对话内的提议（确认卡）的查询与决定；未提供时不开放提议接口。 */
  proposals?: ProposalService;
  /** 偏好与临时目录占用；未提供时不开放偏好接口。 */
  preferences?: PreferencesRoutesOptions;
  /** 按会话 id 取得会话服务；缺省只开放全局协调会话。 */
  resolveSession?: AssistantRoutesOptions['resolveSession'];
  /** 工作台变更事件；提供时全局事件流（`/api/events`）同时推送变更，并以窗口 id 登记连接。 */
  workbenchEvents?: WorkbenchEvents;
  /** 写版本化的只读 GET 响应缓存；提供时对白名单纯 SQLite 接口生效。 */
  readCache?: ReadResponseCache;
  testRequestHandler?: (
    request: IncomingMessage,
    response: ServerResponse,
    controls: HttpServerTestControls,
  ) => Promise<boolean>;
}

/** 原生 HTTP factory 保持依赖可注入，测试不会触碰真实 Pi 或用户数据。 */
export function createMultivacHttpServer(options: MultivacHttpServerOptions): Server {
  const terminalRoutes = options.terminals ? createTerminalRoutes(options.terminals) : undefined;
  const speechSettingsRoutes = options.speechSettings ? createSpeechSettingsRequestHandler(options.speechSettings) : undefined;
  const speechRoutes = options.speech ? createSpeechRequestHandler(options.speech) : undefined;
  const webSettingsRoutes = options.webSettings ? createWebSettingsRequestHandler(options.webSettings) : undefined;
  const scheduleRoutes = options.schedules ? createScheduleRequestHandler(options.schedules) : undefined;
  const notificationRoutes = options.notificationChannels ? createNotificationChannelRequestHandler(options.notificationChannels) : undefined;
  const terminalAccess = options.remoteAccess ?? new RemoteAccess({ enabled: false, token: '', origin: '', host: '127.0.0.1' });
  const dailyRoutes = options.daily ? createDailyRequestHandler(options.daily, options.dailyPreview, options.tasks, options.workspaceSessionService, options.dailyImages, options.taskAttachments, options.images, options.dailySessions, options.projectService, terminalAccess, options.terminals, options.workbenchEvents) : undefined;
  const noteSuggestionRoutes = options.noteSuggestions ? createNoteSuggestionsRequestHandler(options.noteSuggestions) : undefined;
  const noteAssistantRoutes = options.noteAssistant ? createNoteAssistantRequestHandler(options.noteAssistant) : undefined;
  const noteImageRoutes = options.noteImages ? createNoteImagesRequestHandler(options.noteImages) : undefined;
  const noteEncryptionRoutes = options.noteEncryption ? createNoteEncryptionRequestHandler(options.noteEncryption) : undefined;
  const noteVaultRoutes = options.noteSecurity ? createNoteVaultRequestHandler(options.noteSecurity) : undefined;
  const noteSecurityRoutes = options.noteSecurity ? createNoteSecurityRequestHandler(options.noteSecurity) : undefined;
  const notesRoutes = options.notes ? createNotesRequestHandler(options.notes) : undefined;
  const mcpRoutes = options.mcpManagement ? createMcpRequestHandler(options.mcpManagement, options.mcpResources) : undefined;
  const skillRoutes = options.skills ? createSkillRequestHandler(options.skills) : undefined;
  const readingRoutes = options.reading ? createReadingRequestHandler(options.reading) : undefined;
  const usageRoutes = options.usage ? createUsageRequestHandler(options.usage) : undefined;
  const subagentRoutes = options.subagentQueries ? createSubagentRequestHandler(options.subagentQueries) : undefined;
  const processRoutes = options.managedProcesses && options.tasks ? createProcessRequestHandler(options.managedProcesses, options.tasks, options.workspaceSessionService, options.stopSessionProcesses) : undefined;
  const agentRoutes = options.agents ? createAgentRequestHandler(options.agents) : undefined;
  const taskAttachmentRoutes = options.taskAttachments ? createTaskAttachmentHandler(options.taskAttachments, options.deviceSessions?.canSendMessageFiles) : undefined;
  const taskRoutes = options.tasks ? createTaskRequestHandler(options.tasks, options.taskExecution, options.humanRequests, options.runs, options.daily) : undefined;
  const focusRoutes = options.focusCycle ? createFocusCycleHandler(options.focusCycle, terminalAccess) : undefined;
  const inboxRoutes = options.inbox ? createInboxHandler(options.inbox, options.artifacts, options.focusCycle) : undefined;
  const humanRequestRoutes = options.humanRequests ? createHumanRequestHandler(options.humanRequests) : undefined;
  const artifactRoutes = options.artifacts ? createArtifactHandler(options.artifacts) : undefined;
  const assistantRoutes = createAssistantRequestHandler({ ...options, remoteAccess: terminalAccess });
  const sessionFilesRoutes = options.sessionFiles ? createSessionFilesRequestHandler(options.sessionFiles) : undefined;
  const projectResourceRoutes = options.projectResources ? createProjectResourceRequestHandler(options.projectResources) : undefined;
  const imageRoutes = options.images ? createImageRequestHandler(options.images, options.isRunMessageImage) : undefined;
  const eventStreamRoutes = createEventStreamRequestHandler({
    ...(options.noteAccess ? { noteAccess: options.noteAccess } : {}),
    eventRepository: options.eventRepository,
    eventStream: options.eventStream,
    workbenchEvents: options.workbenchEvents,
    heartbeatMs: options.heartbeatMs,
    maxQueuedEvents: options.maxQueuedEvents,
    maxQueuedBytes: options.maxQueuedBytes,
  });
  const testControls: HttpServerTestControls = {
    disconnectEventStreams: () => eventStreamRoutes.disconnectAll(),
  };
  const modelAccessRoutes = options.modelAccessService ? createModelAccessRequestHandler(options.modelAccessService) : undefined;
  const workspaceSessionRoutes = options.workspaceSessionService && options.projectService
    ? createWorkspaceSessionRequestHandler(options.workspaceSessionService, options.projectService, options.stopSessionProcesses, options.projectLifecycle && { service: options.projectLifecycle, access: terminalAccess })
    : undefined;
  const toolAuthorizationRoutes = options.toolAuthorization
    ? createToolAuthorizationRequestHandler(options.toolAuthorization)
    : undefined;
  const proposalRoutes = options.proposals ? createProposalRequestHandler(options.proposals) : undefined;
  const preferencesRoutes = options.preferences ? createPreferencesRequestHandler(options.preferences) : undefined;
  const modelSettingsRoutes = options.modelSettingsService
    ? createModelSettingsRequestHandler(options.modelSettingsService)
    : undefined;
  const mobileRoutes = options.mobileAccess && options.remoteAccess
    ? createMobileRequestHandler(options.mobileAccess, options.remoteAccess) : undefined;
  const webAssets = options.webRoot ? createWebAssetsHandler(options.webRoot) : undefined;

  type RouteHandler = (request: IncomingMessage, response: ServerResponse, access: ReturnType<RemoteAccess['identify']>) => Promise<boolean>;
  // 按 `/api/<segment>` 第一段建立 O(1) 分发表，各桶内保持原有匹配优先级。
  const routesBySegment = new Map<string, RouteHandler[]>();
  const register = (segment: string, ...handlers: Array<RouteHandler | undefined>) => {
    const active = handlers.filter((handler): handler is RouteHandler => handler !== undefined);
    if (active.length === 0) return;
    const existing = routesBySegment.get(segment);
    if (existing) existing.push(...active);
    else routesBySegment.set(segment, active);
  };
  const wrap = (handler: ((request: IncomingMessage, response: ServerResponse) => Promise<boolean>) | undefined): RouteHandler | undefined =>
    handler ? (req, res) => handler(req, res) : undefined;
  const wrapWithAccess = (handler: ((request: IncomingMessage, response: ServerResponse, access?: NonNullable<ReturnType<RemoteAccess['identify']>>) => Promise<boolean>) | undefined): RouteHandler | undefined =>
    handler ? (req, res, access) => handler(req, res, access ?? undefined) : undefined;

  if (options.whiteboard) register('whiteboard', wrap(createWhiteboardRequestHandler(options.whiteboard)));
  register('terminals', wrap(terminalRoutes));
  register('processes', wrap(processRoutes));
  register('skills', wrap(skillRoutes));
  register('mcp', wrap(mcpRoutes));
  register('reading', wrap(readingRoutes));
  register(
    'notes',
    wrap(noteVaultRoutes),
    wrap(noteEncryptionRoutes),
    wrap(noteSecurityRoutes),
    wrap(noteImageRoutes),
    wrap(notesRoutes),
    wrap(noteAssistantRoutes),
    wrap(noteSuggestionRoutes),
  );
  register('note-security', wrap(noteSecurityRoutes));
  register('daily', wrap(dailyRoutes));
  register('analysis', wrap(options.analysis));
  register('tasks', wrap(taskAttachmentRoutes), wrap(taskRoutes), wrap(artifactRoutes));
  register('task-attachment-drafts', wrap(taskAttachmentRoutes));
  register('task-groups', wrap(taskRoutes));
  register('task-session', wrap(taskRoutes));
  register('runs', wrap(taskRoutes));
  register('subagents', wrap(subagentRoutes));
  register('agents', wrap(agentRoutes));
  register('focus-cycle', wrap(focusRoutes));
  register('inbox', wrap(focusRoutes), wrap(inboxRoutes));
  register('task-requests', wrap(humanRequestRoutes));
  register('artifacts', wrap(artifactRoutes));
  register('model-access', wrap(modelAccessRoutes));
  register('model-settings', wrap(modelSettingsRoutes));
  register('authorization-grants', wrap(toolAuthorizationRoutes));
  register('authorization-requests', wrap(toolAuthorizationRoutes));
  register('speech-settings', wrap(speechSettingsRoutes));
  register('speech', wrap(speechRoutes));
  register('web-settings', wrap(webSettingsRoutes));
  register('schedules', wrap(scheduleRoutes));
  register('notification-channels', wrap(notificationRoutes));
  register('preferences', wrap(preferencesRoutes));
  register('temp-directories', wrap(preferencesRoutes));
  register('usage', wrap(usageRoutes));
  register('projects', wrapWithAccess(projectResourceRoutes), wrap(workspaceSessionRoutes));
  register('workspaces', wrap(workspaceSessionRoutes));
  register(
    'sessions',
    wrap(taskAttachmentRoutes),
    wrap(toolAuthorizationRoutes),
    wrap(workspaceSessionRoutes),
    wrapWithAccess(options.sessionGit ? createSessionGitRequestHandler(options.sessionGit) : undefined),
    wrapWithAccess(sessionFilesRoutes),
    wrap(imageRoutes),
  );
  register(
    'assistant',
    wrap(toolAuthorizationRoutes),
    wrap(proposalRoutes),
  );

  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const path = parseRequestPathname(request.url);
    if (path === null) { accessError(response, 400, 'INVALID_REQUEST', '请求地址无效。'); return; }
    if (isTerminalPath(path) && !guardTerminalHttp(request, response, terminalAccess)) return;
    // 隔离图表只取公开的静态脚本。此分支不授予本机身份、不设置跨域头，也不能落入任何 API。
    if (webAssets && isDiagramScript(request) && terminalAccess.allowsAssetHost(request)) {
      void webAssets(request, response).then(served => {
        if (!served) response.writeHead(404).end();
      }).catch(() => response.destroy());
      return;
    }
    const access = options.remoteAccess?.identify(request);
    if (options.remoteAccess && !access) {
      accessError(response, 403, 'ACCESS_DENIED', '此访问地址、来源或外部访问配置不允许请求。');
      return;
    }
    const remote = !!access && access.kind !== 'local';
    if (!remote && !hostAllowed(request.headers.host)) {
      reject(response, 'HOST_NOT_ALLOWED');
      return;
    }
    const origin = request.headers.origin;
    if (!remote && !options.remoteAccess && !fallbackLocalPolicy.allows(request)) {
      reject(response, 'ORIGIN_NOT_ALLOWED');
      return;
    }
    if (mobileRoutes && apiFirstSegment(path) === 'mobile') {
      void mobileRoutes(request, response, path);
      return;
    }
    if (origin && !remote) {
      response.setHeader('access-control-allow-origin', origin);
      response.setHeader('vary', 'Origin');
    }
    if (request.method === 'OPTIONS') {
      if (remote) { accessError(response, 403, 'ACCESS_DENIED', '远程入口只接受同源请求。'); return; }
      response.writeHead(204, {
        'access-control-allow-methods': 'GET, POST, PUT, PATCH, OPTIONS',
        'access-control-allow-headers': `content-type, last-event-id, if-match, ${WINDOW_ID_HEADER}, x-note-access, x-note-window, x-note-grants, x-whiteboard-scope`,
        'access-control-max-age': '600',
      });
      response.end();
      return;
    }

    const execute = async () => {
      const segment = apiFirstSegment(path);
      if (segment === 'access' && access && options.remoteAccess?.handle(request, response, access)) return;
      if (segment === null && webAssets && await webAssets(request, response)) return;
      if (access?.kind === 'remote') { accessError(response, 401, 'LOGIN_REQUIRED', '请使用已配对的安卓 APP。'); return; }
      if (remote) {
        const { deviceSessions, remoteAccess } = options;
        if (access?.kind !== 'device' || !deviceSessions || !remoteAccess) {
          accessError(response, 403, 'ACCESS_DENIED', '设备访问不可用。'); return;
        }
        const scope: DeviceScope = { current: () => remoteAccess.current(access), session: deviceSessions.session };
        const raw = request.url ?? '';
        const url = new URL(raw, 'http://localhost');
        const status = raw.split('?')[0] === url.pathname && !raw.includes('#')
          ? deviceRouteStatus(request.method ?? '', url, scope) : 403;
        if (status === 401) { accessError(response, 401, 'LOGIN_REQUIRED', '设备登录已失效。'); return; }
        if (status === 404) { accessError(response, 404, 'NOT_FOUND', '对象不可用。'); return; }
        if (status !== 200) { accessError(response, 403, 'ACCESS_DENIED', '设备不允许此操作。'); return; }
        markRemoteRequest(request, scope);
        delete request.headers[WINDOW_ID_HEADER];
        if (segment === 'events') {
          await eventStreamRoutes.handle(request, response, { scope, bind: close => remoteAccess.bind(access, close) });
          return;
        }
        if (path === '/api/device-push') {
          if (!options.notificationChannels) { accessError(response, 503, 'UNAVAILABLE', '推送服务不可用。'); return; }
          let command;
          if (request.method === 'POST') {
            const body = await readJsonBody(request, 256).catch(() => null);
            if (!checkSchema(DevicePushCommandSchema, body)) {
              accessError(response, 400, 'INVALID', '通知参数无效。'); return;
            }
            command = body;
          }
          if (!scope.current()) { accessError(response, 401, 'LOGIN_REQUIRED', '设备登录已失效。'); return; }
          const result = options.notificationChannels.devicePush(access.deviceId, command);
          response.writeHead(result.status === 'limited' ? 429 : 200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
          response.end(JSON.stringify(result)); return;
        }
        if (path === '/api/sessions') {
          const result = deviceSessions.list();
          if (!scope.current()) { accessError(response, 401, 'LOGIN_REQUIRED', '设备登录已失效。'); return; }
          response.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
          response.end(JSON.stringify(result)); return;
        }
      }
      if (path === '/api/host/capabilities') {
        const local = terminalAccess.identify(request);
        if (remote || !local?.authenticated || local.kind !== 'local' || request.headers['sec-fetch-site'] === 'cross-site') {
          accessError(response, 403, 'ACCESS_DENIED', '仅允许本机查看运行环境。'); return;
        }
        if (request.method !== 'GET') {
          response.writeHead(405, { allow: 'GET' }).end(); return;
        }
        const result = await hostCapabilities();
        response.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        response.end(JSON.stringify(result)); return;
      }
      if (!remote && options.testRequestHandler && await options.testRequestHandler(request, response, testControls)) return;
      if (segment === 'events' && await eventStreamRoutes.handle(request, response)) return;
      if (segment !== null) {
        const handlers = routesBySegment.get(segment);
        if (handlers) {
          for (const handler of handlers) {
            if (await handler(request, response, access ?? null)) return;
          }
        }
      }
      await assistantRoutes.handle(request, response);
    };
    if (options.readCache && !remote) {
      const cached = options.readCache.tryServe(request, response, path, remote);
      if (cached.hit) return;
      if (cached.capture) {
        const runWithCapture = () => cached.capture!(execute);
        void (options.noteAccess ? options.noteAccess.run(request, response, runWithCapture, path) : runWithCapture()).catch((error: unknown) => {
          if (!response.headersSent) notesFailure(response, error);
          else response.destroy();
        });
        return;
      }
    }
    void (options.noteAccess && !remote ? options.noteAccess.run(request, response, execute, path) : execute()).catch((error: unknown) => {
      if (!response.headersSent) notesFailure(response, error);
      else response.destroy();
    });
  });
  // Playwright 的请求夹具在浏览器操作之间复用连接。仅延长隔离测试实例的空闲期，
  // 避免恰好在收回连接时发送下一条控制指令，也不自动重发有副作用的请求。
  if (options.testRequestHandler) server.keepAliveTimeout = 120_000;
  const closeTerminals = options.terminals ? attachTerminalWebSockets(server, options.terminals, terminalAccess) : () => {};
  const closeServer = server.close.bind(server);
  // 原生 server.close 会等待 keep-alive/SSE 长连接；必须先释放事件流连接才能完成关闭。
  server.close = ((callback?: (error?: Error) => void) => {
    closeTerminals();
    options.remoteAccess?.close();
    eventStreamRoutes.disconnectAll();
    if (options.modelAccessService) {
      const modelClosed = options.modelAccessService.close();
      return closeServer(error => {
        void modelClosed.then(() => callback?.(error), reason => callback?.(reason));
      });
    }
    return closeServer(callback);
  }) as Server['close'];
  return server;
}
