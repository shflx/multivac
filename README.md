<img src="apps/web/public/multivac.svg" width="48" height="48" alt="Multivac" />

# Multivac

把注意力还给你。

Multivac 是面向个人使用的本地 AI 工作台。通过对话承接意图、组织任务、延续上下文，让复杂工作更清楚，减少反复切换、交代和盯进度的负担。

日常与 Multivac 对话，需要深入时进入工作区，需要整理时打开管理面板。

管理 · 应用提供支持 TXT、Markdown、PDF、EPUB 的真实书架、逐页读书、书伴及阅读笔记。PDF / EPUB 流式导入，正文分块按需加载；PDF 采用原页显示，支持缩放、文字选区及原页记录定位。支持本机宽屏和窄屏，不向配对手机开放，具体来源、范围和限额见 [读书应用](docs/reading.md)。

安卓 10 及以上可通过 Tailscale 扫码配对，长期登录电脑上的 Multivac。参见 [安卓 APP 构建、安装、配对和可选推送配置](apps/mobile/README.md)。

## 当前状态

项目仍在早期开发，尚未发布里程碑版本，功能与交互持续调整。

- **对话与工作区**：模型配置、流式对话、历史与草稿恢复、多会话并排、聚焦阅读与引用。
- **项目与任务**：工作目录、任务列表与看板、子任务与依赖、执行控制、成果与人工验收。
- **Inbox**：顶栏抽屉与管理页统一处理澄清、目录授权、MCP 调用授权、成果验收和恢复确认，保留共享草稿与原位回执。数字表示待处理总数，查看只消除未查看点。
- **运行面板**：跨任务运行与异常、顶栏状态浮层、真实暂停与现场跳转，托管进程日志、停止影响确认及多窗口同步。
- **本地执行**：基于 Pi Coding Agent，保存会话与任务记录，并提供目录外文件访问授权。

新任务与工作会话共用文件、bash 和已配置 MCP 的执行规则，任务另保留 Run、预算及停止管理；独立 worktree 与 bash cwd 不构成安全沙箱。在「任务 → 进程 → 本机运行环境」查看开发命令、终端、Git、Skill 等能力的探测结果和处理建议。独立成果页面，以及完整的知识与记忆能力仍在规划中。Inbox 支持窄屏抽屉，管理完整页保持桌面边界。

Git 默认只在本地提交。用户明确要求推送时，有权限的父会话通过前台 bash 使用原生 Git，不再生成 Inbox 发布卡。推送前核对提交、实际远端和目标分支；普通推送被拒绝不自行强推，结果不明先只读核对，不自动重试。升级前请先[核清旧发布记录](docs/inbox.md#旧版-git-发布记录)。安全重做要求停止与工具副作用已核对，使用新会话并保留已有目录变更。详见 [Inbox 契约](docs/inbox.md)。

## 运行与后台进程

管理 · 运行与顶栏共用服务端事实；排队不算执行，授权、澄清和验收等待不算异常。全局 Multivac 可查询运行与受控日志、提出停止确认，模型不能代替用户批准。

真实任务会话可用共用 bash 运行 npm/Vite、构建、单元及浏览器测试和本机 HTTP 服务，也可用 `start_managed_process` 启动任务目录内的 Node 脚本并声明依赖或独立长期生命周期。进程沿用工作会话环境白名单，不自动继承服务端模型秘密；任务共享时间与输出额度仍有效。进程创建不等于服务就绪，端口由实际监听观测给出。

依赖进程随本轮收敛，独立长期进程在任务结束后保留；两者均受时间、输出和并发上限约束。关闭标签页不停止任务，本地服务退出会清理托管进程。缺少可信退出凭据时保留占用并进入恢复核对，不按旧 PID 杀进程、不自动重启。日志按常见敏感模式遮蔽，不能保证识别任意业务秘密，脚本仍应避免输出秘密。

详见 [运行契约](docs/design/runs.md) 与 [执行隔离及限制](docs/task-execution-isolation.md)。真实操作系统进程测试与真实模型测试分别记录，未配置模型时不宣称通过模型执行验收。

## 桌面与运行平台

桌面版由 Electron 启动内置 Node.js 服务。切换安装方式前，先停止使用同一数据目录的旧服务。各系统的安装、源码启动、打包和验证方法见 [桌面版说明](apps/desktop/README.md)。

| 目标系统 | 安装形式 | 运行要求 |
| --- | --- | --- |
| macOS · Apple Silicon | DMG | 开发命令使用系统 Bash，专用 Git 需要开发工具 |
| Ubuntu 24.04 / Debian 13 · x64 | DEB | 图形桌面、Git、procps、lsof、xdg-utils，受控操作需要可用的 bubblewrap 和用户命名空间 |
| Windows 11 · x64 | 原生 NSIS 安装程序，另有试装 ZIP | 本地 NTFS、.NET Framework 4.8 和随包的本机助手，开发命令与终端使用 Git for Windows，自定义位置可设 `MULTIVAC_GIT_ROOT`。无需 WSL |

查阅 [架构与数据流](docs/design/architecture.html) 和 [平台边界与分阶段验收](docs/design/platform-support.html)。各能力由本机实际条件决定，缺失受控执行环境时拒绝相应操作。

## 本地运行

从源码运行需要 **Node.js 22.19 或更高版本**。

```bash
npm ci
npm run dev
```

安装会自动应用固定 Pi SDK 的 Responses 收尾补丁。若使用 `--ignore-scripts` 或复制依赖，先运行 `node scripts/patch-pi-responses.mjs`，再运行 `node scripts/patch-pi-responses.mjs --check`；版本与源码不符时会拒绝处理。详见 [Responses 收尾与依赖补丁](docs/design/execution-diagnostics.md#responses-收尾与依赖补丁)。

打开 <http://127.0.0.1:5173>，在「管理 → 模型」中配置模型服务与认证。开发 API 默认使用端口 `4318`，Vite 的 `/api` 代理连接到该开发实例。

单独运行构建后的 API 服务：

```bash
npm run build
npm start
```

构建后的服务地址为 `http://127.0.0.1:4317`，同源托管 Web 页面和 API；开发热更新仍使用上面的开发启动方式。

手机远程访问仅支持[配对的安卓 APP](apps/mobile/README.md)，已移除浏览器登录。**本次升级必须同时更新电脑服务和 APP**。先在电脑运行 `npm run build`，再启动服务；手机的业务页面由电脑提供，前端更新后需重新构建并重启。`npm run dev` 默认开启远程访问（API 4318）；`npm start` 需显式设置 `MULTIVAC_REMOTE_ENABLED=1`（API 4317）。只在可信 Tailscale 网络上使用 HTTP，在本机生成二维码配对。系统推送需自行配置 Firebase。

每个实例独立保存访问 token，不打印、不用来登录；更换生效值会撤销该实例的全部配对。APP 锁只保护手机显示。手机可继续已有工作会话，Agent 仍可在电脑执行命令，不是沙箱。详见[手机访问契约](docs/mobile-access.md)。

| 启动方式 | 模式 | 应用数据 | 工作文件根 | API | 浏览器入口 |
| --- | --- | --- | --- | --- | --- |
| `npm start` | `production` | `~/.multivac` | `~/Multivac` | `4317` | `http://127.0.0.1:4317` |
| `npm run dev` | `development` | `~/.multivac-dev` | `~/Multivac-dev` | `4318` | `http://127.0.0.1:5173` |

先完成生产构建并在一个终端运行 `npm start`，再在另一个终端运行 `npm run dev`，即可使用两个页面。建议生产构建与开发源码使用不同检出目录，避免开发时重新构建覆盖正在使用的共享 `dist`。模式决定数据归属，不依赖 `NODE_ENV`；显式 `MULTIVAC_MODE` 若与启动入口冲突，会报错。

生产继续读取历史数据、会话登记目录及 Pi 认证。开发首次启动独立初始化，不复制生产数据，也不读取 Pi 全局认证文件；请在开发页面「管理 → 模型」中单独配置。若通过模型环境变量配置认证，需在两个启动环境分别设置。

`MULTIVAC_DATA_DIR`、`MULTIVAC_WORK_ROOT`、`MULTIVAC_PORT` 的显式值优先于默认值。自定义开发 API 示例：`MULTIVAC_PORT=4418 npm run dev`，Vite 会同步代理到 4418。开发页面端口默认 5173，与其他 Vite 项目冲突时可用 `MULTIVAC_WEB_PORT=5273 npm run dev` 修改。数据目录与工作根须互不包含，开发不得指向默认生产目录或 Pi 全局目录。外部挂载仍使用指定目录和原授权流程；两个实例明确挂载同一目录时会共享其中的文件。

完整路径清单、优先级、兼容行为、故障诊断及验证步骤见 [运行配置与双实例说明](docs/runtime-configuration.md)。其他配置项见 [.env.example](.env.example)。

## 开发

采用 TypeScript、React / Vite、本地 HTTP 服务、SQLite 与 Pi Coding Agent。

```text
apps/web/            Web 工作台
apps/server/         本地服务与 Agent 运行时
apps/desktop/        桌面窗口、服务生命周期与多平台安装包
packages/contracts/  前后端共享契约
tests/e2e/           Playwright 端到端测试
scripts/             工程脚本
```

`npm run check` 检查类型，`npm run build` 构建项目。修改时按范围选择测试；`npm test` 和 `npm run test:e2e` 分别运行工作区测试与端到端测试。`npm run test:native` 在当前系统检查路径、进程、终端和受控执行。

参与开发前请阅读 [开发规范](AGENTS.md) 和 [项目约束](PROJECT_CONSTRAINTS.md)。

### Skill

设置 · 能力支持显式导入标准 Skill、版本更新、停用与移除；输入区 `/` 可选择固定版本。Multivac 可生成待确认的 Skill 草案。资料按需读取，模板复制与单文件 Node.js 脚本使用受控执行路径。范围、迁移、限额与验证边界见 [Skill 支持](docs/skills.md)。

网页搜索与读取的启用方式、服务商抽象和边界见 [网页能力](docs/web-access.md)。
