# Multivac 桌面版

一个桌面窗口配一个本地服务。安装包包含前端、标准 Node.js、服务与目标系统的原生模块。Electron 只接受本次子进程发来的就绪消息，使用回环地址打开页面。若端口已被占用，启动失败并提示原因。

从命令行版本切换到桌面版前先退出原服务。默认使用当前账号的 `.multivac` 数据目录与 `Multivac` 工作根。自定义目录、Pi 配置和项目挂载请核对真实路径，切勿让两个实例共用同一份活动数据库。重装前先正常退出，并备份数据、工作文件和自管项目。安装包的校验值放在同目录的 `.sha256` 文件中，`-local` 表示本地试装。

## Ubuntu 24.04 与 Debian 13 · x64

在图形桌面下安装 DEB。将示例文件名替换为实际下载的包名。

```bash
sha256sum Multivac-0.1.0-linux-x64-local.deb
sudo apt install ./Multivac-0.1.0-linux-x64-local.deb
```

从应用菜单启动 Multivac，或用日常账号启动 `/opt/Multivac/multivac`。退出时确认关闭窗口，等待本地服务收尾。软件包声明 Git、Bash、procps、lsof、bubblewrap、xdg-utils 和图形库等依赖。Ubuntu 的 AppArmor 配置只给固定安装入口声明用户命名空间权限。若桌面或受控 Git 无法启动，请检查系统策略、安装路径和配置是否已加载。保留 Chromium 沙箱与系统安全开关。

### 从回收站找回项目资料

移除项目目录里的引用时，原文件留在项目中。移除在“项目资料”中新建或上传的文件时，Multivac 会把文件放进带项目名的文件夹，再移入系统回收站。

1. 在文件管理器的回收站中找到对应文件夹，选择“恢复”。Ubuntu 24.04 上的 GLib 2.80.0 在执行 `gio trash --restore` 时可能把中文路径恢复到带转义字符的目录，建议使用“文件”（Nautilus）的图形操作。
2. 在工作根的 `project-resources/<项目 ID>/.removing/` 下找到恢复的文件夹。在 Nautilus 中按 `Ctrl+H` 显示隐藏目录。
3. 核对内容并将文件复制到便于保管的位置。需要重新列入项目资料时，再从界面添加。系统恢复文件后不会自动重建资料记录。

## Windows 11 · x64

项目终端和开发命令需要 Git for Windows。默认搜索 `Program Files\Git` 和用户的 `AppData\Local\Programs\Git`，也可在启动前把 `MULTIVAC_GIT_ROOT` 设为安装根。Windows 直接运行 Node、.NET Framework 本机助手和 ConPTY，开发命令调用 Git Bash，无需安装 WSL 或 Linux 发行版。终端不可用时，日常页仍可查看会话和任务，已有终端归属会保留并标记为状态未知。数据、工作目录与临时文件使用本地 NTFS。

Windows 安装程序使用 NSIS。选择“仅为我安装”后，在目录页点击“浏览”或直接输入安装路径，例如 `D:\应用\Multivac`。安装目录由卸载程序管理，请使用本地专用空目录，覆盖安装沿用原目录。程序位置与数据目录、工作根彼此独立。卸载前先正常退出，勿将自己的文件放入程序目录。新版卸载器仅按构建清单移除内容未变的程序文件，未知或已修改的文件可能保留。旧版卸载器可能递归删除整个安装目录，因此无法核对旧版卸载器时会阻止自动升级。请先将个人文件和数据备份到安装目录以外，再手动卸载旧版。

默认数据目录为 `%USERPROFILE%\.multivac`。如果空目录属于当前用户，且权限问题仅由继承的其他账号只读授权引起，桌面版会询问是否收紧权限。确认后会再次检查目录，停止继承并保留本人、系统和管理员已有的权限。取消会退出。已有文件、自定义目录、所有者不符或权限不安全时不会自动修改，请先备份并检查“属性 → 安全 → 高级”。需要独立试用时可指定新的 `MULTIVAC_DATA_DIR` 和 `MULTIVAC_WORK_ROOT`。仅在 PowerShell 会话中设置的变量不会自动传给下次从快捷方式启动的应用。

试装 ZIP 请完整解压到本地短路径，保留 `resources` 等同级目录，从解压后的 `Multivac\Multivac.exe` 启动。文件名带 `-local` 的 EXE 和 ZIP 均未签名，仅供受信任的测试环境使用。确认关闭窗口会请求本地服务退出。卸载后用户数据独立保留，切换前核对目录和版本。

## macOS · Apple Silicon

1. 使用已通过 Developer ID 签名和 Apple 公证的 `Multivac-<版本>-arm64.dmg`。打开磁盘映像，将 `Multivac.app` 拖到“应用程序”，再推出映像。带 `-local` 后缀的包仅供构建机测试，不是发布包。
2. 如果正在运行旧的 `npm start` 或其他生产服务，请先正常停止它，并确认它已退出。旧版本不识别新目录锁。不要让新旧版本同时操作同一个数据目录，也不要删除锁文件来绕过占用提示。
3. 从 Finder 打开“应用程序”里的 Multivac，或在 Dock 打开。App 内置标准 Node.js，不需要安装 Node.js、运行 npm 或启动独立服务。
4. 默认沿用 `~/.multivac`、`~/Multivac`、原有 Pi 配置和已登记的会话路径，不复制、不搬迁数据。若旧服务使用自定义目录，先确认其 `MULTIVAC_DATA_DIR`、`MULTIVAC_WORK_ROOT` 和 Pi 配置，按相同的绝对路径提供给 App。端口默认为 `4317`；端口占用时 App 会报错，不连接现有服务，也不自动换端口。

关闭最后一个窗口后，服务、运行中的任务和工作区终端仍可运行。点 Dock 图标可重开窗口。按 `⌘Q` 后确认退出，App 会等待服务停止；超时不会强制杀死服务。

## 从源码启动（不打包）

需要 Node.js 22.19 或更高版本。在仓库根目录执行：

```bash
npm ci
node node_modules/electron/install.js
npm run build
MULTIVAC_DESKTOP_NODE="$(command -v node)" npm run start -w @multivac/desktop
```

Windows 使用 PowerShell，在相同的安装和构建步骤后用下面的命令启动。

```powershell
$env:MULTIVAC_DESKTOP_NODE = (Get-Command node.exe).Source
npm.cmd run start -w @multivac/desktop
```

`MULTIVAC_DESKTOP_NODE` 是运行本地服务所用 Node.js 的绝对路径。这样启动的桌面端使用生产数据 `~/.multivac` 和 `~/Multivac`，端口默认 `4317`；启动前先停止占用它们的 `npm start` 服务或已安装的 App。代码更新后需重新执行 `npm run build`。

## 手机访问与启动环境

手机访问默认关闭。退出 App 后，可给桌面程序传入 `--enable-remote-access` 只在本次启动开启。以下是 macOS 示例。

```bash
open -a /Applications/Multivac.app --args --enable-remote-access
```

同步升级桌面服务和[安卓 APP](../mobile/README.md)，在本机用 `http://<电脑的 Tailscale IPv4>:4317` 生成配对码，让手机扫码。浏览器登录已移除，更换访问 token 会撤销全部配对。设备无终端权限。macOS 关闭窗口后手机可继续连接。各平台确认退出 App 后停止连接。再从 Finder 普通启动会回到默认关闭状态。显式配置 `MULTIVAC_REMOTE_ENABLED=1` 也可在该进程中启用。桌面窗口必须保留回环入口；远程监听默认 `0.0.0.0`，不要改成仅绑定单一局域网地址。

Finder 不加载启动终端里的 `.zshrc` 或 shell 临时变量。服务使用内置 Node、可用的绝对 `PATH` 项及常用的 Homebrew、`~/.local/bin` 和系统路径。工作区终端仍遵循原有登录 shell 行为。Codex、Claude Code 等外部 CLI 及其认证不随 App 安装；若安装到了其他位置，可使用自定义终端命令的绝对路径或为本次启动提供 `PATH`。环境变量配置也可按次提供，例如（路径请替换）：

```bash
open --env MULTIVAC_DATA_DIR=/absolute/path/to/data \
     --env MULTIVAC_WORK_ROOT=/absolute/path/to/work \
     -a /Applications/Multivac.app
```

仅能通过 shell 注入的模型凭据不会由 Finder 自动导入。请优先使用 Multivac 原有的模型设置和已保存凭据。更多配置见 [运行配置](../../docs/runtime-configuration.md)。

## 用安装包验收本机能力

准备与安装包对应的源码快照，在解压后的源码根目录下用普通账号执行。这个入口直接使用安装包中的 Node.js、服务和原生依赖，无需运行 `npm ci`。建议使用独立测试账号和本地临时目录，保留系统安全策略。终端会启动登录 Shell，请检查测试账号的启动脚本。

Linux 使用固定安装路径。

```bash
/opt/Multivac/resources/runtime/bin/node --test apps/server/tests/native/installed.mjs
```

Ubuntu 24.04 会区分桌面入口和直接从 Shell 启动的 Node 进程。若受控 Git 或 Skill 不可用，分别记录命令行和桌面冒烟结果，核对系统审计日志中的 AppArmor 配置与拒绝原因。不要关闭用户命名空间限制或 Chromium 沙箱。

Windows 在 PowerShell 中将 `$app` 指向包含 `Multivac.exe` 的已安装目录或完整解压目录。

```powershell
$app = 'C:\Apps\Multivac'
& "$app\resources\runtime\bin\node.exe" --test apps/server/tests/native/installed.mjs
```

检查范围包括终端输入、前台进程读到的窗口尺寸、退出与回收、Bash 和 MCP 进程监护、受限脚本、临时 Git 工作树和选择性提交。Windows 还会验证文件权限与路径别名。用例在临时目录中创建合成数据。图形入口、CLI 数据接管和窗口退出仍需单独运行下方的桌面冒烟测试。

## 构建与验证

所有命令从仓库根目录执行。先安装 Node.js 22.19 以上版本，运行 `npm ci`、`node node_modules/electron/install.js` 和 `npm run build`。打包脚本在临时目录重建 Web 与服务、按锁文件安装生产依赖，产物在 `apps/desktop/dist/` 下的独立目录。可通过 `MULTIVAC_NODE_ARCHIVE` 指向匹配目标平台的官方 Node 22.23.5 归档，脚本核对内置 SHA-256。

### Linux 构建机

需要 Python 3、make、C++ 工具链、tar 和带 zstd 的 dpkg-deb。PTY 针对随包的 Node 重新编译。以下命令分别用于构建试装包、检查本机能力、验证安装后的程序。最后一步需要图形会话。

```bash
npm run package:linux -w @multivac/desktop -- --local
npm run test:native
npm run smoke -w @multivac/desktop -- /opt/Multivac/multivac --takeover --strict --native
```

`--strict` 要求所有桌面能力均可用。`--native` 只适用于已打包的应用。它让桌面主进程从安装目录启动 Node，在合成环境中执行同一组 `installed.mjs` 用例，验证桌面服务实际使用的系统权限。命令行入口的结果单独记录。

Linux 构建机可另装 Mono 的 `mcs` 和 `System.Web.Extensions`、zip 及 unzip，再执行 `npm run package:windows -w @multivac/desktop -- --local --cross` 生成 Windows 试装 ZIP。`MULTIVAC_ELECTRON_ARCHIVE` 可指向同版本官方 Windows x64 归档。需要同时生成未签名的 NSIS 试装安装程序时，使用支持运行 32 位 Windows 程序的 Wine，并提供图形会话或 Xvfb。

```bash
npm run package:windows -w @multivac/desktop -- --local --cross --with-installer
```

应用主体为 Windows x64，NSIS 引导程序以 32 位方式运行。每个文件附带独立的 `.sha256`。在原生 Windows 11 验收首次安装、同版本覆盖、升级保留数据、完整启动与卸载。

### Windows 构建机

需要系统 .NET Framework 4.8 的 x64 C# 编译器。安装和构建脚本会生成 `apps/server/native/windows/dist/multivac-host.exe`。以下是 PowerShell 的本机验收与试装命令，最后一行的路径须指向已安装或已解压的应用。

```powershell
npm.cmd run test:native
npm.cmd run package:windows -w @multivac/desktop -- --local
npm.cmd run smoke -w @multivac/desktop -- "C:\Apps\Multivac\Multivac.exe" --takeover --strict --native
```

构建正式 NSIS 安装程序时移除 `--local`，通过受保护的构建环境配置 `WIN_CSC_LINK` 或 `CSC_LINK` 及对应的签名凭据。构建不发布到外部。试装与签名包分别验证首次打开、重复启动、中文目录、升级保留数据、退出清理和卸载。

### macOS 构建机

在 macOS arm64 构建机上安装 Node.js 22.19 或更高版本及 Xcode Command Line Tools。消费者不需要这些构建依赖。

```bash
npm ci
node node_modules/electron/install.js
# 本机冒烟：ad hoc 签名，未公证
npm run package:mac -w @multivac/desktop -- --local
# 发布：钥匙串须已有有效 Developer ID Application 证书及 notarytool 凭据配置
MULTIVAC_SIGN_IDENTITY='Developer ID Application: <名称> (<团队 ID>)' \
MULTIVAC_NOTARY_PROFILE='<钥匙串凭据名称>' \
npm run package:mac -w @multivac/desktop
```

输出在 `apps/desktop/dist/` 的本次构建目录中，含 `.dmg` 和 SHA-256。发布命令不会降级成 ad hoc；签名、公证或票据验证失败时，不输出成功的发布 DMG。签名证书及 notarytool 凭据由维护者配置，不写入仓库。

发行验收须用同一 SHA-256 的签名 DMG：

1. 核对 App 的 `codesign --verify --deep --strict`、DMG 的 `codesign --verify`，以及 App、DMG 的 `xcrun stapler validate`。在未安装 Node.js 的 Apple Silicon Mac 上，通过 Finder 正常安装和启动，不关闭 Gatekeeper。
2. 先用全新测试账号或临时配置验证 SQLite、图片上传与读取、工作区终端，以及预先安装的真实 CLI。可用 `codex --version` 检查 CLI 启动，不进行模型调用。
3. 停止旧服务。只用获准提供的脱敏生产数据副本及独立测试工作根，从同一个 DMG 中安装的 App 验证既有会话和设置；发现旧绝对路径指向真实目录时，不挂载或访问原目录。不要让验收运行迁移真实生产目录。
4. 手机配对后在电脑打开工作区终端或运行任务，关窗，确认手机会话仍可用；从 Dock 重开时核对原终端或任务仍在。远程终端须不可访问。通过 `⌘Q` 确认退出，核对连接断开、服务端口关闭，随后能重新启动。

开发机自动化冒烟（不替代 Finder 和手机的验收）：

```bash
npm test -w @multivac/desktop
npm run build
node apps/desktop/scripts/smoke.mjs
# 将路径替换为从同一 DMG 复制出的 App；测试会建立独立的临时数据目录
node apps/desktop/scripts/smoke.mjs '<安装路径>/Multivac.app/Contents/MacOS/Multivac'
# 在同一 App 上，用合成 CLI 数据副本和已安装的 Codex 再跑一次
node apps/desktop/scripts/smoke.mjs '<安装路径>/Multivac.app/Contents/MacOS/Multivac' --takeover --codex
```

`--takeover` 使用刚构建的 CLI 服务在临时目录生成独立样本，确认旧服务停止后再复制；不会读取真实生产数据。`--codex` 只在工作区终端中运行 `codex --version`，不读取个人认证或调用模型。
