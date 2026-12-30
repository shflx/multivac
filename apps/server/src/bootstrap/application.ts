import { WhiteboardService } from '../application/whiteboard-service.js';
import { AnalysisConversation } from '../modules/analysis/analysis-conversation.js';
import { analysisConversationRoutes } from '../adapters/http/analysis-conversation-routes.js';
import { AnalysisNotes } from '../modules/analysis/analysis-notes.js';
import { analysisNoteRoutes } from '../adapters/http/analysis-note-routes.js';
import { AnalysisSources } from '../modules/analysis/analysis-sources.js';
import { analysisSourceRoutes } from '../adapters/http/analysis-source-routes.js';
import { AnalysisProjects } from '../modules/analysis/analysis-projects.js';
import { analysisProjectRoutes } from '../adapters/http/analysis-project-routes.js';
import { AnalysisError, AnalysisStore } from '../modules/analysis/analysis-store.js';
import { createAnalysisRequestHandler } from '../adapters/http/analysis-routes.js';
import { rootIdentity, type SubagentRecord } from '../modules/agents/subagent-run.js';
import { SubagentQueries } from '../application/subagent-queries.js';
import { resolveTaskAgentModel } from '../application/task-agent-runtime.js';
import { assertLeaseRequest, ExecutionLeaseError } from '../application/execution-budget-lease.js';
import { activeSubagentBalance, SubagentExecution } from '../application/subagent-execution.js';
import { SubagentSessionRuntimes } from '../application/subagent-session-runtime.js';
import { SubagentWriteCoordinator } from '../application/subagent-write-coordinator.js';
import { SubagentGitService } from '../application/subagent-git-service.js';
import { SubagentDelegationTools, SUBAGENT_QUERY_TOOLS } from '../application/subagent-delegation-tools.js';
import { SUBAGENT_GIT_TOOLS } from '../application/internal-tools/subagent-git-tools.js';
import { subagentBashExecution } from '../application/subagent-bash-execution.js';
import { projectBashScope } from '../application/project-bash-scope.js';
import { isTargetInProjectDirectories } from '../modules/sessions/tool-path.js';
import { agentModelState } from '../application/agent-service.js';
import { createNewSessionRuntimeConfigResolver as resolveSubagentDefaults } from '../application/new-session-runtime-config.js';
import { TaskAttachmentReader } from '../application/task-attachment-reader.js';
import { TaskAttachmentService } from '../application/task-attachment-service.js';
import { ScheduleInputService } from '../application/schedule-input-service.js';
import { SqliteScheduleInputs } from '../storage/sqlite-schedule-inputs.js';
import { requestScheduleInputTool } from '../application/internal-tools/schedule-input-tool.js';
import { ScheduleAgentExecution, type ScheduleExecutionSnapshot } from '../application/schedule-agent-execution.js';
import { isPathWithin } from '../modules/sessions/working-directory.js';
import { DEFAULT_RECENT_DAYS, DEFAULT_WORKSPACE_ID, UNKNOWN_CHANGE_ORIGIN } from '@multivac/contracts';
import { NoteHttpAccess } from '../adapters/http/note-access.js';
import { SqliteNoteEncryption } from '../storage/sqlite-note-encryption.js';
import { SqliteProtectedTranscripts } from '../storage/sqlite-protected-transcripts.js';
import { NoteSecurityService } from '../application/note-security-service.js';
import { projectFileScope } from '../application/project-file-scope.js';
import { sessionBashExecution } from '../application/session-bash-execution.js';
import { TerminalService } from '../application/terminal-service.js';
import { WebSettingsService } from '../application/web-settings-service.js';
import { TranscriptionService } from '../modules/speech/transcription-service.js';
import { SpeechSettingsService } from '../application/speech-settings-service.js';
import { FileSpeechSettingsStore } from '../storage/speech-settings-store.js';
import { createNamedSpeechProvider, createSpeechProvider, speechProviders } from './speech-provider.js';
import { createNamedWebProvider, createWebProvider } from './web-provider.js';
import type { NativeSearchHost } from '../modules/web/native-search.js';
import { WebAccessService, type WebAccessHost } from '../application/web-access-service.js';
import { WEB_TOOLS } from '../application/internal-tools/web-tools.js';
import { subscribeModelSelectionLifecycle } from '../application/model-selection-events.js';
import { canonicalRuntimePath, resolveRuntimeConfig, runtimePathsOverlap } from '../runtime-config.js';
import { mkdirSync, realpathSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { McpExecutionService, type McpExecutionHost } from '../application/mcp-execution-service.js';
import { McpAccountService } from '../application/mcp-account-service.js';
import { McpManagementService } from '../application/mcp-management-service.js';
import { McpConnections } from '../modules/mcp/connections.js';
import { McpError } from '../modules/mcp/mcp.js';
import { NoteSuggestionsService } from '../application/note-suggestions-service.js';
import { NoteAssistantService } from '../application/note-assistant-service.js';
import { NotesError } from '../modules/notes/note.js';
import { NotesService } from '../application/notes-service.js';
import type { BashExecutionPort } from '../runtime/executors/managed-bash-tool.js';
import { READING_PAGE_TOOLS } from '../application/internal-tools/reading-page-tools.js';
import { SessionGitService } from '../application/session-git-service.js';
import { GitReadService, workingGitBoundary } from '../application/git-read-service.js';
import { TaskGitService } from '../application/task-git-service.js';
import { FocusCycleService } from '../application/focus-cycle-service.js';
import { InboxService } from '../application/inbox-service.js';
import { ScheduleScheduler } from '../application/schedule-scheduler.js';
import { ScheduleService } from '../application/schedule-service.js';
import { SqliteScheduleNotifications } from '../storage/sqlite-schedule-notifications.js';
import { NotificationDeliveryService } from '../application/notification-delivery-service.js';
import { NotificationChannelManagementService } from '../application/notification-channel-management-service.js';
import { WechatBindingService } from '../application/wechat-binding-service.js';
import { PrivateWechatStore } from '../storage/private-wechat-store.js';
import { WechatNotificationAdapter } from '../modules/notifications/wechat/adapter.js';
import { ReminderService } from '../application/reminder-service.js';
import { stopProcessKind } from '../application/proposals/process-proposals.js';
import { ManagedProcessService, type ManagedStart } from '../application/managed-process-service.js';
import { RunsService } from '../application/runs-service.js';
import { parseSkillFrontmatter } from '../runtime/executors/pi-skill-parser.js';
import { McpResourceService } from '../application/mcp-resource-service.js';
import { createMcpManagementKind } from '../application/proposals/mcp-proposals.js';
import { previewSkillInstall } from '../application/skill-install.js';
import { createSkillKind, createInstallSkillKind } from '../application/proposals/skill-proposals.js';
import { SkillService } from '../application/skill-service.js';
import { SkillError, SkillPackages } from '../modules/skills/skill-package.js';
import { homedir } from 'node:os';
import { NoteImagesService } from '../application/note-images-service.js';
import { ImageService } from '../application/image-service.js';
import { TaskService } from '../application/task-service.js';
import { TaskServiceError } from '../modules/tasks/task-error.js';
import { TaskExecutionService } from '../application/task-execution-service.js';
import { TaskWorkingDirectories } from '../application/task-working-directories.js';
import { describeNodeDependencies } from '../application/task-node-dependencies.js';
import { previousOwnerStopped, TaskScheduler } from '../application/task-scheduler.js';
import { ExecutionDiagnostics, diagnosticError } from '../application/execution-diagnostics.js';
import { ModelUsageService } from '../application/model-usage-service.js';
import { UsageStatisticsService } from '../application/usage-statistics-service.js';
import { SubagentTitleSummarizer } from '../application/subagent-title-summarizer.js';
import { HumanRequestService } from '../application/human-request-service.js';
import { ArtifactService } from '../application/artifact-service.js';
import { ReadingService } from '../application/reading-service.js';
import { createTaskKind } from '../application/proposals/task-proposals.js';
import { createAgentKind } from '../application/proposals/agent-proposals.js';
import { join } from 'node:path';
import { createE2eControls } from './e2e-control.js';
import { fileURLToPath } from 'node:url';
import { mobileRoot } from '../storage/mobile-epoch.js';
import { FcmSecrets } from '../storage/fcm-secrets.js';
import { MobileAccessService } from '../application/mobile-access-service.js';
import { FcmRegistrationService } from '../application/fcm-registration-service.js';
import { RemoteAccess, remoteConfigFromEnvironment } from '../adapters/http/remote-access.js';
import { createDeviceSessionPolicy } from '../adapters/http/device-session-policy.js';
import { loadOrCreateRemoteToken } from '../storage/remote-access-token.js';
import { TASK_EXECUTION_TOOLS } from '../application/internal-tools/task-execution-tools.js';
import {
  DEFAULT_AGENT_ID,
  COORDINATOR_AGENT_ID,
  GLOBAL_ASSISTANT_SESSION_ID,
  type WorkingDirectory,
  type CoordinatorRuntimeConfig,
  type CoordinatorParentSessionContext,
  type Workspace,
} from '@multivac/contracts';
import type { SessionRecord, SessionRegistryRepository } from '../modules/sessions/session-registry.js';
import {
  createFakeAssistantTestRequestHandler,
  E2E_RESTART_EXIT_CODE,
} from '../adapters/http/fake-assistant-test-routes.js';
import { sameSessionModelConfig } from '../modules/sessions/session-model-selection.js';
import { AssistantSessionService, AssistantSessionServiceError } from '../application/assistant-session-service.js';
import { AssistantTurnCommandServiceError } from '../application/assistant-turn-command-service.js';
import { analysisSessionPolicy, noteRuntimeConfig, noteSessionPolicy, readingRuntimeConfig, readingSessionPolicy, taskSessionPolicy, workSessionPolicy, type SessionPolicy } from '../application/session-policies.js';
import { previewWorkSessionAgent, resolveWorkSessionAgent } from '../application/work-session-agent.js';
import { DailyPreview } from '../modules/daily/preview.js';
import { DailySessionLifecycle } from '../application/daily-session-lifecycle.js';
import { DailyImageService } from '../modules/daily/daily-images.js';
import { createNewSessionRuntimeConfigResolver } from '../application/new-session-runtime-config.js';
import { AgentService, AgentServiceError } from '../application/agent-service.js';
import { readWorkingDirectoryAgentsFile, splitTaskConventions, taskAgentRuntimeConfig } from '../application/task-agent-runtime.js';
import { AssistantEventStream } from '../application/assistant-event-stream.js';
import { CoordinatorProjectService } from '../application/coordinator-project-service.js';
import { WorkbenchEvents } from '../application/workbench-events.js';
import type { AssistantTurnCommandService } from '../application/assistant-turn-command-service.js';
import { SessionRuntimeRegistry } from '../application/session-runtimes.js';
import {
  AssistantSessionRuntime,
  type AssistantSessionRuntimeDependencies,
} from '../application/assistant-session-runtime.js';
import { WorkspaceSessionService, WorkspaceSessionServiceError } from '../application/workspace-session-service.js';
import { ProjectLifecycle } from '../application/project-lifecycle.js';
import { ProjectService } from '../application/project-service.js';
import { SessionWorkingDirectories } from '../application/session-working-directories.js';
import { humanAuthorization, ToolAuthorizationService } from '../application/tool-authorization-service.js';
import {
  InternalToolService,
  MULTIVAC_INTERNAL_TOOLS,
  WORK_SESSION_TASK_TOOLS,
  WORK_SESSION_TERMINAL_TOOLS,
  type InternalToolServices,
  type InternalToolTurn,
} from '../application/internal-tools/index.js';
import { ProposalService } from '../application/proposals/proposal-service.js';
import {
  exampleProposeRenameSessionTool,
  exampleRenameSessionKind,
  type ExampleRenameSessionDependencies,
} from '../application/proposals/example-rename-session.js';
import {
  createProjectKind,
  mountDirectoryKind,
  moveSessionToProjectKind,
  setPrimaryDirectoryKind,
  unmountDirectoryKind,
  type MoveSessionProposalDependencies,
  type ProjectProposalDependencies,
} from '../application/proposals/project-proposals.js';
import { PreferencesService } from '../application/preferences-service.js';
import { setImmediate as nextTick } from 'node:timers/promises';
import { prepareReview } from '../application/tool-authorization-reviewer.js';
import { toolReviewContext } from '../application/tool-review-context.js';
import { resolveExplicitModel, SessionProgress, sessionProgressLine } from '../application/session-progress.js';
import { SessionTranscriptReader, SessionTranscriptUnavailableError } from '../application/session-transcripts.js';
import { TerminalTranscriptReader } from '../application/terminal-transcripts.js';
import { TempDirectoryRemovalPolicy } from '../application/temp-directory-removal.js';
import { TempDirectoryCleaner } from '../application/temp-directory-cleaner.js';
import {
  createQuoteSourceResolver,
  createSessionContextResolver,
} from '../application/session-context-resolver.js';
import { ModelSettingsService } from '../application/model-settings-service.js';
import { ModelAccessService } from '../application/model-access-service.js';
import { FileModelAccessStore } from '../storage/file-model-access-store.js';
import { createFakeHarness } from '../runtime/executors/fake-harness.js';
import type { HarnessContext } from '../runtime/executors/harness.js';
import { createHarness, selectedHarness } from '../runtime/executors/harness-registry.js';
import { hasProcessHost } from '../host/commands.js';
import { nativeTaskIsolation, nodeProcessSupervisors, nativeTerminalProcess, nativeCodexThreads, nativeClaudeActivity, nativeAntigravityActivity } from '../runtime/executors/process-runtime.js';
import { resolveMultivacDataPaths } from '../storage/data-paths.js';
import { resolveMultivacWorkPaths } from '../modules/sessions/work-paths.js';
import { DirectoryTrash, systemTrash } from '../storage/trash.js';
import { ProjectResourceError, ProjectResourceService } from '../application/project-resource-service.js';
import {
  resolveToolAuthorizationTimeoutMs,
  resolveTrashDirectory,
} from '../environment.js';
import { FileModelSettingsStore } from '../storage/file-model-settings-store.js';
import { FileModelSelectionRecoveryRepository } from '../storage/file-model-selection-recovery-store.js';
import { SqliteAssistantStore } from '../storage/sqlite-assistant-store.js';
import { createMultivacHttpServer } from './server.js';
import { ReadResponseCache } from '../adapters/http/read-response-cache.js';
import { LocalEntryPolicy, localEntries } from '../adapters/http/local-entry-policy.js';
import { SessionFilesService } from '../application/session-files-service.js';
import { MessageFileSources } from '../application/message-file-sources.js';
import type { ModelSettingsCatalogFactory } from '../modules/model-settings/model-settings.js';
import type { ModelAccessBackend } from '../modules/model-settings/model-access.js';
import type { CoordinatorAdapter } from '../modules/sessions/coordinator-adapter.js';

function runtimeConfig(environment: NodeJS.ProcessEnv): CoordinatorRuntimeConfig {
  return {
    systemPrompt: '你是 Multivac 的全局助手。仅本机轮次可以直接委派项目工作，无需事先确认。优先使用消息点名的项目（不改变关联），否则用关联项目；缺失或有歧义先询问。' +
      '优先用用户指定的智能体，否则省略 agentId 使用默认任务智能体；不可委派时说明原因，不替换。提问用 read，明确修改用 write，需要运行命令用 execute。' +
      '委派默认不提交，用户明确要求才本地提交，不推送。失败或取消保留并列出已改文件，不回滚、不自动重试。',
    authorizedContext: [],
    model: {
      source: 'base',
      provider: environment.MULTIVAC_PROVIDER?.trim() || 'openai',
      modelId: environment.MULTIVAC_MODEL?.trim() || 'gpt-4.1-mini',
      thinkingLevel: 'off',
    },
    // 指数退避 2s / 4s / 8s，约 14 秒窗口覆盖断网重连、网关断流与短时限流，与 Pi 默认一致；
    // 亚秒级间隔会在故障恢复前耗尽重试预算。
    retry: { enabled: true, maxRetries: 3, baseDelayMs: 2_000 },
    compaction: { enabled: true, reserveTokens: 8_000, keepRecentTokens: 12_000 },
  };
}

/**
 * 栈式子会话首轮承接父会话背景：新建时的父会话摘录，以及（从选中内容深入时）选中内容。
 * 父会话名取当前名称，父会话已不在时沿用新建时的名称。
 */
function parentContext(
  registry: SessionRegistryRepository,
  sessionId: string,
): CoordinatorParentSessionContext | undefined {
  const record = registry.get(sessionId);
  if (!record?.parentSessionId || !record.origin) return undefined;
  return {
    kind: 'parent-session',
    sessionId: record.parentSessionId,
    title: registry.get(record.parentSessionId)?.title ?? record.origin.parentTitle,
    excerpt: record.origin.parentExcerpt,
    ...(record.origin.text === undefined ? {} : { selection: record.origin.text }),
  };
}

/** 工作会话复用模型、重试与压缩配置，使用专属角色说明和验证约束。 */
function workRuntimeConfig(base: CoordinatorRuntimeConfig): CoordinatorRuntimeConfig {
  return {
    ...base,
    systemPrompt: [
      '你是 Multivac 工作区中的工作会话助手，专注推进用户在本会话中安排的工作。',
      '在编码工作中，按改动风险执行最小必要验证，默认不跑全量测试。',
    ].join('\n\n'),
  };
}



export interface MultivacApplicationOptions {
  webRoot?: string;
  coordinatorAdapter?: CoordinatorAdapter;
  modelAccessBackend?: ModelAccessBackend;
  modelSettingsCatalogFactory?: ModelSettingsCatalogFactory;
  modelAccessTimeoutMs?: number;
  /** 授权等待时限（毫秒）；优先于环境变量 MULTIVAC_TOOL_AUTHORIZATION_TIMEOUT_MS，缺省 30 分钟。 */
  toolAuthorizationTimeoutMs?: number;
}
export function createMultivacApplication(environment: NodeJS.ProcessEnv = process.env, options: MultivacApplicationOptions = {}) {
  const environmentWebProvider = createWebProvider(environment);
  const webTools = WEB_TOOLS;
  const instance = resolveRuntimeConfig(environment);
  const paths = resolveMultivacDataPaths(instance.dataDir);
  // 远程配置与凭据先于数据库和运行时初始化；未指定 token 时生成并持久化默认凭据。
  const remoteAccess = new RemoteAccess(remoteConfigFromEnvironment(environment, () => loadOrCreateRemoteToken(paths.dataDir)), Date.now, instance.cookieName,
    new LocalEntryPolicy(localEntries(instance.mode, instance.port, instance.webPort)));
  // 工作文件根目录与内部数据目录分根；两者相互包含时在这里明确报错，服务不启动。
  const workPaths = resolveMultivacWorkPaths(instance.workRoot, paths.dataDir, instance.mode === 'development');
  // 到期的临时目录移到废纸篓：默认系统废纸篓，测试与 E2E 经 MULTIVAC_TRASH_DIR 指向临时目录。
  const trashDirectory = resolveTrashDirectory(environment.MULTIVAC_TRASH_DIR);
  const trash = trashDirectory
    ? new DirectoryTrash(trashDirectory)
    : systemTrash({ platform: process.platform, homeDir: homedir(), xdgDataHome: environment.XDG_DATA_HOME });
  const store = new SqliteAssistantStore(paths.databasePath);
  const webRoot = options.webRoot ?? fileURLToPath(new URL('../../../web/dist/', import.meta.url));
  const mobileAccess = new MobileAccessService(store.mobile(instance.instanceId), remoteAccess, {
    loadRoot: (id, create) => mobileRoot(paths.dataDir, id, create), webRoot,
  });
  const push = new FcmRegistrationService(new FcmSecrets(paths.dataDir), mobileAccess, store.notificationChannels);
  mobileAccess.attachPush(push);
  const analysis = new AnalysisStore(join(paths.dataDir, 'analysis'));
  const noteSecurity = new NoteSecurityService(store.noteSecurity);
  store.noteCodec.bind(noteSecurity);
  const protectedFiles = new SqliteProtectedTranscripts(store.noteCodec);
  const eventStream = new AssistantEventStream();
  const preferencesService = new PreferencesService(store.preferences, (id) => agents.requireExecutable(id));
  const executionDiagnostics = new ExecutionDiagnostics(join(paths.dataDir, 'diagnostics'), sessionId => {
    const run = store.taskRuns.bySession(sessionId);
    return { sessionId, executionId: sessionRuntimes.get(sessionId)?.commands.currentPromptCommandId() ?? null,
      taskId: run?.taskId ?? null, runId: run?.runId ?? null,
      kind: run ? 'task' : sessionId === GLOBAL_ASSISTANT_SESSION_ID ? 'global' : sessionRegistry.get(sessionId)?.host?.kind === 'reading' ? 'reading' : 'work' };
  }, { enabled: preferencesService.executionDiagnosticsEnabled() });
  const unsubscribeExecutionEvents = eventStream.subscribe(event => {
    if (!executionDiagnostics.enabled || !['assistant.command.accepted', 'assistant.command.handed_to_pi', 'assistant.run.failed', 'assistant.run.cancelled', 'assistant.run.succeeded'].includes(event.type)) return;
    executionDiagnostics.record(event.type, { ...executionDiagnostics.resolve(event.assistantSessionId), executionId: event.commandId,
      ...(event.type === 'assistant.run.failed' ? diagnosticError({ errorMessage: event.data.error?.message }) : {}) });
  });
  // 工作台变更事件：会话、项目、工作区现场与记住的授权在各服务中变更后发布，经全局事件流推给各窗口。
  const workbenchEvents = new WorkbenchEvents();
  const unsubscribeTaskDiagnostics = workbenchEvents.subscribe(event => {
    if (!executionDiagnostics.enabled || event.type !== 'task.changed') return;
    const run = event.task.currentRunId ? store.taskRuns.get(event.task.currentRunId) : null;
    executionDiagnostics.record('task.state', { taskId: event.task.taskId, runId: event.task.currentRunId, sessionId: event.task.sessionId,
      status: event.task.status, revision: event.task.revision, pauseSource: event.task.pauseSource,
      stopConfirmed: run?.stopConfirmed, lastActivityAt: run?.lastActivityAt, noProgressSince: run?.noProgressSince,
      pendingTools: (run?.pendingToolIds.length ?? 0) + (run?.nativePendingIds?.length ?? 0), elapsedMs: run?.elapsedMs });
  });
  // 笔记讨论的生命周期与历史来源由会话层提供；闭包在调用时才引用下方装配的会话运行时。
  const notesService: NotesService = new NotesService(store.notes, {
    check: id => {
      if (store.noteAssistant.discussions(id).some(discussion => sessionRuntimes.get(discussion.sessionId)?.isRunning())) throw new NotesError('梳理助手正在回答，请先停止或等待结束后再删除。', 409);
    },
    release: id => { for (const discussion of store.noteAssistant.discussions(id)) sessionRuntimes.release(discussion.sessionId); },
  }, workbenchEvents);
  const noteAssistant: NoteAssistantService = new NoteAssistantService(store.noteAssistant, notesService, workPaths.sessionsDir, {
    history: async sessionId => {
      const record = workspaceSessionService.resolve(sessionId);
      if (record.host?.kind !== 'note') throw new Error('不是笔记梳理讨论。');
      const runtime = sessionRuntimes.acquire(record);
      await runtime.initialize();
      if (runtime.commands.isRunning()) throw new Error('请等待当前讨论结束，再使用稳定历史消息。');
      const snapshot = adapter.readActiveBranch(sessionId);
      if (!snapshot.ok) throw new Error('讨论历史暂不可读。');
      return snapshot.value.messages;
    },
    model: async sessionId => {
      const record = workspaceSessionService.resolve(sessionId);
      if (record.host?.kind !== 'note') throw new Error('不是笔记梳理讨论。');
      return sessionRuntimes.acquire(record).selection.snapshotForChild();
    },
  });
  const noteSuggestions = new NoteSuggestionsService(store.noteSuggestions, noteAssistant);
  const readingService: ReadingService = new ReadingService({
    repository: store.reading,
    sourceDir: join(paths.dataDir, 'books'),
    // 书伴讨论的稳定历史由会话层提供；闭包在调用时才引用下方装配的会话运行时。
    history: async sessionId => {
      const record = workspaceSessionService.resolve(sessionId);
      if (record.host?.kind !== 'reading') throw new Error('不是书伴会话。');
      await sessionRuntimes.acquire(record).initialize();
      const snapshot = adapter.readActiveBranch(sessionId);
      if (!snapshot.ok) throw new Error('来源讨论历史暂不可读。');
      return snapshot.value.messages;
    },
    events: workbenchEvents,
    sessionsDir: workPaths.sessionsDir,
    notes: store.readingNotes,
    collection: store.readingCollection,
  });
  // 目录外访问的授权：所有会话共用一个授权服务，按会话 id 区分。启动时先把上一进程遗留的
  // 待授权请求置为已失效（原来的等待无法恢复，旧批准不得放行），再接受任何命令。
  const toolAuthorizationTimeoutMs = options.toolAuthorizationTimeoutMs ??
    resolveToolAuthorizationTimeoutMs(environment.MULTIVAC_TOOL_AUTHORIZATION_TIMEOUT_MS);
  const toolAuthorization = new ToolAuthorizationService({
    repository: store.toolAuthorizations,
    prepareReview: (request, args, resolvedTargets) => prepareReview(request, args, {
      paths: { databasePath: paths.databasePath, dataDir: paths.dataDir, home: homedir(),
        roots: taskProtectedPaths.flatMap(root => [root, canonicalRuntimePath(root)]) },
      context: () => toolReviewContext(request, preferencesService.toolReviewModelProfileId(), store,
        sessionRuntimes.get(request.sessionId)?.commands, taskExecution.ownerId, projectFiles),
      versionGuard: () => {
        const version = modelSettingsService.readVersion();
        return () => modelSettingsService.assertReadVersion(version);
      },
      resolve: resolveConfiguredModel,
      complete: options.coordinatorAdapter ? undefined : harness.reviewToolAuthorization,
    }, resolvedTargets),
    eventStream,
    workbenchEvents,
    // 请求关联发起它的那一轮（发送命令）；运行时在首次访问会话时创建。
    currentCommandId: (sessionId) => sessionRuntimes.get(sessionId)?.commands.currentPromptCommandId() ?? null,
    // “本项目内”的授权按会话当前所在的项目匹配；全局 Multivac 与默认工作区的会话不属于项目。
    projectOf: (sessionId) => {
      const record = sessionRegistry.get(sessionId);
      if (!record || record.kind !== 'work') return null;
      return workspaceRepository.get(record.workspaceId)?.project?.projectId ?? null;
    },
    // 记住的授权不覆盖用户主目录、工作文件根目录与内部数据目录（等于或包含它们的目录只能单次批准）。
    rememberBoundary: { homeDir: homedir(), workRoot: workPaths.workRoot, dataDir: paths.dataDir },
    ...(toolAuthorizationTimeoutMs === undefined ? {} : { timeoutMs: toolAuthorizationTimeoutMs }),
  });
  toolAuthorization.invalidateOnStartup();
  const projectFiles = projectFileScope({ sessions: store.sessions, workspaces: store.workspaces, projects: store.projects });
  const rememberedAccess = (id: string, targetPath: string, access: 'read' | 'write') => {
    const record = store.sessions.get(id);
    const projectId = record ? store.workspaces.get(record.workspaceId)?.project?.projectId ?? null : null;
    return !!store.toolAuthorizations.findGrant({ sessionId: id, projectId, access, targetPath });
  };
  // 全局子级以冻结项目为唯一归属，原 cwd 也必须仍在挂载中；其他子级沿用父会话范围。
  function subagentScope({ run, workingDirectory }: SubagentRecord) {
    const { targetProject } = run;
    const { rootSessionId } = rootIdentity(run);
    const projectId = targetProject ? targetProject.projectId : sessionProjectId(rootSessionId);
    const directories = targetProject ? targetDirectories(targetProject.projectId, workingDirectory) : null;
    return { rootSessionId, projectId, directories, workingDirectory };
  }
  function targetDirectories(projectId: string, cwd: WorkingDirectory) {
    const project = projectService.getProject(projectId);
    const globalRoot = realpathSync.native(workPaths.multivacDir);
    const directories = project.directories.flatMap(directory => {
      try {
        const root = realpathSync.native(directory.path);
        if (isPathWithin(globalRoot, root) || isPathWithin(root, globalRoot)) return [];
        workingDirectories.validate({ kind: directory.kind === 'managed' ? 'project-managed' : 'project-mounted', path: directory.path });
        return [directory.path];
      } catch { return []; }
    });
    if (!directories.includes(cwd.path)) throw new Error('目标项目主目录不可用或已卸载，不能继续委派。');
    return directories;
  }
  const writeCoordinator = new SubagentWriteCoordinator(store.subagents, async (child, path) => {
    const { rootSessionId: id, directories } = subagentScope(child);
    if (directories) return directories.some(root => isPathWithin(realpathSync.native(root), path));
    const record = store.sessions.get(id);
    if (!record?.workingDirectory || record.archivedAt || record.host) return false;
    try {
      const root = await realpath(record.workingDirectory.path);
      return isPathWithin(root, path) || await isTargetInProjectDirectories(path, () => projectFiles(id, record.workingDirectory!)) || rememberedAccess(id, path, 'write');
    } catch { return false; }
  }, id => managedProcesses.hasUnfinished({ sessionId: id }));
  const parentBashProcesses: BashExecutionPort = sessionBashExecution({
    toolGuard: writeCoordinator,
    sessions: store.sessions, workspaces: store.workspaces, projects: store.projects,
    runs: store.taskRuns,
    approvedDirectory: (id, toolCallId, command) => toolAuthorization.approvedBashDirectory(id, toolCallId, command),
    currentExecution: id => sessionRuntimes.get(id)?.commands.currentPromptCommandId(),
    // 命令准入只读当前记录，不用运行时恢复入口补建准备期间已消失的目录。
    currentDirectory: id => {
      const directory = sessionRegistry.get(id)?.workingDirectory;
      if (!directory) throw new Error('会话没有有效的工作目录记录。');
      workingDirectories.validate(directory);
      return directory;
    },
    scheduleControl: (id, toolCallId) => store.schedules.bySession(id) ? {
      check: () => { scheduleAgent.lease(id, 'check', toolCallId, 0); },
      start: (marker, bytes) => ({ maxBytes: scheduleAgent.lease(id, 'starting', marker, bytes), maxMillis: Math.max(1, scheduleAgent.remainingMillis(id)) }),
      progress: (marker, bytes) => scheduleAgent.lease(id, 'progress', marker, bytes),
      settle: marker => { scheduleAgent.lease(id, 'settled', marker, 0); },
    } : undefined,
    taskControl: (run, toolCallId) => {
      const check = () => {
        if (store.taskRuns.bySession(run.sessionId)?.runId !== run.runId) throw new Error('原任务 Run 已失效。');
        taskExecution.nativeLease(run.sessionId, 'check', toolCallId, 0);
      };
      return {
        check,
        start: (marker, bytes) => {
          check();
          const maxBytes = taskExecution.nativeLease(run.sessionId, 'starting', marker, bytes);
          return { maxBytes, maxMillis: Math.max(1, taskExecution.budget(run.rootTaskId ?? run.taskId).remainingMillis) };
        },
        progress: (marker, bytes) => taskExecution.nativeLease(run.sessionId, 'progress', marker, bytes),
        settle: marker => taskExecution.nativeLease(run.sessionId, 'settled', marker, 0),
      };
    },
    bash: { execute: (...args) => managedProcesses.bash.execute(...args) },
  });
  const bashProcesses = subagentBashExecution({ parent: parentBashProcesses, repository: store.subagents, guard: writeCoordinator,
    scope: projectBashScope({ sessions: store.sessions, workspaces: store.workspaces, projects: store.projects,
      subagentScope: id => subagentScope(store.subagents.bySession(id)!),
      taskExecutionMode: id => store.taskRuns.bySession(id)?.executionMode ?? null }),
    execution: () => subagents, bash: { execute: (...args) => managedProcesses.bash.execute(...args) } });
  // 执行器（harness）按启动配置选择；适配器、模型目录与访问后端都由它提供。用量记账在下方创建，调用时才转发。
  const harnessContext: HarnessContext = {
    environment, instance, paths, bashProcesses, executionDiagnostics,
    protectedTranscripts: protectedFiles,
    authorizeToolCall: (request, signal) => {
      const child = store.subagents.bySession(request.assistantSessionId);
      if (!child) return toolAuthorization.authorize(request, signal);
      const { rootSessionId, directories } = subagentScope(child);
      const parent = store.sessions.get(rootSessionId);
      if (request.toolName === 'bash') return Promise.resolve({ allowed: false, reason: '子智能体不发起人工授权，范围外命令请由父级处理。' });
      return Promise.resolve({ allowed: !directories && !!parent && !parent.archivedAt && rememberedAccess(rootSessionId, request.targetPath, request.toolName === 'read' ? 'read' : 'write'),
        reason: '子智能体不发起人工授权，当前范围不足，请由父级处理。' });
    },
    projectFileScope: (id, directory) => {
      const child = store.subagents.bySession(id);
      if (!child) return projectFiles(id, directory);
      const scope = subagentScope(child);
      return scope.directories ?? projectFiles(scope.rootSessionId, directory);
    },
    usageRecorder: { begin: (sessionId, runtimeSessionId, model, purpose) => usage.begin(sessionId, runtimeSessionId, model, purpose) },
  };
  const harnessName = selectedHarness(environment);
  // Fake 执行器另外向 E2E 控制面提供夹具对象。
  const fakeHarness = harnessName === 'fake' ? createFakeHarness(harnessContext) : null;
  const harness = fakeHarness ?? createHarness(harnessName, harnessContext);
  const modelSettingsStore = new FileModelSettingsStore(paths.modelSettingsPath, harness.initialModelSettings ? {
    initialState: harness.initialModelSettings,
  } : undefined);
  const modelSettingsService = new ModelSettingsService(
    modelSettingsStore,
    options.modelSettingsCatalogFactory ?? harness.modelSettingsCatalog,
  );
  const modelAccessService = new ModelAccessService({
    settings: modelSettingsService, backend: options.modelAccessBackend ?? harness.modelAccess,
    store: new FileModelAccessStore(paths.modelAccessPath),
    ...(options.modelAccessTimeoutMs === undefined ? {} : { timeoutMs: options.modelAccessTimeoutMs }),
    ...(harness.accessClock ? { now: harness.accessClock } : {}),
  });
  const publishModelSelection = (sessionId: string | null) => workbenchEvents.publish({ type: 'model-selection.changed', sessionId });
  const unsubscribeModelChanges = modelSettingsService.onConfigurationChanged(() => {
    modelAccessService.configurationChanged();
    publishModelSelection(null);
  });
  const unsubscribeCredentials = modelAccessService.onCredentialsChanged(() => publishModelSelection(null));
  // 每个会话都注入目录边界扩展，文件工具越界时由授权服务生成请求并等待用户决定。
  const usage = new ModelUsageService(store.usage, sessionId => {
    const child = store.subagents.bySession(sessionId);
    const subagent = child?.run;
    const ownerId = subagent ? rootIdentity(subagent).rootSessionId : sessionId;
    const session = store.sessions.get(ownerId);
    const run = store.taskRuns.bySession(ownerId);
    const workspaceProjectId = session ? store.workspaces.historicalProjectId(session.workspaceId) : undefined;
    const global = sessionId === GLOBAL_ASSISTANT_SESSION_ID;
    const projectId = subagent?.targetProject?.projectId ?? (global ? null : run ? run.projectId : workspaceProjectId ?? null);
    return { sessionId, ...(subagent ? { parentSessionId: ownerId, ...(subagent.taskRunId ? { taskRunId: subagent.taskRunId } : {}), subagentRunId: subagent.id } : {}),
      sessionTitle: subagent ? `${subagent.agent.name} · ${subagent.reason}` : global ? 'Multivac' : session?.title ?? '未知会话',
      projectId, projectKnown: global || Boolean(subagent?.targetProject || run || workspaceProjectId !== undefined),
      projectName: projectId ? store.projects.history(projectId)?.name ?? subagent?.targetProject?.name ?? null : null,
      source: subagent ? 'subagent' : global ? 'multivac' : run ? 'task' : session ? 'session' : 'unknown' };
  }, undefined, !options.coordinatorAdapter && harness.recordsUsage);
  const adapter = options.coordinatorAdapter ?? harness.adapter;
  adapter.bindToolGuard?.(writeCoordinator);
  // 内部工具共用的服务能力：按会话注册工具集合，调用走与界面相同的服务。
  // 服务在下方创建，工具只在调用时才用到它们。
  const speechName = environment.MULTIVAC_SPEECH_PROVIDER?.trim();
  const speechEnvironment = speechName || environment.MULTIVAC_SPEECH_API_KEY?.trim()
    ? { name: speechName && /^[a-z0-9-]{1,64}$/u.test(speechName) ? speechName : 'deepseek', provider: createSpeechProvider(environment) }
    : undefined;
  const speechSettings = new SpeechSettingsService(new FileSpeechSettingsStore(join(paths.dataDir, 'speech', 'auth.json')),
    speechProviders, createNamedSpeechProvider, speechEnvironment, () => workbenchEvents.publish({ type: 'speech-settings.changed' }));
  const webSettingsStore = harness.createWebSettingsStore();
  const webSettings = new WebSettingsService(webSettingsStore, environmentWebProvider, createNamedWebProvider,
    () => workbenchEvents.publish({ type: 'web-settings.changed' }));
  const internalToolServices: InternalToolServices = {
    taskAttachments: { list: (id, input, signal) => taskAttachmentReader.list(id, input, signal), read: (id, input, signal) => taskAttachmentReader.read(id, input, signal) },
    web: { search: (id, input, signal) => webAccess.search(id, input, signal), fetch: (id, input, signal) => webAccess.fetch(id, input, signal) },
    notes: {
      list: () => store.noteCodec.run(undefined, () => notesService.list()),
      get: (id, revision) => store.noteCodec.run(undefined, () => notesService.get(id, revision)),
      create: input => store.noteCodec.run(undefined, () => notesService.create(input)),
      update: (id, input) => store.noteCodec.run(undefined, () => notesService.update(id, input)),
      operation: id => store.noteCodec.run(undefined, () => notesService.operation(id)),
    },
    mcpManagement: { list: (offset, limit) => mcpManagement.list(offset, limit), detail: id => mcpManagement.detail(id), receipt: (sessionId, id) => {
      const proposal = proposals.list(sessionId).find(item => item.proposalId === id && item.kind === 'mcp.manage');
      if (!proposal) throw new Error('MCP 提议不存在。');
      const preview = proposal.preview as { commandId: string };
      return { proposal, connection: mcpManagement.connectResult(preview.commandId) };
    } },
    mcp: {
      list: (id, command) => mcp.list(id, command),
      invoke: (id, command, toolCall, capability, args, signal) => mcp.invoke(id, command, toolCall, capability, args, signal),
      replay: (id, command, toolCall, capability, args, signal) => mcp.replay(id, command, toolCall, capability, args, signal),
    },
    gitRead: { read: (id, input, signal) => gitRead.read(id, input, signal) },
    skills: { catalog: context=>skills.catalog(context),context: id=>skills.context(id) },
    reading: readingService,
    runs: { list: (query) => runs.list(query) },
    processQueries: { page: (offset, limit) => managedProcesses.page(offset, limit), logs: (id, after) => managedProcesses.logs(id, after) },
    processControl: { stop: async (sessionId, id, commandId) => {
      const item = managedProcesses.get(id);
      if (!item || item.sessionId !== sessionId || item.taskId) throw new Error('只能停止当前工作会话的 bash 进程。');
      const preview = managedProcesses.preview(id, null);
      return managedProcesses.stopChecked(id, { commandId, revision: preview.process.revision, taskRevision: null, confirmed: true }, null);
    }, stopSession: (sessionId) => {
      if (sessionId !== GLOBAL_ASSISTANT_SESSION_ID) workspaceSessionService.resolve(sessionId);
      if (store.taskRuns.bySession(sessionId)) throw new Error('任务会话请使用任务控制停止。');
      return managedProcesses.stopSession(sessionId).then(() => assertSessionProcessesStopped(sessionId));
    } },
    taskManagement: {
      create: (input, origin, sessionId) => {
        if ('toolAutoReviewEnabled' in input) throw new TaskServiceError('INVALID_REQUEST', '工具审核设置只能由用户修改。');
        return tasks.create(input, origin, sessionId);
      },
      update: (id, input, origin) => {
        if ('toolAutoReviewEnabled' in input.patch) throw new TaskServiceError('INVALID_REQUEST', '工具审核设置只能由用户修改。');
        return tasks.update(id, input, origin);
      },
      remove: (id, input, origin) => tasks.remove(id, input, origin),
      createGroup: (input, origin) => tasks.createGroup(input, origin),
    },
    inbox: { page: (query) => inbox.page(query), get: (id) => inbox.get(id), respond: (id, input, origin) => inbox.respond(id, input, origin) },
    schedules: { context: zone => schedules.context(zone), preview: draft => schedules.preview(draft), page: query => schedules.page(query), get: id => schedules.get(id), detail: (id, offset, limit) => schedules.detail(id, offset, limit),
      create: (actor, input) => schedules.create(actor, input), update: (actor, input) => schedules.update(actor, input), control: (actor, input) => schedules.control(actor, input), reconcile: (actor, id) => schedules.reconcile(actor, id) },
    scheduleInputs: { ask: (...args) => scheduleInputs.ask(...args) },
    reminders: {
      context: (zone) => reminders.context(zone), get: (id) => reminders.get(id), page: (query) => reminders.page(query),
      create: (sessionId, input) => reminders.create(sessionId, input), update: (sessionId, input) => reminders.update(sessionId, input),
      cancel: (sessionId, input) => reminders.cancel(sessionId, input), reconcile: (sessionId, commandId) => reminders.reconcile(sessionId, commandId),
    },
    projectResources: { readForSession: (sessionId, resourceId) => {
      const child = store.subagents.bySession(sessionId);
      const projectId = child ? subagentScope(child).projectId : sessionProjectId(sessionId);
      if (!projectId) throw new ProjectResourceError(400, '当前会话不属于项目，没有项目资料。');
      return projectResources.read(projectId, resourceId);
    } },
    taskRequestManagement: {
      page: (query) => humanRequests.page(query), get: (id) => humanRequests.get(id),
      respond: (id, input, origin) => { taskScheduler.assertOwner(); return humanRequests.respond(id, input, origin); },
    },
    taskArtifactManagement: {
      list: (id) => artifacts.list(id), read: (id) => artifacts.read(id),
      submit: (id, input) => { taskScheduler.assertOwner(); return artifacts.submit(id, input); },
    },
    humanTaskCompletion: { confirmHumanCompletion: (id, input, origin) => tasks.confirmHumanCompletion(id, input, origin) },
    taskCompletion: { completeSession: (id, input, sessionId, origin) => {
      taskScheduler.assertOwner();
      workspaceSessionService.resolve(sessionId);
      return humanRequests.completeSession(id, input, sessionId, origin);
    } },
    taskControl: { control: (id, input, origin) => taskExecution.control(id, input, origin) },
    tasks: { groups: (projectId) => tasks.groups(projectId), list: (input) => tasks.list(input), get: (id) => tasks.get(id), detail: (id, before) => tasks.detail(id, before), relations: (id, offset) => tasks.relations(id, offset) },
    projects: {
      listWorkspaces: () => projectService.listWorkspaces(),
      listProjects: () => projectService.listProjects(),
      // 只改名、只改默认约束：不扩大权限的管理动作；修改目录的更新与新建项目只在下方的提议种类中。
      renameProject: (projectId, name, origin) => projectService.renameProject(projectId, name, origin),
      setDefaultConstraints: (projectId, text, origin) => projectService.setDefaultConstraints(projectId, text, origin),
    },
    sessions: {
      list: (listOptions) => workspaceSessionService.list(listOptions),
      get: (sessionId) => workspaceSessionService.get(sessionId),
      isRunning: (sessionId) => workspaceSessionService.isRunning(sessionId),
      getScene: (workspaceId) => workspaceSessionService.getScene(workspaceId),
      presentedScene: (workspaceId) => workspaceSessionService.presentedScene(workspaceId),
      changeScene: (workspaceId, change, origin) => workspaceSessionService.changeScene(workspaceId, change, origin),
      create: (input, origin) => workspaceSessionService.create(input, origin),
      rename: (sessionId, title, origin) => workspaceSessionService.rename(sessionId, title, origin),
      previewArchive: (sessionId) => workspaceSessionService.previewArchive(sessionId),
      archive: async (sessionId, origin) => { if (workspaceSessionService.isRunning(sessionId)) throw new AssistantSessionServiceError('COMMAND_STATE_MISMATCH', '会话正在运行，请先停止后再归档。'); await mcp.cancelSession(sessionId); await managedProcesses.stopSession(sessionId); assertSessionProcessesStopped(sessionId); return workspaceSessionService.archive(sessionId, origin); },
      restore: (sessionId, origin) => workspaceSessionService.restore(sessionId, origin),
    },
    transcripts: { readMessages: (sessionId) => sessionTranscripts.readMessages(sessionId) },
    // 切换界面的导航只推给发起对话的窗口；窗口没有连接时推不到，由工具如实说明。
    windows: {
      navigate: (windowId, target, origin) =>
        workbenchEvents.publishToWindow(windowId, { type: 'window.navigate', origin, target }),
      isOpen: (windowId) => workbenchEvents.hasWindow(windowId),
    },
    // 终端服务在后面装配；工具调用发生在启动完成之后。
    terminals: { open: (input) => terminals.open(input), list: (projectId, includeClosed) => terminals.list(projectId, includeClosed), get: id => terminals.get(id), readScreen: (id, cursor) => terminals.readScreen(id, cursor) },
    recentDays: () => preferencesService.get().recentDays ?? DEFAULT_RECENT_DAYS,
    terminalTranscripts: new TerminalTranscriptReader({ getTerminal: id => store.terminals.get(id) }),
  };
  // 示例提议（给会话改名）只在测试控制开启时（E2E 服务与测试）注册，用来验证确认卡机制；正式环境没有它。
  const exampleProposals = environment.MULTIVAC_E2E_CONTROL === '1';
  // 对话内的提议（确认卡）：提议类工具只经它生成待确认的提议；确认与取消只经 HTTP 接口由用户发起，
  // 扩大权限的执行器按种类注册在这里（拿得到扩大权限的服务方法），内部工具拿不到。
  // 启动时先把上一进程中正在执行的提议记为执行失败（结果未知，不重新执行），再接受任何命令。
  const exampleSessions: ExampleRenameSessionDependencies['sessions'] = {
    get: (sessionId) => workspaceSessionService.get(sessionId),
    rename: (sessionId, title, origin) => workspaceSessionService.rename(sessionId, title, origin),
  };
  // 项目与归入项目的提议种类：执行器拿得到新建项目、修改目录与归入项目的服务方法（与界面同一套校验），内部工具拿不到。
  const projectProposalDependencies: ProjectProposalDependencies = {
    projects: {
      getProject: (projectId) => projectService.getProject(projectId),
      previewProject: (input) => projectService.previewProject(input),
      createProject: (input, origin) => projectService.createProject(input, origin),
      previewDirectories: (projectId, directories) => projectService.previewDirectories(projectId, directories),
      normalizeDirectoryPath: (path) => projectService.normalizeDirectoryPath(path),
      updateProject: (projectId, input, origin) => projectService.updateProject(projectId, input, origin),
    },
  };
  const moveSessionProposalDependencies: MoveSessionProposalDependencies = {
    sessions: {
      get: (sessionId) => workspaceSessionService.get(sessionId),
      isRunning: (sessionId) => workspaceSessionService.isRunning(sessionId),
      previewMoveToProject: (sessionId, projectId) => workspaceSessionService.previewMoveToProject(sessionId, projectId),
      moveToProject: (sessionId, input, origin) => workspaceSessionService.moveToProject(sessionId, input, origin),
    },
    workspaces: (): readonly Workspace[] => projectService.listWorkspaces().workspaces,
  };
  const proposals: ProposalService = new ProposalService({
    repository: store.proposals,
    workbenchEvents,
    kinds: [
      createSkillKind(()=>skills),
      createInstallSkillKind(() => skills),
      createMcpManagementKind(() => mcpManagement),
      stopProcessKind({
        preview: (id) => {
          const process = managedProcesses.get(id);
          if (!process) throw new Error('进程不存在。');
          let task = null; try { task = process.taskId ? tasks.get(process.taskId) : null; } catch {}
          return managedProcesses.preview(id, task);
        },
        stop: (id, input) => {
          const process = managedProcesses.get(id);
          if (!process) throw new Error('进程不存在。');
          let task = null; try { task = process.taskId ? tasks.get(process.taskId) : null; } catch {}
          return managedProcesses.stopChecked(id, input, task);
        },
      }),
      createTaskKind({ preview: (input) => tasks.preview(input, GLOBAL_ASSISTANT_SESSION_ID), create: (input, origin) => tasks.create(input, origin, GLOBAL_ASSISTANT_SESSION_ID) }, {
        check: async (id) => id === preferencesService.defaultTaskAgentId() ? null : agents.admit(id).then(() => null, (error: unknown) => error instanceof Error ? error.message : '执行智能体无法核对。'),
        name: (id) => agents.get(id).name,
      }),
      createProjectKind(projectProposalDependencies),
      mountDirectoryKind(projectProposalDependencies),
      unmountDirectoryKind(projectProposalDependencies),
      setPrimaryDirectoryKind(projectProposalDependencies),
      moveSessionToProjectKind(moveSessionProposalDependencies),
      // 智能体服务在后面才创建，这里经闭包延迟取用。
      createAgentKind({ agents: {
        create: (input, origin) => agents.create(input, origin),
        list: () => agents.list(),
        modelState: (agent) => agents.modelState(agent),
      } }),
      ...(exampleProposals ? [exampleRenameSessionKind({
        sessions: exampleSessions,
        workspaceName: (workspaceId: string): string =>
          projectService.listWorkspaces().workspaces.find((workspace) => workspace.workspaceId === workspaceId)?.name ??
            workspaceId,
      })] : []),
    ],
  });
  proposals.reconcileOnStartup();
  const coordinatorProject: CoordinatorProjectService = new CoordinatorProjectService({
    repository: store.coordinatorProject, projects: store.projects,
    withSessionLock: operation => coordinator.withOperationLock(operation),
    isRunning: () => coordinator.isRunning(),
    changed: () => workbenchEvents.publish({ type: 'coordinator-project.changed' }),
  });
  const internalTools = delegationTools(new InternalToolService({
    interactive: true,
    nativeSearch: nativeSearch('session'),
    tools: [...MULTIVAC_INTERNAL_TOOLS, ...webTools, ...(exampleProposals ? [exampleProposeRenameSessionTool] : [])],
    services: {
      ...internalToolServices,
      installSkillPreview: (input, call) => previewSkillInstall(skills, input, call, {
        workingDirectory: workingDirectories.resolveForRuntime(GLOBAL_ASSISTANT_SESSION_ID),
        dataDir: paths.dataDir, authorize: toolAuthorization.authorize,
      }),
      daily: store.daily,
      taskProjectDefault: coordinatorProject,
      // 与新建智能体提议一样，调用时才取用稍后创建的服务。
      agents: {
        list: () => agents.list(),
        get: (id) => agents.get(id),
        modelState: (agent) => agents.modelState(agent),
      },
    },
    calls: store.internalToolCalls,
    proposals,
    // 调用关联发起它的那一轮（全局 Multivac 当前的发送命令）、发出这条消息的窗口与它发送时的当前视图。
    currentTurn: (sessionId): InternalToolTurn | null => {
      const commands: AssistantTurnCommandService | undefined = sessionRuntimes.get(sessionId)?.commands;
      const commandId = commands?.currentPromptCommandId() ?? null;
      return commands && commandId
        ? {
            commandId,
            windowId: commands.currentPromptWindowId(),
            view: commands.currentPromptView(),
            localPrompt: commands.currentPromptIsLocal(),
            terminalAccessAllowed: commands.currentPromptAllowsTerminalAccess(),
            updateView: (view) => commands.updatePromptView(commandId, view),
          }
        : null;
    },
  }), GLOBAL_ASSISTANT_SESSION_ID);
  const commandRepository = store.commands;
  const eventRepository = store.events;
  const baseRuntimeConfig = runtimeConfig(environment);
  const selectionRepository = store.selections;
  const noteImages = new NoteImagesService(store.noteImages, notesService);
  const dailyImages = new DailyImageService(store.daily, join(paths.dataDir, 'daily-images'));
  const images = new ImageService(store.images, join(paths.dataDir, 'images'), (id) => { store.noteCodec.assertSession(id); if (id !== GLOBAL_ASSISTANT_SESSION_ID) workspaceSessionService.resolve(id); }, protectedFiles);
  // 附件服务在下方装配，运行时只在启动完成后使用。
  const attachmentAccess = {
    messageDraft: (...args: Parameters<TaskAttachmentService['messageDraft']>) => taskAttachments.messageDraft(...args),
    sendMessageDraft: (...args: Parameters<TaskAttachmentService['sendMessageDraft']>) => taskAttachments.sendMessageDraft(...args),
    projectMessageAttachments: (...args: Parameters<TaskAttachmentService['projectMessageAttachments']>) => taskAttachments.projectMessageAttachments(...args),
  };
  const deviceSessions = createDeviceSessionPolicy(store,
    id => workspaceSessionService.isCreating(id) || workspaceSessionService.isResetting(id),
    id => !!sessionRuntimes.get(id));
  const runtimeDependencies: AssistantSessionRuntimeDependencies = {
    canSendMessageFiles: deviceSessions.canSendMessageFiles,
    dailyImages,
    attachments: attachmentAccess,
    images,
    stopExecution: async (id, commandId) => {
      if (sessionRuntimes.get(id)?.commands.workBudget?.stopping(commandId)) {
        await Promise.all([subagents.stopParent(id, commandId), managedProcesses.bash.stopExecution(id, commandId), mcp.cancelSession(id)]);
        return;
      }
      await subagents.stopParent(id, commandId);
      await managedProcesses.bash.stopExecution(id, commandId);
    },
    fileSources: new MessageFileSources(store.messageFileSources, { onlyExistingFiles: true }),
    adapter,
    bindingRepository: store.bindings,
    pageStateRepository: store.pageStates,
    commandRepository,
    eventRepository,
    selectionRepository,
    contextCompactions: store.contextCompactions,
    eventStream,
    modelSettingsService,
    modelAccessService,
    onModelSelectionChanged: publishModelSelection,
  };
  const sessionRegistry = store.sessions;
  const publishSessionProgress = (id: string) => {
    const record = sessionRegistry.get(id);
    if (record?.workingDirectory && !record.archivedAt && !record.host) workspaceSessionService.publishActivity(record);
  };
  const resolveSummaryModel = () => resolveConfiguredModel(preferencesService.sessionSummaryModelProfileId());
  const resolveConfiguredModel = (id: string | null) => resolveExplicitModel(id,
    (profileId, opts) => modelSettingsService.getModelProfileRuntimeConfig(profileId, opts),
  );
  const sessionProgress = new SessionProgress({
    cache: sessionRegistry,
    commands: commandRepository,
    readHistory: id => {
      const snapshot = adapter.readActiveBranch(id);
      return snapshot.ok ? snapshot.value : undefined;
    },
    changed: publishSessionProgress,
    resolveSummaryModel,
    ...(!options.coordinatorAdapter && harness.summarizeSessionProgress ? { summarize: harness.summarizeSessionProgress } : {}),
  });
  // Multivac 读取其他会话的最近内容：只读，打开中的读内存，未打开或已归档的读 Pi session 文件，不建立运行时。
  const sessionTranscripts = new SessionTranscriptReader({
    registry: sessionRegistry, bindings: runtimeDependencies.bindingRepository, adapter,
    assertReadable: id => { const owner = store.noteCodec.owner(id); if (owner && store.noteCodec.state(owner)) throw new SessionTranscriptUnavailableError('加密笔记讨论不向通用会话工具开放。'); },
  });
  // 偏好保存在服务端；临时目录的清理计划随会话归档、恢复与归入项目登记或取消。
  const cleanupPlans = store.tempDirectoryCleanups;
  const workspaceRepository = store.workspaces;
  const projectRepository = store.projects;
  // 能否移除一个临时目录的统一判定：受保护的目录、其他会话的引用与所属会话的运行时。
  // 运行时注册表在下方创建，判定只在请求与定时检查中调用，那时它已就绪。
  const tempDirectoryRemoval = new TempDirectoryRemovalPolicy({
    registry: sessionRegistry,
    projects: { list: () => [...projectRepository.list(), ...projectRepository.deleted()] },
    paths: workPaths,
    dataDir: paths.dataDir,
    hasRuntime: (sessionId): boolean => sessionRuntimes.get(sessionId) !== undefined,
  });
  // 会话对外提供之前补齐存量会话的工作目录：全局 Multivac 指向 multivac/，工作会话补建临时目录。
  const workingDirectories = new SessionWorkingDirectories(workPaths, sessionRegistry, paths.dataDir, {
    plans: cleanupPlans,
    removal: tempDirectoryRemoval,
  });
  workingDirectories.prepareOnStartup();
  // 每个会话的运行时都以会话记录中的工作目录为 cwd，每次创建或恢复 Pi 会话时重新读取。
  const workingDirectoryOf = (sessionId: string) => () => workingDirectories.resolveForRuntime(sessionId);
  // 全局协调会话常驻：启动时恢复，并且只有它可以接续目录中最近的 Pi session。
  // 它在 <工作文件根目录>/multivac/ 中执行，可以直接在其中完成轻工作。
  const coordinator = new AssistantSessionRuntime(runtimeDependencies, {
    workBudget: workBudget(GLOBAL_ASSISTANT_SESSION_ID),
    resolveBookQuote: async quote => readingService.resolveBookQuote(quote),
    beforeSend: () => managedProcesses.bash.resumeSession(GLOBAL_ASSISTANT_SESSION_ID),
    prepareText: (text,commandId) => { mcp.prepare(GLOBAL_ASSISTANT_SESSION_ID, commandId); return skills.prepareInvocation(GLOBAL_ASSISTANT_SESSION_ID,text,commandId); },
    sessionId: GLOBAL_ASSISTANT_SESSION_ID,
    supportsContextManagement: () => true,
    kind: 'coordinator',
    runtimeConfig: baseRuntimeConfig,
    resolveWorkingDirectory: workingDirectoryOf(GLOBAL_ASSISTANT_SESSION_ID),
    resolveNewSessionRuntimeConfig: createNewSessionRuntimeConfigResolver(modelSettingsService, baseRuntimeConfig),
    modelSelectionRecoveryRepository: new FileModelSelectionRecoveryRepository(
      paths.modelSelectionRecoveryDir,
    ),
    // 工作区侧栏把当前焦点会话作为上下文交给全局 Multivac；解析时才用到下方的会话集合。
    resolveContext: async (refs) => {
      const context = await resolveCoordinatorContext(refs);
      return context ? { context } : undefined;
    },
    resolveQuoteSource: (sessionId) => resolveQuoteSource(sessionId),
    resolveFileQuote: (quote) => sessionFiles.validateQuote(quote),
    internalTools,
    readAssociatedProject: () => coordinatorProject.associatedProject(),
    // 提议的处理结果在全局 Multivac 下一轮开始时以服务端通知告诉模型（不来自用户输入或工具返回）。
    takeServerNotice: () => proposals.takeNotice(GLOBAL_ASSISTANT_SESSION_ID),
  });
  const { session: service, commands: commandService, selection: selectionService } = coordinator;
  // 工作会话的 Pi session 文件放在独立子目录：全局会话首次初始化会接续目录中最近的
  // session，不能误接到工作会话上。工作会话运行时在首次访问时创建，归档后释放。
  const workConfig = workRuntimeConfig(baseRuntimeConfig);
  const workSessionTaskTools: InternalToolService = new InternalToolService({
    interactive: true,
    nativeSearch: nativeSearch('session'),
    tools: [...WORK_SESSION_TASK_TOOLS, ...WORK_SESSION_TERMINAL_TOOLS, ...webTools],
    services: internalToolServices,
    calls: store.internalToolCalls,
    currentTurn: (id) => {
      const commands = sessionRuntimes.get(id)?.commands;
      const commandId = commands?.currentPromptCommandId();
      return commands && commandId ? { commandId, windowId: commands.currentPromptWindowId(), view: commands.currentPromptView(),
        localPrompt: commands.currentPromptIsLocal(),
        terminalAccessAllowed: commands.currentPromptAllowsTerminalAccess(),
        updateView: view => commands.updatePromptView(commandId, view) } : null;
    },
  });
  const scheduleTools = new InternalToolService({
    nativeSearch: nativeSearch('schedule'),
    tools: [...WORK_SESSION_TASK_TOOLS.filter(tool => ['list_mcp_tools','call_mcp_tool','read_git','read_project_resource','list_managed_processes','read_managed_process_log','stop_managed_process','stop_session_processes'].includes(tool.name)), ...webTools, requestScheduleInputTool],
    services: internalToolServices, calls: store.internalToolCalls,
    currentTurn: id => { const commandId = sessionRuntimes.get(id)?.commands.currentPromptCommandId(); return commandId ? { commandId, windowId: null } : null; },
  });
  const readingConfig = readingRuntimeConfig(workConfig);
  const noteConfig = noteRuntimeConfig(workConfig);
  // 测试服务与任务工具共用启动入口，保持所有权、租约与预算核对一致。
  const startManagedTaskProcess = async (sessionId: string, input: ManagedStart) => {
    taskScheduler.assertOwner();
    const run = store.taskRuns.bySession(sessionId);
    if (!run?.directory || run.stopConfirmed || run.stopIntent) throw new Error('当前没有可托管的任务执行。');
    const budget = taskExecution.budget(run.rootTaskId ?? run.taskId);
    const boundary = { taskId: run.taskId, runId: run.runId, sessionId, directory: run.directory.path,
      maxMillis: Math.min(300000, budget.remainingMillis), maxBytes: Math.min(1024 * 1024, budget.remainingBytes) };
    return managedProcesses.startWorkspace(input, boundary, run.commandId, {
      start: (marker, bytes) => {
        taskExecution.nativeLease(sessionId, input.requiredWhileRunning ? 'starting' : 'check', marker, bytes);
        return { maxBytes: boundary.maxBytes, maxMillis: boundary.maxMillis };
      },
      check: () => { if (input.requiredWhileRunning) taskExecution.nativeLease(sessionId, 'check', 'managed-check', 0); },
      progress: (marker, bytes) => {
        if (input.requiredWhileRunning) return taskExecution.nativeLease(sessionId, 'progress', marker, bytes);
        // 独立长期进程按声明生命周期存活，输出仍计入原 Run，不能改变任务状态或新运行。
        tasks.facts(facts => { const original = facts.runs.get(run.runId)!; original.outputBytes = (original.outputBytes ?? 0) + bytes; facts.runs.save(original); });
        return taskExecution.budget(run.rootTaskId ?? run.taskId).remainingBytes;
      },
      settle: marker => { if (input.requiredWhileRunning) taskExecution.nativeLease(sessionId, 'settled', marker, 0); },
    });
  };
  const taskTools: InternalToolService = new InternalToolService({
    nativeSearch: nativeSearch('task'),
    tools: [...WORK_SESSION_TASK_TOOLS, ...TASK_EXECUTION_TOOLS, ...webTools],
    services: { ...internalToolServices,
      taskGit: { inspect: (id, input, signal) => taskGit.inspect(id, input, signal), commit: (id, input, signal) => taskGit.commit(id, input, signal) },
      managedStart: { startSession: startManagedTaskProcess },
      taskRequests: { askSession: (id, commandId, question, scope) => { taskScheduler.assertOwner(); return humanRequests.askSession(id, commandId, question, scope); } },
      taskArtifacts: { executionTree: (id, offset, limit) => artifacts.executionTree(id, offset, limit), reportChild: (id, commandId, taskId, summary, title, path) => { taskScheduler.assertOwner(); artifacts.reportChild(id, commandId, taskId, summary, title, path); }, registerSession: (id, commandId, title, path) => { taskScheduler.assertOwner(); artifacts.registerSession(id, commandId, title, path); } },
    },
    calls: store.internalToolCalls,
    currentTurn: (id) => {
      const commandId = sessionRuntimes.get(id)?.commands.currentPromptCommandId();
      return commandId ? { commandId, windowId: null } : null;
    },
  });
  const readingPageTools: InternalToolService = new InternalToolService({
    tools: READING_PAGE_TOOLS,
    services: { ...internalToolServices, readingPages: readingService },
    calls: store.internalToolCalls,
    currentTurn: id => {
      const commandId = sessionRuntimes.get(id)?.commands.currentPromptCommandId();
      return commandId ? { commandId, windowId: null } : null;
    },
  });
  // 任务执行会话按任务选定的智能体取模型，并在系统提示后追加执行约定（智能体指令、项目默认约束、工作目录 AGENTS.md）。
  const taskSessionConfig = (sessionId: string) => {
    const run = store.taskRuns.bySession(sessionId);
    if (!run) return null;
    const task = tasks.get(run.taskId);
    // 结束的任务不阻止删除智能体；回看这类执行会话时按通用执行装配，已有 Pi 会话沿用原模型。
    const agentId = run.agentId ?? task.agentId ?? DEFAULT_AGENT_ID;
    const agent = store.agents.get(agentId) ?? agents.get(DEFAULT_AGENT_ID);
    const projectId = run.projectId ?? task.projectId;
    return taskAgentRuntimeConfig({
      base: workConfig, settings: modelSettingsService, agent,
      conventions: splitTaskConventions({
        agentName: agent.name, instructions: agent.instructions,
        projectConstraints: projectId ? projectService.getProject(projectId).defaultConstraints : '',
        projectResources: projectId ? projectResources.context(projectId) : '',
        agentsFile: run.directory ? readWorkingDirectoryAgentsFile(run.directory.path) : null,
      }),
    });
  };
  // 每种会话宿主的固定策略：配置、开放的工具、发送校验与上下文解析各自集中维护。
  const prepareSkillText = (sessionId: string) => (text: string, commandId: string) => {
    if (!sessionRegistry.get(sessionId)?.host) mcp.prepare(sessionId, commandId);
    return skills.prepareInvocation(sessionId, text, commandId);
  };
  const sessionPolicy = (record: SessionRecord): SessionPolicy => {
    if (record.host?.kind === 'note') return noteSessionPolicy({
      sessionId: record.sessionId, noteId: record.host.noteId, runtimeConfig: noteConfig,
      requireNote: (noteId) => { notesService.summary(noteId); },
      context: (sessionId, snapshotId) => noteAssistant.context(sessionId, snapshotId),
    });
    if (record.host?.kind === 'reading') return readingSessionPolicy({
      sessionId: record.sessionId, bookId: record.host.bookId, runtimeConfig: readingConfig,
      internalTools: readingPageTools, prepareText: prepareSkillText(record.sessionId),
      contextForRefs: (sessionId, refs) => readingService.contextForRefs(sessionId, refs),
    });
    const scheduled = store.schedules.bySession(record.sessionId);
    if (scheduled) {
      const snapshot = scheduled.executionSnapshot as unknown as ScheduleExecutionSnapshot | null;
      if (!snapshot) throw new Error('定时会话执行快照尚未就绪。');
      return {
        runtimeConfig: snapshot.runtimeConfig,
        resolveNewSessionRuntimeConfig: async () => snapshot.runtimeConfig,
        internalTools: scheduleTools,
        prepareText: prepareSkillText(record.sessionId),
        authorizeSend: command => scheduleAgent.assertSend(record.sessionId, command.commandId),
        resolveAgentExecution: async id => {
          if (id !== snapshot.agentExecution.executor.agentId || agents.requireExecutable(id).revision !== snapshot.agentExecution.executor.revision) throw new Error('本次智能体配置已经失效。');
          return snapshot.agentExecution;
        },
      };
    }
    const run = store.taskRuns.bySession(record.sessionId);
    const taskRuntime = run ? taskSessionConfig(record.sessionId) : null;
    if (run && taskRuntime) return taskSessionPolicy({
      sessionId: record.sessionId, run, runtime: taskRuntime,
      internalTools: delegationTools(taskTools, record.sessionId), prepareText: prepareSkillText(record.sessionId),
      currentRun: () => {
        const current = store.taskRuns.bySession(record.sessionId);
        return { run: current, task: current ? tasks.get(current.taskId) : null };
      },
    });
    const currentProjectId = () => {
      const current = sessionRegistry.get(record.sessionId);
      return current && store.workspaces.get(current.workspaceId)?.project?.projectId;
    };
    return workSessionPolicy({
      currentProjectId, getDailyItem: id => store.daily.get(id),
      runtimeConfig: workConfig, internalTools: delegationTools(workSessionTaskTools, record.sessionId), prepareText: prepareSkillText(record.sessionId),
      resolveAgentExecution: (agentId: string) => {
        const projectId = currentProjectId();
        return resolveWorkSessionAgent({
          agentId, agents, settings: modelSettingsService, base: workConfig,
          conventions: {
            projectConstraints: projectId ? projectService.getProject(projectId).defaultConstraints : '',
            projectResources: projectId ? projectResources.context(projectId) : '',
            agentsFile: readWorkingDirectoryAgentsFile(workingDirectoryOf(record.sessionId)().path),
          },
        });
      },
    });
  };
  function workBudget(id: string): import('../application/work-turn-budget.js').WorkTurnBudgetPorts {
    return {
      limits: () => preferencesService.workTurnBudget(),
      remaining: (commandId, bytes) => store.subagentBudget.remaining(id, commandId, bytes),
      stopped(commandId) {
        const busy = adapter.isBusy(id);
        return busy.ok && !busy.value && taskGit.processesStopped(id) && mcp.stopped(id) && webAccess.stopped(id)
          && !store.subagents.unsettled(id).some(child => child.run.parentCommandId === commandId)
          && !store.managedProcesses.unfinished({ sessionId: id }).some(process => process.public.executionId === commandId);
      },
    };
  }
  const sessionRuntimes = new SessionRuntimeRegistry<AssistantSessionRuntime>((record) => {
    const { resolveNewSessionRuntimeConfig, ...policy } = sessionPolicy(record);
    const noteId = store.noteCodec.owner(record.sessionId);
    if (noteId) store.noteCodec.assert(noteId);
    const releaseWriter = noteId && store.noteCodec.state(noteId) ? store.noteCodec.retainWriter(noteId) : () => {};
    let runtime: AssistantSessionRuntime;
    try {
      runtime = new AssistantSessionRuntime(runtimeDependencies, {
        beforeModelMutation: () => { if (store.schedules.bySession(record.sessionId)) throw new Error('定时会话使用冻结模型，不能手动切换。'); },
        canReadContent: () => !noteId || store.noteCodec.canRead(noteId),
        ...policy,
        sessionId: record.sessionId,
        ...(record.kind === 'work' && delegationAllowed(record.sessionId) && !store.taskRuns.bySession(record.sessionId) ? {
          workBudget: workBudget(record.sessionId),
        } : {}),
        supportsContextManagement: () => !record.host && !store.taskRuns.bySession(record.sessionId),
        kind: 'work',
        beforeSend: () => { store.noteCodec.assertSession(record.sessionId); managedProcesses.bash.resumeSession(record.sessionId); },
        resolveWorkingDirectory: workingDirectoryOf(record.sessionId),
        sessionDir: paths.workSessionDir,
        ...(record.initialModel ? { initialModel: record.initialModel } : {}),
        resolveNewSessionRuntimeConfig: resolveNewSessionRuntimeConfig ?? createNewSessionRuntimeConfigResolver(modelSettingsService, policy.runtimeConfig, record.initialModel),
        resolveQuoteSource: (sessionId) => resolveQuoteSource(sessionId),
        resolveBookQuote: async quote => readingService.resolveBookQuote(quote),
        resolveMcpQuote: quote => mcpResources.quote(record.sessionId, quote),
        assertMcpQuoteForDispatch: (quote, commandId) => { mcpResources.quote(record.sessionId, quote, commandId); },
        resolveFileQuote: (quote) => sessionFiles.validateQuote(quote),
        resolveInitialContext: () => parentContext(sessionRegistry, record.sessionId),
        ...(!record.host && !store.taskRuns.bySession(record.sessionId) ? {
          onPromptAnchored: () => dailySessions.scheduleActivation(),
          onPromptStarted: (commandId, text, model) => {
            if (!model && harness.summarizeSessionProgress && !options.coordinatorAdapter) {
              try {
                const selection = adapter.readModelSelection(record.sessionId);
                if (selection.ok && selection.value.durable) model = selection.value.model;
              } catch { /* 模型读取失败时仍保存本轮目标。 */ }
            }
            sessionProgress.start(record.sessionId, commandId, text, model);
          },
        } : {}),
      });
    } catch (error) { releaseWriter(); throw error; }
    const dispose = runtime.dispose.bind(runtime);
    runtime.dispose = () => { try { dispose(); } finally { releaseWriter(); } };
    return runtime;
  }, [coordinator]);
  const stoppingProtected = new Set<string>();
  const stopChecks = new Set<ReturnType<typeof setTimeout>>();
  const releaseStopped = (sessionId: string) => {
    const runtime = sessionRuntimes.get(sessionId);
    if (!runtime || !runtime.isRunning()) { sessionRuntimes.release(sessionId); stoppingProtected.delete(sessionId); return; }
    const timer = setTimeout(() => { stopChecks.delete(timer); releaseStopped(sessionId); }, 25); timer.unref(); stopChecks.add(timer);
  };
  const unsubscribeNoteLocks = noteSecurity.onRevoke(noteId => {
    notesService.changed(noteId);
    for (const row of store.noteCodec.database.prepare('SELECT session_id FROM app_note_discussion WHERE note_id=?').all(noteId)) {
      const id = String(row.session_id), runtime = sessionRuntimes.get(id);
      if (!runtime || stoppingProtected.has(id)) continue;
      stoppingProtected.add(id);
      // 先撤销浏览器访问；仅保留运行收尾所需的加密写入租约，不允许解密读取。
      void adapter.abort(id).then(() => releaseStopped(id), () => releaseStopped(id));
    }
  });
  const noteEncryption = new SqliteNoteEncryption(store.noteCodec, noteSecurity, notesService, {
    check: noteId => {
      for (const row of store.noteCodec.database.prepare('SELECT session_id FROM app_note_discussion WHERE note_id=?').all(noteId)) {
        const id = String(row.session_id);
        if (sessionRuntimes.get(id)?.isRunning() || images.hasPendingUploads(id) || stoppingProtected.has(id)) throw new NotesError('讨论或图片上传尚未结束，请先停止或等待结束。', 409);
      }
    },
    release: noteId => { for (const row of store.noteCodec.database.prepare('SELECT session_id FROM app_note_discussion WHERE note_id=?').all(noteId)) sessionRuntimes.release(String(row.session_id)); },
  }, paths.assistantSessionDir);
  const noteAccess = new NoteHttpAccess(store.noteCodec, noteSecurity);
  // 项目与工作区：项目自动带一个同名工作区，项目托管目录在工作文件根目录的 projects/ 下。
  const projectService = new ProjectService({
    projects: projectRepository,
    workspaces: workspaceRepository,
    workPaths,
    dataDir: paths.dataDir,
    events: workbenchEvents,
    onProjectChoicesChanged: () => workbenchEvents.publish({ type: 'coordinator-project.changed' }),
  });
  // Codex 会话由 Multivac 管理的 app-server 创建，终端里的 Codex 按会话 ID 以 --remote 接入。
  const terminals = new TerminalService(store.terminals, id => projectService.getProject(id), workbenchEvents, nativeTerminalProcess, nativeCodexThreads(),
    join(realpathSync.native(workPaths.workRoot), 'terminals'), nativeClaudeActivity, nativeAntigravityActivity);
  // 项目资料：新建与复制进来的文件放在工作文件根目录的 project-resources/ 下，移除时移到废纸篓。
  const projectResources = new ProjectResourceService({ resources: store.projectResources, projects: projectService, workPaths, trash });
  /** 会话所属的项目：任务执行会话取执行或任务记录上的项目，工作会话取所在工作区的项目。 */
  const sessionProjectId = (sessionId: string): string | null => {
    const run = store.taskRuns.bySession(sessionId);
    if (run) return run.projectId ?? tasks.get(run.taskId).projectId ?? null;
    const record = sessionRegistry.get(sessionId);
    return record ? store.workspaces.get(record.workspaceId)?.project?.projectId ?? null : null;
  };
  const workspaceSessionService = new WorkspaceSessionService({
    assertExternalToolsStopped: id => { if (!mcp.stopped(id)) throw new WorkspaceSessionServiceError('COMMAND_STATE_MISMATCH', '请先在 MCP 管理页断开本会话的服务连接，再归档或归入项目。'); },
    validateFileQuote: (quote) => sessionFiles.validateQuote(quote),
    repository: sessionRegistry,
    workingDirectories,
    workspaces: workspaceRepository,
    sceneRepository: store.workspaceScenes,
    pageStateRepository: runtimeDependencies.pageStateRepository,
    runtimes: sessionRuntimes,
    tempRetentionDays: () => preferencesService.tempRetentionDays(),
    recentDays: () => preferencesService.get().recentDays ?? DEFAULT_RECENT_DAYS,
    taskForSession: (id) => store.taskRuns.bySession(id)?.taskId ?? null,
    tasksForSessions: (ids) => store.taskRuns.taskIdsBySessions(ids),
    events: workbenchEvents,
    reset: {
      storage: sessionRegistry,
      managed: id => Boolean(store.schedules.bySession(id) || store.subagents.bySession(id)),
      prepare: async (id, directory, model) => {
        const session = new AssistantSessionService({
          ...runtimeDependencies, assistantSessionId: id, kind: 'work', sessionDir: paths.workSessionDir,
          creationPurpose: 'reset-preparation', runtimeConfig: workConfig, initialModel: model, resolveWorkingDirectory: () => directory,
          resolveNewSessionRuntimeConfig: createNewSessionRuntimeConfigResolver(modelSettingsService, workConfig, model),
        });
        try { await session.initialize(); } finally { adapter.disposeSession(id); }
      },
      finalize: async (id, model, agentId) => {
        const runtime = sessionRuntimes.get(id);
        if (!runtime) throw new WorkspaceSessionServiceError('COMMAND_STATE_MISMATCH', '原会话已关闭，请刷新。');
        const confirmModel = await runtime.selection.prepareForSend();
        const actual = adapter.readModelSelection(id);
        if (!actual.ok || !actual.value.durable || !sameSessionModelConfig(model, actual.value.model) ||
            actual.value.model.thinkingLevel !== model.thinkingLevel) {
          throw new WorkspaceSessionServiceError('COMMAND_STATE_MISMATCH', '会话模型或推理等级已变化，请刷新后重试。');
        }
        let revision: number | undefined;
        if (agentId) {
          try {
            const execution = await resolveWorkSessionAgent({ agentId, agents, settings: modelSettingsService, base: workConfig,
              conventions: { projectConstraints: '', agentsFile: null } });
            revision = execution.executor.revision;
          } catch (error) {
            throw new WorkspaceSessionServiceError('ASSISTANT_SESSION_UNAVAILABLE', `常驻智能体当前不可用：${error instanceof Error ? error.message : '请重新选择。'}`);
          }
        }
        await stopBackgroundProcesses(id, `reset-stop:${crypto.randomUUID()}`);
        return () => {
          try { confirmModel(); } catch {
            throw new WorkspaceSessionServiceError('COMMAND_STATE_MISMATCH', '模型配置或认证已变化，请核对后重试。');
          }
          if (agentId && store.agents.get(agentId)?.revision !== revision) throw new WorkspaceSessionServiceError('COMMAND_STATE_MISMATCH', '常驻智能体已变化，请重新核对。');
          if (managedProcesses.hasUnfinished({ sessionId: id })) throw new WorkspaceSessionServiceError('COMMAND_STATE_MISMATCH', '会话进程清理结果尚未确认。');
        };
      },
    },
    readSessionModel: (record) => sessionRuntimes.acquire(record).selection.snapshotForChild(),
    readSessionHistory: async (record) => {
      await sessionRuntimes.acquire(record).initialize();
      const snapshot = adapter.readActiveBranch(record.sessionId);
      if (!snapshot.ok) throw new Error(snapshot.error.message);
      return { runtimeSessionId: snapshot.value.runtimeSessionId, messages: snapshot.value.messages,
        hasContext: snapshot.value.hasContext ?? store.contextCompactions.latest(record.sessionId)?.operation.commitState === 'committed' };
    },
  });
  // 临时目录的到期清理只在服务运行时进行：启动时补做一次到期检查，之后定时检查；
  const sessionFiles: SessionFilesService = new SessionFilesService(workspaceSessionService, paths.dataDir);
  images.files = new SessionFilesService({ get: (id) => {
    const record = workspaceSessionService.resolve(id);
    return { archivedAt: record.archivedAt, title: record.title ?? 'Multivac', workingDirectory: workingDirectories.resolveForRuntime(id) };
  } }, paths.dataDir);
  // 修改保留时长后按新时长立即检查一次。Multivac 工作目录与项目目录永不清理。
  const tempDirectoryCleaner = new TempDirectoryCleaner({
    workspaces: workspaceRepository,
    plans: cleanupPlans,
    registry: sessionRegistry,
    removal: tempDirectoryRemoval,
    paths: workPaths,
    trash,
    retentionDays: () => preferencesService.tempRetentionDays(),
  });
  tempDirectoryCleaner.start();
  const unsubscribePreferenceChanges = preferencesService.onChanged((preferences) => {
    executionDiagnostics.setEnabled(preferences.executionDiagnosticsEnabled!);
    tempDirectoryCleaner.sweepSafely();
    workbenchEvents.publish({ type: 'preferences.changed', preferences });
  });
  const unsubscribeModelLifecycle = subscribeModelSelectionLifecycle(eventStream, workbenchEvents);
  const unsubscribeProgress = eventStream.subscribe(event => sessionProgress.observe(event));
  const progressBackfill = new AbortController();
  // 升级时从旧会话的可见历史补齐提示。逐会话让出事件循环，不启动运行时或模型请求。
  void (async () => {
    await nextTick(undefined, { ref: false });
    if (progressBackfill.signal.aborted) return;
    const sessions = sessionRegistry.list(null, 'work').filter(record =>
      !record.progressHint && record.lastActivityAt !== record.createdAt && !store.taskRuns.bySession(record.sessionId));
    for (const record of sessions) {
      await nextTick(undefined, { ref: false });
      if (progressBackfill.signal.aborted) return;
      try {
        const current = sessionRegistry.get(record.sessionId);
        if (!current || current.archivedAt || current.progressHint) continue;
        const messages = sessionTranscripts.readMessages(record.sessionId);
        const user = messages.findLastIndex(message => message.role === 'user');
        if (user < 0) continue;
        // 旧会话补齐取用户本轮目标而非助手回复原文，避免把长回复直接当作说明。
        const hint = sessionProgressLine(messages[user]!.text);
        if (hint && sessionRegistry.seedProgress(record.sessionId, hint)) publishSessionProgress(record.sessionId);
      } catch { /* 历史暂不可读时保留空提示。 */ }
    }
  })().catch(() => {});
  const unsubscribeActivity = eventStream.subscribe((event) => {
    const terminal = ['assistant.run.succeeded', 'assistant.run.failed', 'assistant.run.cancelled', 'assistant.command.reconciled'].includes(event.type);
    if (!terminal && !['assistant.command.handed_to_pi', 'assistant.turn.started', 'assistant.turn.ended', 'assistant.tool.ended'].includes(event.type)) return;
    const record = sessionRegistry.get(event.assistantSessionId);
    if (!record || record.kind !== 'work' || !record.workingDirectory) return;
    if (terminal && record.navigationRun?.cursor !== Number(event.cursor)) return;
    if (record.host?.kind === 'note') { notesService.changed(record.host.noteId); return; }
    if (record.host?.kind === 'reading') { workbenchEvents.publish({ type: 'reading.changed', bookId: record.host.bookId }); return; }
    workspaceSessionService.publishActivity(record);
  });
  const sessionAccess = {
    resolveSession: (sessionId: string) => workspaceSessionService.resolve(sessionId),
    acquireRuntime: (record: Parameters<typeof sessionRuntimes.acquire>[0]) => sessionRuntimes.acquire(record),
    adapter,
  };
  // Multivac 侧栏的上下文：工作区正在看的会话，或设置 · 项目页选中的项目。
  const resolveCoordinatorContext = createSessionContextResolver({
    ownerSessionId: GLOBAL_ASSISTANT_SESSION_ID,
    ...sessionAccess,
    resolveProject: (projectId) => projectService.getProject(projectId),
    resolveTask: (taskId) => tasks.get(taskId),
    resolveBook: reference => readingService.focusedBookContext(reference),
  });
  // 跨会话引用：任一会话都可以引用工作区中其他会话已落入可读历史的消息。
  const resolveQuoteSource = createQuoteSourceResolver(sessionAccess);
  const resolveSession = (sessionId: string) => {
    store.noteCodec.assertSession(sessionId);
    if (stoppingProtected.has(sessionId)) throw new NotesError('讨论正在停止，请稍后重试。', 409);
    const record = workspaceSessionService.resolve(sessionId);
    const runtime = sessionRuntimes.acquire(record);
    return { service: runtime.session, commandService: runtime.commands, selectionService: runtime.selection,
      ...(!record.host && !store.taskRuns.bySession(sessionId) ? { contextService: runtime.context } : {}) };
  };
  const ready = Promise.all([modelSettingsService.initialize(), webSettingsStore])
    .then(() => service.initialize())
    .then(() => commandService.reconcileOnStartup())
    .catch((error: unknown) => {
      // 未绑定且默认失效时仍发布管理接口；修复后首次成功初始化会安装事件投影。
      if (!(error instanceof AssistantSessionServiceError &&
        ['DEFAULT_MODEL_UNAVAILABLE', 'ASSISTANT_SESSION_UNAVAILABLE', 'ASSISTANT_SESSION_RECOVERY_FAILED', 'ASSISTANT_SESSION_BINDING_MISMATCH'].includes(error.code))) throw error;
    });
  // 任务接口与内部工具只识别任务错误；智能体校验失败按原错误码转成任务错误返回。
  const toTaskError = (error: unknown): never => {
    if (error instanceof AgentServiceError) throw new TaskServiceError(error.code, error.message);
    throw error;
  };
  const tasks: TaskService = new TaskService({ attachmentInputs: { list: id => taskAttachments.list({ taskId: id }), claim: (draftId, taskId, sessionId) => taskAttachments.claim(draftId, taskId, sessionId), preview: (draftId, sessionId) => sessionId ? taskAttachments.sentDraft(sessionId, draftId).attachments : taskAttachments.list({ draftId }) }, validateSkill: (ref,projectId) => {
    const record=skills.repository.get(ref.skillId);skills.repository.version(ref.skillId,ref.version);
    const available=skills.availability({...record,version:ref.version},{sessionId:null,projectId,host:'task',tools:['read','write','edit','bash',...WORK_SESSION_TASK_TOOLS.map(t=>t.name),...TASK_EXECUTION_TOOLS.map(t=>t.name)]});
    if(!available.available)throw new Error(available.reasons.join('；'));
  }, facts: store.taskFacts,
  // 任务事实提交后的必需业务协作；协作者在下方装配，闭包在提交时才引用它们。
  afterCommit: (task) => {
    humanRequests.afterTaskCommit(task);
    artifacts.afterTaskCommit(task);
    taskScheduler.wake();
  }, requireProject: (id) => {
    if (!store.projects.get(id)) throw new TaskServiceError('NOT_FOUND', '项目不存在或已删除。');
  }, requireHistoricalProject: id => {
    if (!store.projects.history(id)) throw new TaskServiceError('NOT_FOUND', '项目不存在。');
  }, describeProject: (id) => projectService.getProject(id), events: workbenchEvents, defaultBudget: () => preferencesService.defaultTaskBudget(), defaultAgentId: () => preferencesService.defaultTaskAgentId(), requireAgent: (id): unknown => { try { return agents.requireExecutable(id); } catch (error) { return toTaskError(error); } } });
  const taskAttachments = new TaskAttachmentService(store.taskAttachments, join(paths.dataDir, 'task-inputs'), tasks, store.taskRuns, taskId => workbenchEvents.publish({ type: 'task-attachments.changed', taskId, origin: UNKNOWN_CHANGE_ORIGIN }), (sessionId, commandId) => {
    const command = commandRepository.get(commandId);
    return command?.assistantSessionId === sessionId && command.kind === 'send' && command.dispatchMode !== null && command.terminalOutcome !== 'rejected';
  });
  let pendingAttachmentCleanup: Promise<unknown> | null = null;
  const attachmentCleanup = () => {
    const operation = taskAttachments.cleanupExpired().catch(() => { console.error('会话附件清理失败，将在下次维护时重试。'); });
    pendingAttachmentCleanup = operation;
    void operation.finally(() => { if (pendingAttachmentCleanup === operation) pendingAttachmentCleanup = null; });
    return operation;
  };
  const initialAttachmentCleanup = attachmentCleanup();
  const attachmentMaintenance = setInterval(() => { void attachmentCleanup(); }, 60 * 60 * 1000);
  attachmentMaintenance.unref();
  const agents: AgentService = new AgentService({ repository: store.agents, preferences: preferencesService, modelSettings: modelSettingsService, events: workbenchEvents,
    executionPreview: (agent, snapshot) => previewWorkSessionAgent(agent, snapshot, workConfig.model),
    coordinatorTools: () => internalTools.specs.map((spec) => spec.name),
    usage: (id): string | null => store.subagents.unsettled().some(record => record.run.agent.agentId === id) ? '仍有未确认停止的子智能体引用此配置。' : tasks.list({ agentId: id, viewStatus: 'unfinished', limit: 1 }).total ? '仍有未完成的任务使用这个智能体，请先更换这些任务的智能体或等它们结束。' : null });
  const runs = new RunsService((activeOnly) => store.taskRuns.overview(activeOnly), Date.now, (activeOnly) => store.managedProcesses.counts(activeOnly));
  const managedProcesses = new ManagedProcessService(store.managedProcesses, join(paths.dataDir, 'managed-processes'), [paths.dataDir], { isolation: nativeTaskIsolation, supervisors: nodeProcessSupervisors }, () => {
    workbenchEvents.publish({ type: 'process.changed', origin: { windowId: null, commandId: null } });
  }, (boundary) => {
    taskScheduler.assertOwner();
    const run = store.taskRuns.get(boundary.runId);
    const task = tasks.get(boundary.taskId);
    if (!run || run.stopIntent || run.stopConfirmed || run.status !== 'running' || task.status !== 'running' || task.currentRunId !== run.runId || run.sessionId !== boundary.sessionId || run.directory?.path !== boundary.directory) throw new Error('任务执行边界已失效。');
  });
  function reconcileNativeLeases() {
    for (const run of store.taskRuns.active()) for (const marker of run.nativePendingIds ?? []) {
      if (marker.startsWith('subagent:')) {
        // 子运行已落盘但父标记未清理时，子运行不会再出现在 unsettled 查询中。
        const child = store.subagents.get(marker.slice('subagent:'.length));
        if (child) taskExecution.reconcileSubagentLease(child.run);
      }
      if (!marker.startsWith('bash-process:')) continue;
      const record = store.managedProcesses.get(marker.slice('bash-process:'.length));
      if (record) taskExecution.reconcileBashLease(record);
    }
  }
  function assertSessionProcessesStopped(id: string) {
    if (managedProcesses.hasUnfinished({ sessionId: id })) throw new TaskServiceError('TASK_CONFLICT', '会话进程清理结果尚未确认。');
  }
  const stopSessionProcesses = async (id: string, commandId: string) => {
    if (id !== GLOBAL_ASSISTANT_SESSION_ID) workspaceSessionService.resolve(id);
    if (store.taskRuns.bySession(id)) throw new TaskServiceError('INVALID_REQUEST', '任务会话请使用任务控制停止。');
    const runtime = sessionRuntimes.get(id);
    if (runtime?.commands.isRunning()) await runtime.commands.cancel({ commandId, assistantSessionId: id });
    await stopBackgroundProcesses(id, commandId);
  };
  const stopBackgroundProcesses = async (id: string, commandId: string) => {
    await mcp.cancelSession(id);
    await subagents.stopParent(id);
    await managedProcesses.stopSession(id, commandId);
  };
  const processObservation = setInterval(() => { void managedProcesses.observe().then(() => { subagents.reconcileStops(); reconcileNativeLeases(); taskScheduler.reconcileProcessExits(); }).catch(() => undefined); }, 2000);
  processObservation.unref();
  // 任务目录、Git 通道与只读 Git 不得触及的执行器内部目录；非 Pi 执行器只保护数据目录。
  const taskProtectedPaths = [...new Set([...adapter.protectedPaths, paths.dataDir])];
  const taskDirectories = new TaskWorkingDirectories(workPaths.workRoot, (id) => projectService.getProject(id), taskProtectedPaths);
  const taskExecution: TaskExecutionService = new TaskExecutionService({
    tasks, inputs: taskAttachments, runs: store.taskRuns, requests: store.humanRequests, events: eventStream,
    defaultBudget: () => preferencesService.defaultTaskBudget(),
    stopRequiredProcesses: async (id) => {
      const run = store.taskRuns.get(id);
      if (run) await subagents.stopParent(run.sessionId);
      return managedProcesses.stopRequired(id);
    },
    requiredProcessIds: id => store.managedProcesses.unfinished({ runId: id }, true).map(record => record.public.processId),
    requiredProcessesStopped: (id) => {
      const run = store.taskRuns.get(id);
      return !managedProcesses.hasUnfinished({ runId: id }, true) && (!run || mcp.stopped(run.sessionId) && !subagents.occupies(run.sessionId));
    },
    directoryOccupied: (directory) => managedProcesses.hasDirectoryLease(directory),
    confirmedStopped: (id) => !subagents.occupies(id) && adapter.capabilities.toolStopProof && adapter.taskToolsStopped(id) && !managedProcesses.hasUnfinished({ sessionId: id }, true) && taskGit.processesStopped(id) && mcp.stopped(id) && (!webAccess || webAccess.stopped(id)),
    prepare: (task, runId, signal, record) => taskDirectories.prepare(task, runId, signal, record),
    prepareDependencies: (task, directory, signal) => taskDirectories.prepareDependencies(task, directory, signal),
    describeDependencies: describeNodeDependencies,
    createSession: (input) => workspaceSessionService.createTaskSession(input),
    admitAgent: async (id) => { await agents.admit(id).catch(toTaskError); },
    agentRevision: (id) => agents.requireExecutable(id).revision,
    settleArtifacts: (taskId) => artifacts.settle(taskId),
    runtime: (id) => {
      const record = sessionRegistry.get(id);
      if (!record) throw new AssistantSessionServiceError('NOT_FOUND', '任务执行会话不存在。');
      if (store.taskRuns.bySession(id)?.executionMode !== 'workspace') throw new Error('旧任务运行保持原执行方式，须先核对停止，再显式继续创建新 Run。');
      return sessionRuntimes.acquire(record);
    },
  });
  const parentContextForSubagent = (id: string, sampledAt = Date.now()) => {
    const record = store.sessions.get(id);
    const commands = sessionRuntimes.get(id)?.commands;
    const commandId = commands?.currentPromptCommandId();
    if (!delegationAllowed(id) || !record?.workingDirectory || !commandId) throw new Error('当前宿主或执行轮次不能委派。');
    const run = store.taskRuns.bySession(id);
    if (!run && !commands?.currentPromptIsLocal()) throw new Error('交互会话委派仅限本机发起的轮次。');
    let budget;
    if (run) {
      taskExecution.nativeLease(id, 'check', 'subagent-admission', 0);
      budget = taskExecution.budget(run.rootTaskId ?? run.taskId, sampledAt);
    } else {
      const remaining = store.subagentBudget.remaining(id, commandId, 0, sampledAt);
      commands?.workBudget?.observe(commandId, remaining);
      budget = remaining;
    }
    return { commandId, taskId: run?.taskId ?? null, taskRunId: run?.runId ?? null, workingDirectory: record.workingDirectory, remainingMillis: budget.remainingMillis, remainingBytes: budget.remainingBytes };
  };
  mkdirSync(join(paths.workSessionDir, 'subagents'), { recursive: true });
  const { attachments: _subagentAttachments, images: _subagentImages, fileSources: _subagentFileSources, ...subagentDependencies } = runtimeDependencies;
  const subagentRuntimes: SubagentSessionRuntimes = new SubagentSessionRuntimes(subagentDependencies, join(paths.workSessionDir, 'subagents'),
    record => {
      const tools = new InternalToolService({ nativeSearch: nativeSearch('subagent'), tools: [...WORK_SESSION_TASK_TOOLS.filter(tool => tool.effect === 'query' && SUBAGENT_QUERY_TOOLS.has(tool.name)), ...webTools,
        ...(record.run.mode === 'execute' ? SUBAGENT_GIT_TOOLS : [])],
        services: { ...internalToolServices, subagentGit: { inspect: (...args) => subagentGit.inspect(...args), commit: (...args) => subagentGit.commit(...args) } },
        calls: store.subagentToolCalls, currentTurn: () => ({ commandId: `subagent-send:${record.run.id}`, windowId: null }) });
      return record.run.depth === 1 ? delegationTools(tools, record.run.sessionId) : tools;
    },
    record => {
      subagentScope(record);
      const { rootSessionId, rootCommandId } = rootIdentity(record.run);
      if (parentContextForSubagent(rootSessionId).commandId !== rootCommandId) throw new Error('父级原轮次已停止或变化。');
    });
  const publishSubagentChanged = (run: import('@multivac/contracts').SubagentRun) => {
    for (const parentSessionId of new Set([run.parentSessionId, rootIdentity(run).rootSessionId])) {
      workbenchEvents.publish({ type: 'subagent.changed', parentSessionId, taskId: run.taskId });
    }
  };
  const subagentTitles = new SubagentTitleSummarizer({
    repository: store.subagents,
    changed: publishSubagentChanged,
    resolveSummaryModel,
    ...(!options.coordinatorAdapter && harness.summarizeSubagentTitle ? { summarize: harness.summarizeSubagentTitle } : {}),
  });
  const subagents: SubagentExecution = new SubagentExecution(store.subagents, {
    parent: parentContextForSubagent, agent: id => agents.get(id), normalize: record => writeCoordinator.normalize(record),
    coordinatorTarget(input) {
      const projectId = input.projectId ?? coordinatorProject.associatedProject()?.projectId;
      if (!projectId) throw new Error('请先确认目标项目。');
      const project = projectService.getProject(projectId);
      const workingDirectory = workingDirectories.forProject(project);
      targetDirectories(projectId, workingDirectory);
      return { targetProject: { projectId, name: project.name }, workingDirectory,
        agentId: input.agentId ?? preferencesService.defaultTaskAgentId() ?? DEFAULT_AGENT_ID };
    },
    admit(record) {
      const { directories } = subagentScope(record);
      if (directories && record.run.writeScope.some(path => !directories.some(root => isPathWithin(realpathSync.native(root), path)))) throw new Error('writeScope 已超出项目目录。');
      writeCoordinator.admit(record);
    },
    async prepare(record) {
      if (record.run.taskId) taskExecution.nativeLease(rootIdentity(record.run).rootSessionId, 'starting', `subagent:${record.run.id}`, 0);
      const agent = record.run.agent, version = modelSettingsService.readVersion();
      const snapshot = await modelSettingsService.getSnapshot();
      if (agentModelState(agent, snapshot).status === 'review') throw new Error('委派模型当前不可用。');
      const model = await resolveTaskAgentModel(modelSettingsService, agent, workConfig.model.thinkingLevel) ?? (await resolveSubagentDefaults(modelSettingsService, workConfig)()).model;
      const executor = previewWorkSessionAgent(agent, snapshot, model);
      modelSettingsService.assertReadVersion(version);
      const { projectId, directories, workingDirectory } = subagentScope(record);
      const conventions = splitTaskConventions({ agentName: agent.name, instructions: agent.instructions,
        projectConstraints: projectId ? projectService.getProject(projectId).defaultConstraints : '',
        projectResources: directories && projectId ? projectResources.context(projectId) : '',
        agentsFile: readWorkingDirectoryAgentsFile(workingDirectory.path) });
      return { execution: { executor, model, instructions: conventions.dynamic }, config: { ...workConfig,
        systemPrompt: conventions.shared ? `${workConfig.systemPrompt}\n\n${conventions.shared}` : workConfig.systemPrompt,
        authorizedContext: [], model,
        subagent: { depth: record.run.depth ?? 1, mode: record.run.mode, writeScope: record.run.writeScope, ...(directories && { projectOnly: true }) } } };
    },
    runtime: record => subagentRuntimes.acquire(record),
    stopTools: (id, commandId) => managedProcesses.bash.stopExecution(id, commandId),
    stopped: id => {
      const busy = adapter.isBusy(id);
      if (!busy.ok) {
        // 任务子会话不在内存中不是停止证明，须另有旧服务退出与原生租约围栏。
        const child = store.subagents.bySession(id)?.run;
        if (child?.taskId) {
          const parent = child.taskRunId && store.taskRuns.get(child.taskRunId);
          if (!parent || parent.taskId !== child.taskId || !previousOwnerStopped(parent)) return false;
        }
      }
      return !subagentRuntimes.get(id)?.commands.isRunning() && (!busy.ok || !busy.value) &&
        (!busy.ok || adapter.capabilities.toolStopProof && adapter.taskToolsStopped(id)) && taskGit.processesStopped(id) && webAccess.stopped(id) &&
        !managedProcesses.hasUnfinished({ sessionId: id });
    },
    summary: id => { const snapshot = adapter.readActiveBranch(id); return snapshot.ok ? snapshot.value.messages.filter(m => m.role === 'assistant').at(-1)?.text ?? '未提供结论。' : '结论暂不可读。'; },
    charge(record, phase, _marker, bytes, ancestor) {
      const { rootSessionId, rootCommandId } = rootIdentity(record.run);
      const balance = store.accountSubagent(facts => {
        if (phase === 'starting') {
          const child = facts.subagents.get(record.run.id)!.run;
          assertLeaseRequest(activeSubagentBalance(child, Date.now() - Date.parse(child.createdAt)), '子级', bytes);
        }
        facts.subagents.save(record);
        if (ancestor && bytes) facts.subagents.save(ancestor);
        if (record.run.taskId) {
          const parentPhase = phase === 'starting' ? 'subagent-starting' : phase === 'check' ? 'check' : 'progress';
          return taskExecution.nativeLeaseWithin(facts.tasks, rootSessionId, parentPhase, `subagent:${record.run.id}`, bytes);
        }
        if (phase !== 'settled' && sessionRuntimes.get(rootSessionId)?.commands.currentPromptCommandId() !== rootCommandId) throw new ExecutionLeaseError('parent-ended', '父级轮次已结束，请重新发起委派。');
        if (phase === 'starting') assertLeaseRequest(facts.budget.remaining(rootSessionId, rootCommandId), '父级', bytes);
        return facts.budget.remaining(rootSessionId, rootCommandId, bytes);
      });
      if (!record.run.taskId) sessionRuntimes.get(rootSessionId)?.commands.workBudget?.observe(rootCommandId, balance);
      return balance;
    },
    release: id => {
      const record = store.subagents.bySession(id)!;
      taskExecution.reconcileSubagentLease(record.run);
      subagentRuntimes.release(id);
    },
    changed: run => {
      subagentTitles.observe(run);
      publishSubagentChanged(run);
    },
  });
  subagents.recover();
  function delegationAllowed(id: string): boolean {
    const child = store.subagents.bySession(id)?.run;
    if (child && child.depth !== 1) return false;
    const root = child?.parentSessionId ?? id;
    const record = store.sessions.get(root);
    return !!record && !record.host && !record.archivedAt && !store.schedules.bySession(root);
  }
  function delegationTools(base: import('../modules/sessions/coordinator-adapter.js').CoordinatorInternalTools, id: string) {
    return new SubagentDelegationTools(base, () => subagents, () => store.agents.list(), () => delegationAllowed(id), writeCoordinator, id === GLOBAL_ASSISTANT_SESSION_ID);
  }
  // 委派工具与候选写进会话创建时的工具说明，之后不再变化；候选变化后释放这些会话的运行时，
  // 运行中的等本轮结束再释放，下次发送按新配置重建。
  const delegationCandidates = () => JSON.stringify(store.agents.list()
    .filter(agent => agent.delegable && !agent.fixed && agent.description.trim())
    .map(agent => [agent.agentId, agent.name, agent.description, agent.modelProfileId ?? null]));
  let lastDelegationCandidates = delegationCandidates();
  const refreshDelegation = (sessionId: string) => {
    const runtime = sessionRuntimes.get(sessionId);
    if (!runtime) return;
    if (runtime === coordinator) { coordinator.invalidateTools(); return; }
    if (!runtime.isRunning()) { sessionRuntimes.release(sessionId); return; }
    const timer = setTimeout(() => { stopChecks.delete(timer); refreshDelegation(sessionId); }, 1000); timer.unref(); stopChecks.add(timer);
  };
  const unsubscribeDelegationCandidates = workbenchEvents.subscribe(event => {
    if (event.type !== 'agent.changed') return;
    const current = delegationCandidates();
    if (current === lastDelegationCandidates) return;
    lastDelegationCandidates = current;
    for (const sessionId of sessionRuntimes.sessionIds()) if (delegationAllowed(sessionId)) refreshDelegation(sessionId);
  });
  const unsubscribeSubagentEvents = eventStream.subscribe(event => {
    subagents.event(event);
    if (event.commandId && (event.type === 'assistant.message.delta' || event.type === 'assistant.thinking.delta')) {
      sessionRuntimes.get(event.assistantSessionId)?.commands.workBudget?.charge(event.commandId, Buffer.byteLength(JSON.stringify(event.data)));
    }
  });
  const taskAttachmentReader = new TaskAttachmentReader(taskAttachments, {
    canSendMessageFiles: deviceSessions.canSendMessageFiles,
    context: id => {
      const record = sessionRegistry.get(id);
      if (deviceSessions.canSendMessageFiles(id)) return null;
      const run = store.taskRuns.bySession(id);
      if (!run || !record || record.kind !== 'work' || record.archivedAt || record.host || store.schedules.bySession(id)) throw new TaskServiceError('INVALID_REQUEST', '当前宿主不能读取任务附件。');
      taskScheduler.assertOwner();
      const task = tasks.get(run.taskId);
      if (run.executionMode !== 'workspace' || run.ownerId !== taskExecution.ownerId || run.stopIntent || run.stopConfirmed || run.status !== 'running' || task.status !== 'running' || task.currentRunId !== run.runId) throw new TaskServiceError('INVALID_REQUEST', '当前任务执行或输入快照已失效。');
      return run;
    },
    supportsImages: id => adapter.capabilities.imageInput && adapter.supportsImageInput(id),
    lease: (id, phase, marker, bytes) => store.subagents.bySession(id) ? subagents.lease(id, phase, marker, bytes) : store.taskRuns.bySession(id) ? taskExecution.nativeLease(id, phase, marker, bytes) : 16 * 1024 * 1024,
  });
  adapter.bindTaskLease((id, phase, marker, bytes) => store.subagents.bySession(id) ? subagents.lease(id, phase, marker, bytes) : store.schedules.bySession(id) ? scheduleAgent.lease(id, phase, marker, bytes) : taskExecution.nativeLease(id, phase, marker, bytes), id => {
    const run = store.taskRuns.bySession(id);
    return run ? run.executionMode ?? 'native-isolated' : store.schedules.bySession(id) || store.subagents.bySession(id) ? 'workspace' : null;
  });
  const taskScheduler = new TaskScheduler(tasks, taskExecution, store.taskRuns, store.taskRuntime);
  const taskGit: TaskGitService = new TaskGitService({
    workRoot: workPaths.workRoot,
    globalConfigEnvironment: environment,
    protectedPaths: taskProtectedPaths,
    lease: (id, phase, marker, bytes) => taskExecution.nativeLease(id, phase, marker, bytes),
    source: (id) => {
      taskScheduler.assertOwner();
      const run = store.taskRuns.bySession(id);
      if (!run?.directory || !run.projectId || run.directory.kind !== 'worktree') throw new TaskServiceError('INVALID_REQUEST', '当前任务没有可用的 Git worktree。');
      const task = tasks.get(run.taskId);
      if (run.stopIntent || run.stopConfirmed || run.status !== 'running' || task.status !== 'running' || task.currentRunId !== run.runId) throw new TaskServiceError('INVALID_REQUEST', '任务执行已停止或边界已变化，未执行 Git 操作。');
      const sourceDirectory = projectService.getProject(run.projectId).directories[0]?.path;
      if (!sourceDirectory) throw new TaskServiceError('INVALID_REQUEST', '任务来源项目目录不可用。');
      return { runId: run.runId, directory: run.directory.path, sourceDirectory };
    },
  });
  const subagentGit: SubagentGitService = new SubagentGitService(store.subagents, taskGit.channel, writeCoordinator, taskProtectedPaths,
    (id, phase, marker, bytes) => subagents.lease(id, phase, marker, bytes),
    id => managedProcesses.hasSuccessfulExit(id), subagentScope);
  type WebKind = 'session' | 'task' | 'schedule' | 'subagent';
  function webKind(id: string): WebKind {
    return store.subagents.bySession(id) ? 'subagent' : store.taskRuns.bySession(id) ? 'task' : store.schedules.bySession(id) ? 'schedule' : 'session';
  }
  const webBudget: WebAccessHost = {
    lease(id, phase, marker, bytes) {
      switch (webKind(id)) {
        case 'subagent': return subagents.lease(id, phase, marker, bytes);
        case 'task': return taskExecution.nativeLease(id, phase, marker, bytes);
        case 'schedule': return scheduleAgent.lease(id, phase, marker, bytes);
        case 'session': return 512 * 1024;
      }
    },
    remainingMillis(id) {
      if (store.subagents.bySession(id)) return subagents.remainingMillis(id);
      const run = store.taskRuns.bySession(id);
      if (run) return taskExecution.budget(run.rootTaskId ?? run.taskId).remainingMillis;
      if (store.schedules.bySession(id)) return scheduleAgent.remainingMillis(id);
      const commands = sessionRuntimes.get(id)?.commands;
      const commandId = commands?.currentPromptCommandId();
      return commands?.workBudget && commandId ? store.subagentBudget.remaining(id, commandId).remainingMillis : Infinity;
    },
  };
  function nativeSearch(kind: WebKind): NativeSearchHost {
    return {
      flags: () => webSettings.get(),
      acquire: (sessionId, marker, parent) => webAccess.acquireNative(sessionId, marker, parent, {
        ...webBudget,
        lease(id, phase, request, bytes) {
          if (webKind(id) !== kind) throw new Error('原生搜索宿主身份不匹配。');
          return webBudget.lease(id, phase, request, bytes);
        },
      }),
    };
  }
  const webAccess = new WebAccessService(() => webSettings.resolve(), webBudget);
  const gitRead = new GitReadService({
    channel: taskGit.channel,
    lease: (id, phase, marker, bytes) => store.subagents.bySession(id) ? subagents.lease(id, phase, marker, bytes) : store.taskRuns.bySession(id) ? taskExecution.nativeLease(id, phase, marker, bytes) : store.schedules.bySession(id) ? scheduleAgent.lease(id, phase, marker, bytes) : 1024 * 1024,
    boundary: async (id) => {
      const child = store.subagents.bySession(id);
      if (child) {
        const { workingDirectory } = subagentScope(child);
        return { ...await workingGitBoundary(workingDirectory.path, taskProtectedPaths), identity: child.run.id };
      }
      if (store.taskRuns.bySession(id)) return taskGit.readBoundary(id);
      const record = sessionRegistry.get(id);
      if (!record || record.kind !== 'work' || record.archivedAt || record.host || !record.workingDirectory) throw new TaskServiceError('INVALID_REQUEST', '当前没有可读取 Git 仓库的工作会话。');
      const boundary = await workingGitBoundary(record.workingDirectory.path, taskProtectedPaths);
      return { ...boundary, identity: `${id}:${record.workingDirectory.kind}:${record.workingDirectory.path}` };
    },
  });
  const humanRequests: HumanRequestService = new HumanRequestService({ tasks, runs: store.taskRuns, requests: store.humanRequests, execution: taskExecution, events: workbenchEvents, assistantEvents: eventStream, authorization: toolAuthorization,
    reviewArtifact: (request, input) => artifacts.prepareReview(request, input) });
  const artifacts: ArtifactService = new ArtifactService(tasks, store.taskRuns, store.artifacts, humanRequests, join(paths.dataDir, 'artifacts'), taskAttachments);
  const unsubscribeInbox = eventStream.subscribe((event) => {
    if ((event.type === 'assistant.authorization.requested' || event.type === 'assistant.authorization.resolved') && humanAuthorization(event.data.request)) workbenchEvents.publish({ type: 'inbox.changed', id: `authorization:${event.data.request.requestId}`, origin: { windowId: null, commandId: null } });
  });
  // 任务执行、人工请求、成果核对都已接好：先补齐恢复请求与成果核对，再取得调度权并核对上次留下的运行。
  humanRequests.recover();
  artifacts.recover();
  // MCP 复用公共内部工具与任务执行租约；宿主事实不从页面、模型或工具注解取得。
  let vaultPromise: ReturnType<typeof harness.createMcpCredentialVault> | undefined;
  const vault = () => vaultPromise ??= harness.createMcpCredentialVault();
  const mcpAccounts = new McpAccountService(store.mcp, {
    instanceId: instance.instanceId, read: async ref => (await vault()).read(ref), modify: async (ref, operation) => (await vault()).modify(ref, operation),
  }, {
    authorize: async url => { const target = new URL(url); if (target.protocol !== 'https:' || target.username || target.password) throw new McpError('rule-denied', 'OAuth 需要用户指定的 HTTPS 端点。'); },
    request: (...args) => fetch(...args),
  }, `http://127.0.0.1:${instance.port}/api/mcp/oauth/callback`);
  const mcpHost: McpExecutionHost = {
    context: (sessionId, commandId, phase) => {
      const record = sessionRegistry.get(sessionId), run = store.taskRuns.bySession(sessionId);
      if (!record || record.archivedAt || record.host) throw new McpError('rule-denied', '当前会话宿主不提供 MCP。');
      const command = commandId ? commandRepository.get(commandId) : undefined;
      if (commandId && (!command || command.assistantSessionId !== sessionId || command.status === 'terminal')) throw new McpError('identity-changed', 'MCP 本轮发送已结束或身份不适用。');
      if (run) {
        taskScheduler.assertOwner();
        const task = tasks.get(run.taskId);
        // 模型准入前可为本次已接收命令固定候选；实际工具调用仍只接受运行中的任务。
        const preparing = phase === 'prepare' && task.status === 'queued'
          && commandId === run.commandId && command?.status === 'accepted';
        if (run.executionMode !== 'workspace' || run.stopIntent || run.stopConfirmed || run.status !== 'running'
          || task.status !== 'running' && !preparing || task.currentRunId !== run.runId)
          throw new McpError('rule-denied', 'MCP 任务执行已停止或需要恢复核对。');
      }
      if (store.schedules.bySession(sessionId)) scheduleAgent.lease(sessionId, 'check', 'mcp-context', 0);
      const directory = record.workingDirectory ? realpathSync(record.workingDirectory.path) : null;
      if (!directory || taskProtectedPaths.some(path => runtimePathsOverlap(path, directory)) || run?.directory && realpathSync(run.directory.path) !== directory)
        throw new McpError('rule-denied', 'MCP 工作目录缺失、进入内部保护范围或不匹配当前运行。');
      const host = record.kind === 'coordinator' ? 'coordinator' : run ? 'task' : 'work';
      return { sessionId, projectId: run ? run.projectId : record.kind === 'work' ? workspaceRepository.get(record.workspaceId)?.project?.projectId ?? null : null,
        agentId: host === 'coordinator' ? COORDINATOR_AGENT_ID : run?.agentId ?? command?.agentExecution?.executor.agentId ?? DEFAULT_AGENT_ID,
        taskId: run?.taskId ?? null, runId: run?.runId ?? null, host, accountId: null, transportAllowed: false,
        workingDirectory: directory };
    },
    transport: (service, context) => {
      if (service.transport.kind === 'legacy-sse') return false;
      // 各执行宿主使用同一传输准入；服务、账号、范围与逐次许可仍独立核对。
      if (service.transport.kind === 'stdio') return hasProcessHost()
        && (service.transport.cwd === null || service.transport.cwd === context.workingDirectory);
      const url = new URL(service.transport.url);
      return url.protocol === 'https:' || url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    },
    lease: (id, phase, marker, bytes) => store.subagents.bySession(id) ? subagents.lease(id, phase, marker, bytes) : store.taskRuns.bySession(id) ? taskExecution.nativeLease(id, phase, marker, bytes) : store.schedules.bySession(id) ? scheduleAgent.lease(id, phase, marker, bytes) : 2_000_000,
    redactor: async (id, revision) => {
      const credentials = await mcpAccounts.credentials(id, revision);
      const secrets = [...Object.values(credentials.environment), ...Object.values(credentials.headers).flatMap(value => [value, value.replace(/^Bearer /u, '')])]
        .filter(Boolean).flatMap(value => [value, JSON.stringify(value).slice(1, -1)]).sort((a, b) => b.length - a.length);
      return text => { for (const secret of secrets) text = text.replaceAll(secret, '[凭据已隐藏]'); return text; };
    },
  };
  const mcpConnections = new McpConnections(store.mcp, harness.createMcpWires(mcpHost, mcpAccounts, taskProtectedPaths, store.mcp));
  const mcp = new McpExecutionService(store.mcp, mcpConnections, mcpHost, id => workbenchEvents.publish({ type: 'inbox.changed', id: `mcp:${id}`, origin: { windowId: null, commandId: null } }), undefined, serviceId => workbenchEvents.publish({ type: 'mcp.changed', serviceId }));
  mcp.recover();
  taskScheduler.start();
  const mcpResources = new McpResourceService(store.mcp, mcpConnections, mcpHost);
  const mcpManagement = new McpManagementService(store.mcp, mcpAccounts, mcp, mcpHost, { validate(target, readOnly = false) {
    try {
      if (target.kind === 'project') projectService.getProject(target.projectId);
      else if (target.kind === 'agent') agents.get(target.agentId);
      else if (target.kind === 'session') { const record = sessionRegistry.get(target.sessionId); if (!record || record.host || record.archivedAt && !readOnly) throw new Error(); }
    } catch { throw new McpError('rule-denied', 'MCP 规则归属不存在、已归档或当前宿主不可管理。'); }
  }, agentName(id) { try { return agents.get(id).name; } catch { return null; } } }, serviceId => workbenchEvents.publish({ type: 'mcp.changed', serviceId }));
  const unsubscribeMcp = eventStream.subscribe(event => {
    if (event.type === 'assistant.run.succeeded' && !store.taskRuns.bySession(event.assistantSessionId)) mcp.finishTurn(event.assistantSessionId);
    else if (['assistant.run.succeeded', 'assistant.run.failed', 'assistant.run.cancelled'].includes(event.type)) void mcp.cancelSession(event.assistantSessionId).catch(() => {});
  });
  // 来源名称与工作台 Inbox 的展示规则一致，供读不到任务和会话列表的远程入口使用。
  const describeInboxSource = ({ taskId, sessionId }: { taskId: string | null; sessionId: string | null }) => {
    let task = null; try { task = taskId ? tasks.get(taskId) : null; } catch {}
    const session = sessionId ? store.sessions.get(sessionId) : undefined;
    const workspaceProjectId = session ? store.workspaces.historicalProjectId(session.workspaceId) : undefined;
    const projectId = task ? task.projectId : workspaceProjectId;
    const project = (projectId ? store.projects.history(projectId)?.name : null) ?? (task?.projectId ? '来源项目' : session && workspaceProjectId === undefined ? '来源工作区' : '日常');
    const title = task?.title ?? (taskId ? '来源任务' : sessionId === GLOBAL_ASSISTANT_SESSION_ID ? '全局 Multivac' : session?.title ?? '工作会话');
    return `${project} / ${title}`;
  };
  const describeInboxSources = (sources: readonly { taskId: string | null; sessionId: string | null }[]): string[] => {
    const taskIds = sources.flatMap(source => source.taskId ? [source.taskId] : []);
    const sessionIds = sources.flatMap(source => source.sessionId ? [source.sessionId] : []);
    const taskMap = store.tasks.labelsWithProject(taskIds);
    const sessionMap = store.sessions.summaryBatch(sessionIds);
    const workspaceIds = [...new Set([...sessionMap.values()].map(session => session.workspaceId))];
    const workspaceProjects = store.workspaces.projectIdsByWorkspace(workspaceIds);
    const projectIds: string[] = [];
    for (const task of taskMap.values()) if (task.projectId) projectIds.push(task.projectId);
    for (const projectId of workspaceProjects.values()) if (projectId) projectIds.push(projectId);
    const projectNames = store.projects.names(projectIds);
    return sources.map(({ taskId, sessionId }) => {
      const task = taskId ? taskMap.get(taskId) : undefined;
      const session = sessionId ? sessionMap.get(sessionId) : undefined;
      const hasWorkspace = session ? workspaceProjects.has(session.workspaceId) : false;
      const workspaceProjectId = session ? workspaceProjects.get(session.workspaceId) ?? null : null;
      const projectId = task ? task.projectId : workspaceProjectId;
      const project = (projectId ? projectNames.get(projectId) ?? null : null) ?? (task?.projectId ? '来源项目' : session && !hasWorkspace ? '来源工作区' : '日常');
      const title = task?.title ?? (taskId ? '来源任务' : sessionId === GLOBAL_ASSISTANT_SESSION_ID ? '全局 Multivac' : session?.title ?? '工作会话');
      return `${project} / ${title}`;
    });
  };
  const scheduleChanged = (id: string) => workbenchEvents.publish({ type: 'schedules.changed', id, origin: UNKNOWN_CHANGE_ORIGIN });
  const scheduleInputRepository = new SqliteScheduleInputs(store.schedules.db);
  const scheduleInputs = new ScheduleInputService(scheduleInputRepository, store.schedules, id => {
    workbenchEvents.publish({ type: 'inbox.changed', id, origin: UNKNOWN_CHANGE_ORIGIN });
    const input = scheduleInputRepository.get(id);
    if (input) scheduleChanged(input.scheduleId);
  });
  scheduleInputs.recover();
  const inbox = new InboxService(humanRequests, toolAuthorization, store.inbox, workbenchEvents, store.reminders, mcp.authorizations, describeInboxSource, scheduleInputs, describeInboxSources);
  const scheduleNotifications = new SqliteScheduleNotifications(store.schedules.db, store.schedules);
  scheduleNotifications.migrate();
  const schedules = new ScheduleService(store.schedules, () => new Date(), scheduleChanged, draft => {
    if (draft.action.kind === 'agent' && !draft.action.projectId && draft.action.directory) throw new Error('无项目安排使用独立执行目录。');
    if (draft.action.kind === 'agent' && draft.action.projectId) projectService.getProject(draft.action.projectId);
  }, () => preferencesService.defaultTaskBudget());
  const reminders = new ReminderService(store.reminders, (id) => {
    if (id !== GLOBAL_ASSISTANT_SESSION_ID) workspaceSessionService.resolve(id);
  }, () => new Date(), store.schedules, scheduleChanged);
  const wechatNotifications = new WechatBindingService(store.notificationChannels, store.wechatBindings,
    new PrivateWechatStore(join(paths.dataDir, 'notification-secrets', 'wechat')));
  wechatNotifications.initialize();
  const notificationChannels = new NotificationChannelManagementService(store.notificationChannels, wechatNotifications, undefined, push);
  const notificationDelivery = new NotificationDeliveryService(store.notificationChannels, [new WechatNotificationAdapter(wechatNotifications), push.adapter]);
  const focusCycle = new FocusCycleService(store.focusCycle, () => inbox.deferredPendingIds(), workbenchEvents);
  focusCycle.initialize();
  notificationDelivery.start(workbenchEvents, () => inbox.pendingDeliveryKinds());
  const scheduleAgent: ScheduleAgentExecution = new ScheduleAgentExecution(store.schedules, {
    async prepare(item, sessionId) {
      const action = item.snapshot.action;
      if (action.kind !== 'agent') throw new Error('动作类型错误。');
      const project = action.projectId ? projectService.getProject(action.projectId) : null;
      const identity = { sessionId, title: item.snapshot.name, createdAt: new Date().toISOString() };
      let directory = workingDirectories.allocateForNewSession(project, identity);
      if (action.directory) {
        if (!project) throw new Error('无项目安排只能使用独立执行目录。');
        const real = realpathSync(action.directory);
        const mounted = project.directories.find(dir => isPathWithin(real, realpathSync(dir.path)));
        if (!mounted) throw new Error('计划目录不再属于当前项目范围。');
        directory = { kind: mounted.kind === 'managed' ? 'project-managed' : 'project-mounted', path: real };
      }
      const execution = await resolveWorkSessionAgent({ agentId: action.agentId, agents, settings: modelSettingsService, base: workConfig,
        conventions: { projectConstraints: project?.defaultConstraints ?? '', projectResources: project ? projectResources.context(project.projectId) : '', agentsFile: readWorkingDirectoryAgentsFile(directory.path) } });
      return { agentExecution: execution, workingDirectory: directory, workspaceId: project?.projectId ?? DEFAULT_WORKSPACE_ID,
        runtimeConfig: { ...workConfig, model: execution.model, systemPrompt: `${workConfig.systemPrompt}\n\n你在独立定时会话中执行本次用户指令。安排与触发不是 Task/TaskRun，不创建任务、不进入验收。不继承其他轮次上下文。需要用户回应或授权时使用 Inbox，不自行批准。结果只在当前会话与 Inbox 保存，不自动外发。\n${execution.instructions}` },
        tools: ['read','edit','write','bash', ...scheduleTools.specs.map(tool => tool.name)] };
    },
    createSession(item, snapshot) {
      if (snapshot.workspaceId !== DEFAULT_WORKSPACE_ID) projectService.getProject(snapshot.workspaceId);
      const sessionId = item.sessionId!;
      // 标题用可读的计划时间（如“11月18日 09:00”）；原始本地时间仍保存在运行记录中。
      const [, month, day, time] = /^\d{4}-(\d{2})-(\d{2})T(\d{2}:\d{2})/u.exec(item.localTime) ?? [];
      const when = item.source === 'manual' ? '手动' : month ? `${Number(month)}月${Number(day)}日 ${time}` : item.localTime;
      store.sessions.insertIfAbsent({ sessionId, title: `${item.snapshot.name} · ${when}`, kind: 'work', workspaceId: snapshot.workspaceId,
        createdAt: new Date().toISOString(), workingDirectory: snapshot.workingDirectory, initialModel: snapshot.agentExecution.model });
      workingDirectories.prepare(snapshot.workingDirectory);
      workbenchEvents.publish({ type: 'session.changed', origin: UNKNOWN_CHANGE_ORIGIN, change: 'created', session: workspaceSessionService.get(sessionId) });
    },
    runtime(id) { return sessionRuntimes.acquire(workspaceSessionService.resolve(id)); },
    async stopTools(id, commandId) { scheduleInputs.cancel(id); await Promise.all([managedProcesses.bash.stopExecution(id, commandId), mcp.cancelSession(id)]); },
    stopped(id) { return !sessionRuntimes.get(id)?.commands.isRunning() && adapter.capabilities.toolStopProof && adapter.taskToolsStopped(id) && taskGit.processesStopped(id) && mcp.stopped(id) && webAccess.stopped(id)
      && !managedProcesses.hasUnfinished({ sessionId: id }); },
    waiting(id) { return scheduleInputs.all().some(r => r.sessionId === id && r.status === 'pending') || toolAuthorization.all().some(r => r.sessionId === id && r.status === 'pending') || mcp.authorizations.all().some(r => r.identity.sessionId === id && r.status === 'pending'); },
    summary(id) { return sessionTranscripts.readMessages(id).filter(m => m.role === 'assistant').at(-1)?.text ?? '执行未提供摘要。'; },
    notify(item, text) { const n = scheduleNotifications.deliver(item, new Date().toISOString(), text); workbenchEvents.publish({ type: 'inbox.changed', id: n.id, origin: UNKNOWN_CHANGE_ORIGIN }); return n.id; },
    changed: scheduleChanged,
  });
  const unsubscribeScheduleEvents = eventStream.subscribe(event => scheduleAgent.event(event));
  const scheduleScheduler = new ScheduleScheduler(store.schedules, {
    async run(item, patch) {
      if (item.snapshot.action.kind === 'agent') return scheduleAgent.run(item, patch);
      const notification = scheduleNotifications.deliver(item, new Date().toISOString());
      workbenchEvents.publish({ type: 'inbox.changed', id: notification.id, origin: UNKNOWN_CHANGE_ORIGIN });
      return { status: 'succeeded', summary: 'Inbox 提醒已送达。', notificationId: notification.id };
    },
    async stop(item) { return item.snapshot.action.kind === 'agent' ? scheduleAgent.stop(item) : true; },
  }, scheduleChanged);
  scheduleScheduler.start();
  for (const occurrence of store.schedules.unsettled()) {
    if (occurrence.status !== 'reconcile' || occurrence.notificationId || occurrence.snapshot.action.kind !== 'agent') continue;
    const notification = scheduleNotifications.deliver(occurrence, new Date().toISOString(), `${occurrence.snapshot.name} · 待恢复核对\n${occurrence.reason}`);
    workbenchEvents.publish({ type: 'inbox.changed', id: notification.id, origin: UNKNOWN_CHANGE_ORIGIN });
  }
  const usageStatistics = new UsageStatisticsService(usage, id => id === GLOBAL_ASSISTANT_SESSION_ID ? 'Multivac' : store.sessions.title(id));
  const skills: SkillService = new SkillService(store.skills, new SkillPackages(join(paths.dataDir, 'skills'),parseSkillFrontmatter), workbenchEvents, id => projectService.getProject(id), {
    context: id => {
      const record = workspaceSessionService.resolve(id);
      if (record.host?.kind === 'note') throw new SkillError('笔记讨论不提供 Skill。', 403);
      const host = record.host?.kind === 'reading' ? 'reading' : store.taskRuns.bySession(id) ? 'task' : 'work';
      return { sessionId:id, projectId: record.kind === 'work' ? workspaceRepository.get(record.workspaceId)?.project?.projectId ?? null : null, host,
        tools: host === 'reading' ? [] : ['read','write','edit','bash', ...(record.kind === 'coordinator' ? MULTIVAC_INTERNAL_TOOLS : host === 'task' ? [...WORK_SESSION_TASK_TOOLS,...TASK_EXECUTION_TOOLS] : [...WORK_SESSION_TASK_TOOLS,...WORK_SESSION_TERMINAL_TOOLS]).map(t => t.name)] };
    },
    sessionLabel: id => {
      if (id === GLOBAL_ASSISTANT_SESSION_ID) return { title: 'Multivac 对话', available: true };
      const record = sessionRegistry.get(id);
      return record ? { title: record.title, available: record.archivedAt === null } : null;
    },
  });
  // 支持 Skill 的执行器按 Skill 服务装载；不支持的忽略。
  adapter.bindSkills(skills);
  // Fake E2E 控制只在显式开启时创建；所需对象此时都已装配完成。
  const testRequestHandler = environment.MULTIVAC_E2E_CONTROL === '1' && fakeHarness && adapter === fakeHarness.adapter
    ? createFakeAssistantTestRequestHandler({
        ...createE2eControls({
          focusCycle, terminals, store, tasks, taskExecution, managedProcesses, startManagedTaskProcess, subagents, agents, toolAuthorization, proposals,
          workspaceSessions: workspaceSessionService, projects: projectService, workingDirectories, tempDirectoryCleaner,
          preferences: preferencesService, modelAccess: modelAccessService, modelSettings: modelSettingsService,
          fakeAccessBackend: fakeHarness.accessBackend, failedFakePrompts: fakeHarness.failedPrompts,
          fakeModelSettingsState: fakeHarness.modelSettingsState,
        }),
        adapter: fakeHarness.adapter,
        createRecovery: (id) => humanRequests.create(id, 'recovery', '核对上次执行与保留的变更', `test-recovery:${id}`),
        eventRepository,
        eventStream,
        modelAccessService,
        fakeAccessBackend: fakeHarness.accessBackend,
        toolAuthorization,
        tempDirectoryCleaner,
        workspaceSessions: workspaceSessionService,
        restartProcess: () => process.exit(E2E_RESTART_EXIT_CODE),
      })
    : undefined;
  const subagentQueries = new SubagentQueries(
    store.subagents,
    store.bindings,
    adapter,
    id => store.sessions.title(id) ?? id,
    store.usage,
    ids => new Map([...store.sessions.summaryBatch(ids)].map(([id, info]) => [id, info.title])),
  );
  const dailySessions = new DailySessionLifecycle(store.daily, workspaceSessionService, id =>
    !workspaceSessionService.isRunning(id) && !images.hasPendingUploads(id) && !subagents.occupies(id)
    && !managedProcesses.hasUnfinished({ sessionId: id }) && webAccess.stopped(id) && mcp.stopped(id)
    && !toolAuthorization.list(id).some(request => request.status === 'pending' && Date.parse(request.expiresAt) > Date.now())
    && !proposals.list(id).some(proposal => proposal.status === 'pending' || proposal.status === 'executing'), workbenchEvents);
  dailySessions.reconcileSafely();
  // 忙碌时保留事项事务写下的待办，下一轮只核对仍待处理的关联会话。
  const dailySessionObservation = setInterval(() => dailySessions.reconcileSafely(), 2000);
  dailySessionObservation.unref();
  const analysisProjects = new AnalysisProjects(analysis, projectService, projectResources, taskGit.channel, taskProtectedPaths);
  const analysisSources = new AnalysisSources(analysis, analysisProjects, webAccess);
  const analysisNotes = new AnalysisNotes(analysis, input => {
    try { return notesService.create(input); }
    catch (error) { if (error instanceof NotesError) throw new AnalysisError(error.message, error.status); throw error; }
  });
  const analysisConfig = analysisSessionPolicy(workConfig);
  const defaultAnalysisConfig = createNewSessionRuntimeConfigResolver(modelSettingsService, analysisConfig);
  const analysisConversation = new AnalysisConversation({
    store: analysis, projects: analysisProjects, sources: analysisSources, notes: analysisNotes, adapter, web: webAccess,
    config: async profileId => profileId
      ? { ...analysisConfig, model: { thinkingLevel: analysisConfig.model.thinkingLevel, ...await modelSettingsService.getModelProfileRuntimeConfig(profileId) } }
      : defaultAnalysisConfig(),
    webEnabled: async () => { const settings = await webSettings.get(); return settings.enabled && settings.configured; },
    models: async () => (await modelSettingsService.getSnapshot()).profiles.map(profile => ({ id: profile.profileId, name: profile.displayName })),
  });
  const whiteboard = new WhiteboardService(store.whiteboard);
  const server = createMultivacHttpServer({
    whiteboard,
    terminals,
    schedules,
    notificationChannels,
    skills,
    webSettings,
    speech: new TranscriptionService(() => speechSettings.resolve()),
    speechSettings,
    usage: usageStatistics,
    subagentQueries,
    remoteAccess,
    deviceSessions,
    isRunMessageImage(sessionId, imageId, run) {
      try {
        const owner = store.taskRuns.bySession(sessionId);
        return owner?.sessionId === sessionId && owner.runId === run.runId && owner.taskId === run.taskId &&
          sessionTranscripts.hasMessageImage(sessionId, imageId);
      } catch { return false; }
    },
    mobileAccess,
    webRoot,
    reading: readingService,
    daily: store.daily,
    dailySessions,
    dailyImages,
    dailyPreview: new DailyPreview(async (instructions, text, signal, images) => {
      if (!harness.completeText) throw new Error('没有可用的模型执行器。');
      const { model } = await createNewSessionRuntimeConfigResolver(modelSettingsService, baseRuntimeConfig)();
      signal.throwIfAborted();
      return harness.completeText(model, instructions, text, signal, images);
    }, () => projectService.listProjects().projects),
    notes: notesService,
    analysis: createAnalysisRequestHandler(analysis, [analysisProjectRoutes(analysisProjects), analysisSourceRoutes(analysisSources, webSettings), analysisNoteRoutes(analysisNotes), analysisConversationRoutes(analysisConversation)], id => analysisConversation.assertCanRemove(id)),
    noteSecurity,
    noteAccess,
    noteEncryption,
    noteImages,
    noteAssistant,
    noteSuggestions,
    inbox,
    focusCycle,
    images,
    managedProcesses, runs, tasks, agents, taskAttachments, taskExecution, humanRequests, artifacts,
    stopSessionProcesses,
    service,
    commandService,
    eventRepository,
    eventStream,
    modelSettingsService,
    modelAccessService,
    selectionService,
    contextService: coordinator.context,
    coordinatorProject,
    workspaceSessionService,
    projectService,
    projectLifecycle: new ProjectLifecycle({
      store, sessions: workspaceSessionService, events: workbenchEvents,
      resourcesDirectory: id => projectResources.resourcesDirectory(id),
      unavailableDirectories: project => projectService.unavailableDirectories(project),
      occupied: id => workspaceSessionService.isCreating(id) || workspaceSessionService.isRunning(id) ||
        !!sessionRuntimes.get(id)?.operationPending || !mcp.stopped(id) || !webAccess.stopped(id),
      release: id => sessionRuntimes.release(id),
      publishTasks: (items, origin) => tasks.publishExecutionChildren(items, origin),
    }),
    archivedSession: id => {
      const record = sessionRegistry.get(id);
      if (!record?.archivedAt || record.host || record.kind !== 'work' || !record.workingDirectory) return;
      if (!store.sessions.archivedByProject(id) && store.workspaces.get(record.workspaceId)) return;
      const directory = record.workingDirectory;
      return new AssistantSessionService({ ...runtimeDependencies, assistantSessionId: id, kind: 'work',
        runtimeConfig: workConfig, sessionDir: paths.workSessionDir, resolveWorkingDirectory: () => directory,
        archived: true });
    },
    resolveSession,
    sessionGit: new SessionGitService({ channel: taskGit.channel, protectedPaths: taskProtectedPaths, files: sessionFiles,
      session: id => workspaceSessionService.get(id), managed: id => webKind(id) !== 'session' }),
    sessionFiles,
    projectResources,
    workbenchEvents,
    mcpManagement,
    mcpResources,
    toolAuthorization: {
      service: toolAuthorization,
      requireSession: (sessionId) => { workspaceSessionService.resolve(sessionId); },
    },
    proposals,
    preferences: {
      preferences: preferencesService,
      tempDirectoryUsage: () => tempDirectoryCleaner.usage(),
    },
    readCache: new ReadResponseCache({
      readVersion: () => store.readVersion(),
      hasProtectedNotes: () => store.noteCodec.hasProtectedNotes(),
      hasExpiringInbox: () => mcp.authorizations.all().some(request => request.status === 'pending'),
    }),
    ...(testRequestHandler ? { testRequestHandler } : {}),
  });

  const stopWhiteboardMaintenance = whiteboard.startMaintenance();
  return {
    subagents, subagentRuntimes,
    taskAttachments, terminals, managedProcesses, tasks, agents, taskExecution, taskScheduler, humanRequests, artifacts, inbox, reminders, schedules, mcp, mcpAccounts, mcpManagement, mcpResources,
    server,
    subagentQueries,
    modelAccessService,
    remoteAccess,
    paths,
    workPaths,
    ready: ready.then(async () => { await initialAttachmentCleanup; await managedProcesses.recover(); await mcpManagement.discoverReadyAccounts(); subagents.reconcileStops(); reconcileNativeLeases(); taskScheduler.reconcileProcessExits(); }),
    close() {
      stopWhiteboardMaintenance();
      for (const id of sessionRuntimes.sessionIds()) sessionRuntimes.get(id)?.commands.workBudget?.close();
      const subagentsStopped = Promise.all(store.subagents.unsettled().map(record => subagents.stop(record.run.id, '应用正在退出。')));
      const schedulesStopped = scheduleScheduler.close();
      remoteAccess.close();
      const notificationsStopped = Promise.allSettled([notificationDelivery.close(), wechatNotifications.close(), notificationChannels.close()])
        .then(() => push.close());
      images.dispose();
      noteImages.dispose();
      clearInterval(processObservation);
      clearInterval(dailySessionObservation);
      clearInterval(attachmentMaintenance);
      managedProcesses.stopObservation();
      artifacts.dispose();
      unsubscribeInbox();
      unsubscribeMcp();
      humanRequests.dispose();
      taskScheduler.stopScheduling();
      const terminalsStopped = terminals.close();
      const analysisStopped = analysisConversation.close();
      const webStopped = webAccess?.close() ?? Promise.resolve();
      const gitStopped = taskGit.dispose();
      const mcpStopped = mcp.close();
      taskExecution.beginClose();
      unsubscribeModelChanges();
      unsubscribeCredentials();
      unsubscribeModelLifecycle();
      unsubscribePreferenceChanges();
      unsubscribeActivity();
      unsubscribeProgress();
      progressBackfill.abort();
      sessionProgress.close();
      subagentTitles.close();
      tempDirectoryCleaner.stop();
      toolAuthorization.dispose();
      void modelAccessService.close();
      const finish = () => {
        taskExecution.dispose(); taskScheduler.dispose();
        unsubscribeDelegationCandidates(); coordinator.dispose(); sessionRuntimes.releaseAll(); subagentRuntimes.dispose(); unsubscribeSubagentEvents();
        eventStream.clear(); workbenchEvents.clear(); adapter.dispose();
        unsubscribeNoteLocks();
        for (const timer of stopChecks) clearTimeout(timer);
        noteSecurity.close();
        unsubscribeScheduleEvents();
        unsubscribeExecutionEvents(); unsubscribeTaskDiagnostics(); executionDiagnostics.close(); analysis.close(); store.close();
      };
      // 先收敛进程，再释放 Pi 和数据库；后台任务的原生工具也能提交真实退出与额度。
      const processesStopped = managedProcesses.activeCount ? managedProcesses.close() : Promise.resolve();
      return Promise.allSettled([terminalsStopped, gitStopped, processesStopped, mcpStopped, webStopped, analysisStopped, notificationsStopped, schedulesStopped, pendingAttachmentCleanup, subagentsStopped]).then(results => {
        // 无法核对终端停止时仍保留数据库和运行时，让迟到退出能够写回真实状态。
        if (results[0]?.status === 'rejected') throw results[0].reason;
        finish();
        const failed = results.find(result => result.status === 'rejected');
        if (failed?.status === 'rejected') throw failed.reason;
      });
    },
  };
}
