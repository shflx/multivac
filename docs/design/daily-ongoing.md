# 日常：现在在做什么，做完了什么

基线 `1d79b7ea`。下文服务端路径相对 `apps/server/src/`，界面相对 `apps/web/src/features/`，契约相对 `packages/contracts/src/`。行号指改前。

**决定：只存用户的事项阶段、归属和忽略决定，工作状态实时联查。** 日常不拥有执行、不维护另一份任务状态。今天顶部回答「手上有哪些事」，右栏用已有进展帮助回忆；二者都不把 AI 停下当作事情完成。

## 1. 事实与契约

`daily.ts:25–59,92–109` 继续由 TypeBox 定义、`Static` 推导。删除事项及模型输出的 `kind`、事项单值 `taskId/sessionId`；保留命令、消息等无关判别字段。基础事项只含可向手机返回的字段；桌面查询在外层组合工作投影，不把联查结果存回事项或命令回执。以下是契约与端口骨架（实现沿用现有 ID、时间和 revision 限制）：

```ts
import { Type, type Static } from 'typebox';
const id = Type.String({ minLength: 1, maxLength: 128 });
const ref = Type.Union([
  Type.Object({ type: Type.Literal('session'), sessionId: id }),
  Type.Object({ type: Type.Literal('terminal'), terminalId: id }),
  Type.Object({ type: Type.Literal('task'), taskId: id }),
]);
const phase = Type.Union([
  Type.Object({ state: Type.Literal('todo') }),
  Type.Object({ state: Type.Literal('doing') }),
  Type.Object({ state: Type.Literal('parked'), since: Type.String(),
    reason: Type.Optional(Type.String({ maxLength: 500 })) }),
]);
type Ref = Static<typeof ref>;
type Phase = Static<typeof phase>;
type ReadHints = readonly { sessionId: string; cursor: number }[];
type Work = { ref: Ref; title: string; progress: string | null;
  activityAt: string | null; running: boolean | null;
  attention: 'review' | 'view' | null; label: string };
declare function unassigned(zone: string, reads: ReadHints, offset: number,
  limit: number): { items: Work[]; total: number; nextOffset: number | null };
declare function activateMessagedItems(): number;
```

- `app_daily_item` 保留 `id/date/completed_at/position/data`；`data.phase` 是未完成阶段，完成时冻结供撤销，`completedAt != null` 优先于阶段。只用 `save` 一处同步索引列与 JSON。按 `completed_at,json_extract(data,'$.phase.state'),date,position,id` 和 `completed_at DESC,id` 建索引。初始 todo；只有首条消息、认领、建任务、继续推进。doing → parked 保存服务端时间和 trim 后非空原因；继续 → doing 清原因。认领进 parked 不展开；**主动转任务**是明确动手，转为 doing。编辑、仅打开、时间、重点、移出最后一个关联、任务状态均不推进。
- `app_daily_link(type,object_id,item_id,origin,linked_at)`：主键 **(type,object_id)**，`item_id` 外键级联并建索引，类型限三种，`origin=created|claimed` 由服务端填写。终端用 terminalId 而非重开即变的 instanceId。多态目标不设假外键。`app_daily_ignore(type,object_id,ignored_at)` 同样主键，只允许忽略未关联对象，永久排除；认领与忽略在同一写锁内互查，不能同时成立。移出不自动忽略。
- 保留 `app_daily_session_action`，改主键 `(item_id,session_id)`，保留 action、archived_at 和 pending 索引；移出同步删对应动作。删除事项级联链接和动作，不删目标。目标归档保留归属及历史跳转；关闭终端、软删任务、目标永久缺失保留历史链接，标不可打开，允许显式移出后再转任务。暂时读失败不清链接。已完成和已归档对象的链接同样占用唯一键。
- `app_daily_command` 仍是不可覆盖的命令账本，已记录变更，不另建事件表。只在提交后发布无载荷 `daily.changed`，重连补读事实。

**舍弃方案**：`DailyItem & {links:Ref[]; status:string}` 配 `save(item)` 会令多窗口争抢对象依赖扫描 JSON、执行变化冲掉编辑版本、每次读取都要排除陈旧状态。另建「统一工作」镜像表配三套事件同步则给每类事实两个作者，还需恢复离线水位；现有批量投影足够，均不采用。

### 升级旧库

`modules/daily/repository.ts:9–34` 的旧迁移原样保留。在 `storage/sqlite-assistant-store.ts:396–403,543,631–639,671–695` 末尾追加版本和按该索引执行的同步转换。沿用已有库 `VACUUM INTO` 备份和 `BEGIN IMMEDIATE`，成功才记版本。建表/索引用 IF NOT EXISTS；按列和主键布局判断旧结构，按缺 phase 判断旧行；完成后重跑不改时间、版本或重建已移出的关联。不要在启动构造器或 GET 偷跑迁移。

1. 先读旧行、动作和链接来源。`daily-parser.ts:23–30,55–74` 只换类别，日期继承 `daily-app.tsx:226` 的今天或 null，也可显式解析；分析同样有 fallback（`modules/daily/preview-dates.ts:115`）。旧开发栏按 **createdAt** 展示（`daily-development.tsx:152`），`repository.ts:67–71` 对 bug 根本不按 date 筛选。没有字段能还原默认与手选日期的区别。仅当旧 bug 的 time 为 null 且 date 等于 createdAt 在服务端本地时区的日历日时，将 date 置 null，未动手的归「之后 / 有空再说」。迁移函数可注入时区；其余日期、时间原样保留，按普通事项展示。原值只靠升级备份恢复。独立 deadline、标题、项目、便签、图片引用、来源、重点、创建及完成时间、位置不变；普通事项排期不动。
2. 旧 `sessionId` → created 会话链接（包括预占但尚无注册行的 ID），旧 `taskId` → created 任务链接，时间缺失时用 createdAt，转任务用 completedAt 优先。保留旧转换的完成状态、归档标记和未结动作，**不**根据任务现状重新结算。未完成且绑定会话有真实用户消息才置 doing；否则 todo。已完成有任务或消息者冻结 doing，其余 todo。迁移行 revision 加一。重复目标若同主可核对复用，异主或动作错配整版回滚报 ID，不能 `OR IGNORE` 丢归属。
3. 移除 JSON 旧键，先删旧 `app_daily_view`、`app_daily_session` 表达式索引，再 `DROP COLUMN kind`，不重建被外键引用的父表。动作表用新表复制、核对行数、替换；校验外键、链接数、图片 ID 和完成数。旧回执保留原指纹和历史，不拿它回填事实；重放时旧形状只白名单映射为当时的基础快照，绝不透传 JSON。旧带 kind 请求不再接收，前后端同版更新、旧窗口提示刷新；命令 ID 仍占用。回退靠停服恢复升级备份，不把多关联反压成单值。

## 2. 写入、并发和会话生命周期

`adapters/http/daily-routes.ts:128–155` 只做身份、大小、严格 schema（禁额外字段）、错误与响应投影。新增 `application/daily-service.ts` 组织命令和提交后通知，`modules/daily/repository.ts` 唯一写日常表。每个写请求有 commandId；`V={id,revision,commandId}`。指纹含操作名和完整规范参数（包括目标、原因、图片顺序、确认），先验权限再查回执，命中同参直接返回、异参 409；新写事务内再查回执，`require` 复核 revision、状态、项目存在性和对象资格，成功一次加一，新建为 1。日常事实、动作、回执一起提交；冲突回 409 + 可见 current，参数错误 400，不可用 503。未知响应保留原输入和命令重试，不用旧回执覆盖新快照。

|入口（均在 `/api/daily` 下）|请求及效果|
|---|---|
|POST 根路径|保留 create/edit/memo/sort/complete/delete；加 `park(V,reason?)`、`resume(V)`，只允许对应前态。sort 仅 todo，目标也复核，去 kind 条件，不重排 doing/parked。|
|POST `/links`，仅桌面|`claim(commandId,ref,target,zone,readCursor?)`，target 为 `{new:true,title,projectId?}` 或 `{id,revision}`；新建省略项目时取认领时来源的有效项目（无或已删除则为空），`null` 明确不关联，ID 明确选择。事务复核仍属未归入，按稳定 ID 认领；新建无排期 doing，已有须未完成，保留其项目和 parked。`ignore(commandId,ref,zone,readCursor?)` 同门禁；`unlink(V,ref)` 验归属，移出不改阶段。无现存事项时没有虚构 revision，目标用当前资格和唯一键防抢占。|
|POST `/convert`，仅桌面|严格联合 `convert(V,projectId,title)` / `createWithTask(commandId,draft,projectId,title)`。单条、有效项目；已有项目沿用，无项目补选并写回事项。未完成且不存在任何 task 链接才能转；认领任务不受「转一次」限制。回 `{items,createdTaskId}`。只登记 idle，不归档、不完成，后续编辑不同步。|
|POST `/session`，仅桌面|`V` 明确新建；已有对象用稳定 ID 普通导航，不通过再建实现打开。菜单有已有会话时可选打开或新建。保留原草稿、首次图片和工作区流程。|

### 两种建任务共用一次提交

**能原子写。** `application/task-service.ts:233–282` 已在 `facts.transaction` 内写任务、领取附件、记事件与回执、调用 `writeRelatedFacts`，返回后才通知；重放不调回调。但旧 `repository.ts:180–201` 闭包捕获外部仓储，并非显式事务承诺。改 `modules/tasks/task-facts.ts:5–23`、`storage/sqlite-task-facts.ts:9–23`、`sqlite-assistant-store.ts:583–588`：由 store 在构造 facts 时提供同连接的窄 `daily` 写端口（仅 `finishTaskCreation`），create 的第四参改 `(task, dailyFromTransaction) => void`，从 transaction 的形参取；普通创建不传回调。不要从回调再调 `command`，`storage/sqlite-transaction.ts:3–15` 不支持嵌套。

- 预读日常回执和草稿/事项，复用原 title、goal 与原话拼接和任务校验。废弃 `daily-routes.ts:104–116` 提交后吞错复制。事务外按图片 ID 读真实日常图片，用 `TaskAttachmentService.upload({draftId},…)` 暂存到本次尝试独占随机草稿；全就绪才传 attachmentDraftId。失败不建两对象，清理未领用暂存；未知先核对领用和回执，不删已绑定附件。无图跳过。异步后再查日常回执；并发输家只清自己的未领用草稿。
- 派生独立命名空间的任务 commandId（指纹含日常操作和 commandId）；同步进入 create，回调内复核日常指纹、版本和无任务链接，插入或更新事项、链接与日常回执；任一步抛错两边回滚。返回后按日常回执取 ID；只见任务回执却没有日常回执是异常，409 核对，禁止补建或启动。录入路径永不启动；原转换面板若明确选「创建并启动」，仍须提交成功后单独走原启动和附件门禁，失败只重试启动。

### 首条消息与归档

- 选择**可靠对账**，不让消息派发依赖日常写入。`assistant-turn-command-service.ts:289–299,524–544` 先 handed 再捕获新 `role=user`；accepted、handed、草稿、progressHint 都不是消息证明，终态 runtime_entry_id 还可能是最后一条助手消息（:337–345）。迁移和增量共用判据：普通工作会话的 `assistant_command_receipt(kind='send',dispatch_mode='prompt')` 关联 `assistant_prompt_anchor.user_runtime_entry_id IS NOT NULL`（`storage/sqlite-assistant-command-repository.ts:65–77`）。在 anchor 落库后触发合并扫描，启动及现有 2 秒 reconcile 兜底（`bootstrap/application.ts:1799–1806`）；只扫 created 会话链接中仍 todo 的未完成项，短事务用 EXISTS 条件更新、加版本并在提交后通知，重跑为空。认领已直接推进。缺锚的旧会话不补查历史，事项保持 todo，下一次发送留下锚点后自然推进。已完成期间首次发送不自动撤销，恢复 todo 后同样对账。
- `reserveSession` 改为在同一事务预占 created 链接、加版本并记 commandId→sessionId，重试复用同一 ID；`daily-routes.ts:72–97` 继续 `whileOpening/openWithDraft`，重试先核对链接和已注册会话，不重写草稿或重复播种图片。预占未成显示未就绪，可用原身份继续；移出或删除后迟到调用不补链。`storage/sqlite-session-registry-repository.ts:48,62,148` 改按 link EXISTS 算 dailyBound，认领、移出、删除后同步失效工作区列表，保留 `workspace-session-service.ts:421,446` 和 `workspace/session-reset.ts:21` 重置保护。
- `complete(V,completed:true,confirmRunning?)` 写前同步再查运行事实；在跑或无法排除在跑时，未确认返回可识别 409，不落成功回执，确认后新 ID 提交。手机不查运行事实，只看阶段：待办直接完成，进行中与稍后继续先确认「完成不会停止仍在进行的工作」，不借错误泄露状态。只写完成时间，给**当时** created 会话逐个排 archive，不停任何工作，不为完成后新开的会话立即排归档。撤销清 completedAt，回冻结阶段，取消尚未执行的归档；仅恢复自动归档且 archivedAt 仍匹配的会话。
- `application/daily-session-lifecycle.ts:31–55` 所有读取、提交、清理改双键；执行前复核归属、来源、当前完成态和动作，打开中、忙碌、清理未通过继续等待；经现有 archive 回调原子记归档时间。手动归档不认领，已恢复或再次手动归档不覆盖；旧动作不得影响新绑定。删除或移出不恢复也不归档。

## 3. 只读查询和状态

`GET /api/daily?view&zone&offset&limit` 仍返回 items/total/nextOffset（1–100）；`repository.ts:66–105` 同一谓词先计数排序再分页。today = doing 在前 + todo 且 date≤今天；独立 doing、parked；later = todo 且未来或无日期；done、done-today 保留。today 全量翻完再分区，不另加 doing 计数。桌面每页外附按事项 ID 的 links、result；手机和工具只读基础列。仅静态页沿用数据库版本缓存，动态联查不得缓存进它。浏览器同源 GET 可能不带 Origin；桌面用只读 `POST /api/daily/page`（相同查询参数，正文为阅读水位数组，可空）同时提交阅读水位和 Origin，不能为 GET 放宽终端门禁。两条桌面查询共用 `DailyWork`，将 ref 的判别字段和 ID 平铺在行上；关联行带 `newResult`，页面 `result` 按事项 ID 返回可用的一句进展。

- done 按 completed_at DESC,id，按 zone 日历分组。宽屏传 `sinceDay=shiftDailyDate(today,-6)`，`daily_local_day` 在 LIMIT 前筛；取完窗口全部页，同时返回 `hasEarlier`（同条件反向 EXISTS）。「查看更早」用固定 `beforeDay=sinceDay` 排他上界，从 offset 0 起分页续载；无近期但有早期也给入口。窄屏不传边界。跨午夜、时区或完成变更重读已展示范围，丢弃旧代请求。
- 桌面 `POST /api/daily/unassigned` **纯查询**，body 带 zone、offset、limit、当前浏览器稀疏正数 read hints。`assistant/session-read.ts:6–32`、`session-read-state.ts:1–41` 在同一 store 增加快照导出（持久前缀合并内存最大值），不从已打开面板枚举；无记录按 0，换浏览器允许不同。限制请求体、校验安全整数和 ID，超限明确失败不截断。客户端提供「看至哪里」，服务端将该提示与 endedCursor 比较，仅用于本次阅读分类，不写业务事实、不作权限证据；关联行由客户端复用 `sessionStatus(undefined,readCursor,navigationRun)`。**不能先分页再让浏览器删旧已读**。
- `application/daily-query.ts` 汇合各类批量结果：先排已链接（包括完成）、忽略、不可选对象，再取 running 或 attention 或 lastActivityAt 在今天的并集，按等你、运行、其余及活动时间倒序、type/id 稳定排序，完整计数后切页。历史已读且停下次日消失。取不到某一整类时报告列表不完整并允许重试，不报虚假总数。认领目标用所有未完成分区的轻量标题和版本，不只看今日第一页。

|对象|服务端事实、未归入范围|显示与进展|
|---|---|---|
|会话|复用 `sqlite-session-registry-repository.ts:57–90,144–161` 的活动、navigationRun 和 progressHint 投影。只取有用户消息的未归档 work；按关系排除 reading_discussion、app_note_discussion、subagent_run、schedule_occurrence.sessionId、**任意历史 task_run.session_id**，不能只看 cwd 或 parentSessionId。|processing 表示处理中，已结束且浏览器未读为等你查看，否则已查看；可证实为空显示尚未发送，缺运行资料不猜。进展仅用已有 hint（`application/session-progress.ts:77–92`），不调用摘要。|
|终端|仅允许本机桌面门禁通过后批读 workspace_terminal，排 closedAt、blank/custom，仅 Claude、Codex、Antigravity；按当前 instanceId 套 `terminal-service.ts:62–89` 的实时 agentActivity。活动用 lastActivityAt，不用进程存活代替 AI。|processing 在跑，waiting 或非处理中 unread/notificationCount 为等你查看，idle 空闲，已退出的不进未归入，已有关联显示已结束，遗留未读不算等你；活跃但缺探针为未知。只显示终端名称（未命名时用预设名）和活动短语，无正文进展，不读屏、转录、目录、命令或 PID。|
|任务|未归入仅 parent_id IS NULL 且无 deletedAt；活动取创建、更新、最近事件时间最大值。复用 `task.ts:142–146` taskViewStatus 和 pending 人工请求；实际执行另查当前 Run，未确认停止作完成确认保护，不把排队、暂停或 recovery 冒充处理。|review 等你验收，waiting 等你查看；运行中的 Run 才显示 AI 处理中，其他保留未启动、排队、暂停、完成、取消等。进展取最新 task_event.summary（`storage/sqlite-task-repository.ts:29–35`，`internal-tools/task-query-tools.ts:57`），不用目标、nextStep 或模型推测。|

**合并展示**：读模型按页批查 link，按类型分组，用 `json_each` ID 集合或分块 IN，复用会话 SELECT、终端运行时 Map、任务事件 `(task_id,event_id)` 末行及批量请求/Run。未归入查全量轻量候选，排除条件下推 SQL，历史 Run 补 session_id 非部分索引。无逐行 HTTP/详情读取、无运行时初始化；读失败的链接保留，标未知。完成校验同源，不能信客户端 running。

- doing 全集按等你优先，组内 position/id。行右侧只显示一个：1 个等你验收/查看，多个「N 个等你」；否则有在跑 → AI 处理中；否则有不可判定 → 状态未知；否则单个原状态、多个全部空闲、零个没有关联。最高优先组唯一可打开目标直接开，否则展开；标题下单个图标+进展，多个按会话、终端、任务列非零数量，展开逐项状态、进展、移出（单项也有移出）。parked 只在出现新待看结果时标「有新结果」：以结束事件、验收/请求或终端未读活动时间晚于 `max(since,linked_at)` 且仍等你为准，不用改标题时间，不自动恢复或通知。
- done 仅对有进展的任务按最近事件取一句，无则按会话最近活动取 hint，平手按稳定 ID。压单行并限长，动态提示不冻结成验收证据。仅终端或无文字用「查看关联」作入口，不编结果；单链接点开，多链接展开。仅仍在跑显示「AI 处理中」。归档会话通过历史入口查看，不隐式恢复。
- `workbench.ts`、`adapters/http/event-stream-routes.ts`、`workbench/workbench-sync.ts` 接入失效事件。沿用单窗口流，日常可见时合并日常、工作区会话/进展、任务/请求、terminal.changed、浏览器已读变化；短防抖，返回前核对请求代次。进入、重连、聚焦、跨日补读；不监听逐 token，不为每行订阅。远程只收无载荷日常失效。

## 4. 手机与其他消费者

`remote-policy.ts:5–24` 只看路径，不能把新能力都塞进根 POST。远程路径不扩；在路由用 `isRemoteRequest` 和本机移动端判定执行同一受限策略，根 POST 明列原六种及 park/resume，拒绝其余；保留项目 ID/名、预览、日常图片。拒绝 session、convert、links、unassigned、reference-candidates。**列表、回执、冲突 current、错误、SSE** 全部白名单：原可编辑内容、phase（含原因）、完成时间和版本等基础字段；绝无对象 ID、链接、运行/未读、新结果、未归入或结果。禁止先查后藏；手机的完成确认只看阶段，不读终端。宽度不是身份。`bootstrap/server.ts:252,272,379` 将真实 access 传入，任何终端读取/命令复用 `adapters/http/terminal-entry.ts:10–22`；不满足时不得查终端元数据或开入口，不以日常绕过门禁。

全仓 `DailyItem/DailyDraft/DailyView/app_daily_item/bug(s)/开发事项/done-today/dailyBound` 命中除前述外：

- `application/internal-tools/daily-query-tool.ts:6–37` 改 labels、描述、视图、输出，去 kind、bug createdDate；today 含 doing，另可查 doing/parked，保留 done-today，沿用同一 list、时区和本机限制，不向工具提供工作详情。`internal-tools/{index,internal-tool-service}.ts` 注册与 list 端口保持。`modules/daily/preview.ts:10–16,76–84` 和 DailyModelItemSchema 移除分类提示、解构、输出；保留 `preview-dates.ts` 校验和用户主动分析，不新调模型。`modules/usage/aggregate-usage.ts:158` 是调用统计，非事项统计；未发现独立按 bug 统计的读取者。
- `repository.ts:106–110` 的引用候选改同项目全部未完成；`application/session-policies.ts:128–143` 删 bug 门禁、单 taskId，保留发送时同项目/未完成/数量/图片复核；`daily-reference.ts:17` 同删 taskId。`assistant-session-service.ts:310`、`session-context-resolver.ts:36`、`runtime/executors/{pi-quote-carriage,fake-coordinator-adapter,fake-harness}.ts`、`assistant/{composer-add-menu,daily-reference-picker}.tsx` 改「引用日常事项」。**引用不认领**。`daily-items`、ID/标题标签及 `assistant_page_state.daily_items_json` 不变；`assistant-session/assistant-turn/coordinator-runtime`、`pi-coordinator-adapter.ts:1005`、`pi-message-history.ts:81`、草稿/回显/恢复和图片服务仅透传，不迁历史。

## 5. 页面拆分

- `daily/daily-app.tsx` 只管导航、宽度、打开对象和对话框；`app/app.tsx:674` 增终端定向打开，沿用现有任务/会话导航；`app/access-entry.tsx:128` 不注入。`daily-api.ts` 校验新 schema；新 `use-daily-board.ts` 负责分页刷新和失效，`daily-view.ts` 放纯排序、分组、状态归并。今天顶部 `daily-ongoing.tsx` 仅「进行中 N」「未归入 N ›」（后者 0 隐藏，默认折叠）、认领、稍后表单和折叠区；`daily-links.tsx` 共用逐项展开和目标导航。之后按日，无日期按项目 ID 分组，无项目其他。
- `daily-done.tsx` 复用 `daily-row.tsx` 的勾选、便签、编辑、会话、删除。桌面 matchMedia ≥1100px 常驻右栏、无完成标签、无今日底部重复；行尾保留 ⋯ 空间和键盘菜单，不放重点。变窄保留已完成标签，切回宽屏若正在 done 回今天；手机无关联区域。菜单 Esc/关闭还焦、防溢出。
- **先提取后删除** `daily-development.tsx`：只留转换对话框到 `daily-convert.tsx`，移除开发栏、dev 标签和 row 的 taskId 锁。`daily-parser.ts` 不再剥 dev:；`daily-tags.tsx`、`daily-preview.tsx`、`daily-entry.tsx` 删除类型控件和提示。单行 Enter 仅记下，按钮/⌘Enter 建任务，有项目直交，缺项目先选，取消不写、保留输入与图片。多行保留分析不提供建任务；输入法、弹层、建议选择优先，失败保留草稿，迟到响应不清新输入。
- 对照原型 `build.mjs` 和 `src/ongoing.tsx`，不复制 mock、模块级回调或 plain 掩码。将 `ongoing.css` 按组件并入 `daily.css`，`daily-polish.css` 直接修订原选择器：输入和卡片同描边圆角、导航等宽数字、勾选左轴、标题墨色和紧随标签、组间距与单栏限宽、创建按钮、项目分组、浅色结果与菜单留位、窄栏编辑两列、手机三标签。删除开发选择器，保留折叠箭头等共用样式，断点和 JS 一致。

## 6. 实施与最小验证

同分支按下列逻辑提交，契约破坏性变化整组发布，不运行混版服务。

1. **统一事项和迁移**。`daily.ts`、`daily-reference.ts`、repository、sqlite-assistant-store/session-registry、preview、引用与工具消费者、界面 parser/view/tags/基础行和开发栏。替换所有旧字段调用（含转换返回 ID、生命周期双键），不保留双写。跑 `sqlite-assistant-store.test.ts` 两处表清单、旧库有图 bug/跨时区默认日期与非默认日期/带时间/已转/空、缺锚与有消息/动作/重跑/冲突回滚和备份；`daily-preview`、`session-policies`、`internal-tools-http`、`daily-parser/daily-view` 定向用例。同步更新 `daily-reference-images`、`pi-context-capabilities`、`pi-message-history`、`workspace-session-runtime/workspace-sessions`、`session-controller` 中相关夹具或文案。
2. **工作读取与手机边界**。依赖 1；`daily-query.ts`、三类 storage 投影、terminal-service、daily-routes、remote-policy、bootstrap/server、session-read 和 API。测超过一页才命中、跨日/夏令时七天、旧未读与已读、宿主/历史 Run 排除、未知、批量 SQL 次数、远程和本机手机成功/冲突无泄露及终端门禁。
3. **命令与恢复**。依赖 1，事务端口、首消息和 lifecycle 可与 2 并行，认领与完成接 2 的判据后合并。`daily-service`、task-facts/TaskService、repository、daily-routes、bootstrap/application、workbench 事件链。跑 `daily.test.ts`、`daily-convert.test.ts`：两窗口抢占、异参重放、附件失败、回调中抛错、响应丢失、缺锚后再次发送、首次发送崩溃重启、仅提交后无载荷通知、多会话忙碌/手动归档/撤销/移出、手机禁止路径。
4. **界面串联**。组件和样式可在 1 后按契约并行，接入依赖 2、3。跑受影响包类型检查、状态归并与快捷键单测；`tests/e2e/{daily-app,daily-reference,narrow-viewport}.spec.ts` 移植原型 `check.mjs` 的取消保留、目标唯一、菜单焦点、1099/1100、手机不横滚等断言，按 shots 对比，不以 mock 证明筛选。

### 代码走查结论、偏差与风险

- **实测**：文中 TypeBox 骨架以 TypeScript 5.9.2、strict、NodeNext、noEmit 在内存编译，0 诊断；未运行未实现的业务测试。**实查**：任务回调位于提交前，消息派发早于用户锚点，旧开发日期有默认值，阅读水位仅本浏览器可见。**推演**：录入附件后版本冲突 → 回调抛错回滚两边；提交后断网 → 重试日常回执不二次创建；锚点后崩溃 → 启动只推进仍匹配的 todo，已收起或完成不被覆盖。原子性依赖显式同连接端口和回调异常向外传播，必须以故障注入验证，不是现有测试已证明的保证。
- **三个主要风险**：① 旧日期和缺锚历史无法无损推断意图，靠备份、仅清同日无时间的默认值及下次发送的锚点；② 跨任务事务、外部附件和归档的竞态，靠事务内复核、先暂存、双键动作和重放测试；③ 浏览器已读与终端动态状态不在 SQLite，同步延迟或越权会误报，靠完整筛选、门禁、未知降级和重连刷新。
- **现实限制**：旧代码无终端进展正文接口可安全复用，活动探针也非持久事实，不能承诺恢复离线期间每次等待；仅用可证实元数据。会话新浏览器可能再显未读。原型按数组末项和示例状态判断，不是事实来源。无新增模型调用、管理页、主动添加关联、评分、百分比、子事项、工时、自动归类、提醒、任务自动验收或执行控制。
