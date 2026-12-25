# Multivac 桌面版 · macOS arm64

## 安装及切换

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
MULTIVAC_DESKTOP_NODE="$(which node)" npm run start -w @multivac/desktop
```

`MULTIVAC_DESKTOP_NODE` 是运行本地服务所用 Node.js 的绝对路径。这样启动的桌面端使用生产数据 `~/.multivac` 和 `~/Multivac`，端口默认 `4317`；启动前先停止占用它们的 `npm start` 服务或已安装的 App。代码更新后需重新执行 `npm run build`。

## 手机访问与启动环境

手机访问默认关闭。先退出 App，然后从终端选择本次启动开启：

```bash
open -a /Applications/Multivac.app --args --enable-remote-access
```

手机在可控局域网或 Tailscale 上访问 `http://<Mac 地址>:4317`，使用数据目录内 `remote-access-token` 文件中的 token 登录。不要把 token 加入命令、截图或反馈。继续使用原有登录和远程路由白名单；远程不开放终端。关窗后手机可继续连接；确认退出 App 后停止连接。再从 Finder 普通启动会回到默认关闭状态。显式配置 `MULTIVAC_REMOTE_ENABLED=1` 也可在该进程中启用。桌面窗口必须保留回环入口；远程监听默认 `0.0.0.0`，不要改成仅绑定单一局域网地址。

Finder 不加载启动终端里的 `.zshrc` 或 shell 临时变量。服务使用内置 Node、可用的绝对 `PATH` 项及常用的 Homebrew、`~/.local/bin` 和系统路径。工作区终端仍遵循原有登录 shell 行为。Codex、Claude Code 等外部 CLI 及其认证不随 App 安装；若安装到了其他位置，可使用自定义终端命令的绝对路径或为本次启动提供 `PATH`。环境变量配置也可按次提供，例如（路径请替换）：

```bash
open --env MULTIVAC_DATA_DIR=/absolute/path/to/data \
     --env MULTIVAC_WORK_ROOT=/absolute/path/to/work \
     -a /Applications/Multivac.app
```

仅能通过 shell 注入的模型凭据不会由 Finder 自动导入。请优先使用 Multivac 原有的模型设置和已保存凭据。更多配置见 [运行配置](../../docs/runtime-configuration.md)。

## 构建与验证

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
4. 手机登录后打开工作区终端或运行任务，关窗，确认手机会话仍可用；从 Dock 重开时核对原终端或任务仍在。远程终端须不可访问。通过 `⌘Q` 确认退出，核对连接断开、服务端口关闭，随后能重新启动。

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
