# Multivac 安卓 APP

安卓 10 及以上。手机连接一台电脑的一个 Multivac 实例，使用全局对话、已有普通工作会话、任务、Inbox 和日常。电脑负责运行 Agent 和提供网页，手机保存配对凭据。**不配置 Firebase 也能配对和长期登录**，只缺少系统推送。

**升级须同时更新电脑服务与 APP**（原生桥版本 2）。浏览器 token 登录已移除，旧客户端不能作为备用入口。先构建并重启电脑服务，再用同签名 APK 覆盖安装；有效配对可重新换票，已撤销的设备需重新扫码。

## 应用锁和权限

先设置安卓安全锁屏。冷启动、进程重建或暂停满五分钟后须通过系统生物识别或设备凭据验证；取消或未设安全锁屏不展示业务内容。失焦时遮挡画面。应用锁只保护本机显示，不是服务器权限，不暂停推送或电脑上的工作；锁中点击通知要先解锁。

手机可继续普通工作会话、查看只读任务过程与交付成果、启动/暂停/继续任务、将已有日常事项转为任务。Inbox 授权只能批准本次或拒绝。**工作会话仍能在电脑执行命令，工作目录不是沙箱**。只配对本人控制的设备。详见[手机访问契约](../../docs/mobile-access.md)。

## 构建和安装

准备 Node.js ≥ 22.19、npm、JDK 21、Android SDK Platform 36 和 Platform-Tools。设置 `JAVA_HOME`、`ANDROID_HOME`，把 `$ANDROID_HOME/platform-tools` 加入 `PATH`。需要推送时先按下文放好 `google-services.json`。

在仓库根目录执行：

```sh
npm ci
npm run build
npm run android -w @multivac/mobile
```

最后一条命令构建内置连接页、同步 Capacitor 并生成调试 APK。手机开启 USB 调试，连接电脑并确认授权，再执行：

```sh
adb devices
adb install -r apps/mobile/android/app/build/outputs/apk/debug/app-debug.apk
```

也可将上述 APK 传到手机，允许对应来源安装后打开。仅供个人使用。网页更新后要在电脑重新构建并重启服务；原生功能或 Firebase 配置变更后需重新构建、安装 APK。

## 配对和长期登录

1. 在电脑仓库根目录运行 `npm start`（生产）或 `npm run dev`（开发）。确保远程访问已开启，手机和电脑的 Tailscale 已连接，防火墙允许手机访问 API 端口。
2. 在电脑**本机**打开 Multivac，进入「管理 → 通知渠道 → 手机设备」。填写电脑的 Tailscale IPv4 地址和实际 API 端口，例如生产 `http://100.64.0.8:4317`、开发 `http://100.64.0.8:4318`。不要使用开发网页端口 5173，不带路径或末尾斜杠；80 端口省略。若设置了 `MULTIVAC_REMOTE_ORIGIN`，须完全一致。
3. 点「生成配对码」，手机打开 APP，点「扫码配对」并允许相机权限。二维码含配对秘密，不要分享；两分钟有效，只能用一次，重新生成会替换旧码。
4. 配对后无需输入访问 token。设备登录 Cookie 有效期为 12 小时，APP 在到期或服务重启后自动换票；访问 token 仅用于更换后撤销该实例全部配对。关闭远程访问只暂停连接和投递。

**更换生效的访问 token 会使该实例原有配对失效**，恢复旧值也不会恢复已撤销的设备。换电脑或实例前，在手机「设置」中解除配对。手机丢失时，在电脑「手机设备」中撤销配对，阻止后续登录和推送。

## 可选：Firebase 手机推送

两端使用同一个 Firebase 项目。开启 Firebase Cloud Messaging HTTP v1 API，确保电脑能访问 Google 身份认证和推送服务，手机具备可用的 Google Play 服务。

- **手机构建端**：在 Firebase 项目中添加包名 `app.multivac.mobile` 的 Android 应用。将下载的非空配置放到仓库 `apps/mobile/android/app/google-services.json`，构建用户可读即可（建议 `chmod 600`）。`google-services.json` 不进 Git，需要推送时自行配置；文件缺失或为空时，APK 不含推送。不要把服务账号私钥放进 APK。
- **电脑服务端**：使用有权向该项目发送 FCM 消息的服务账号，下载其 JSON 私钥文件，保存为 `<数据目录>/private/fcm/service-account.json`。生产默认 `~/.multivac/private/fcm/service-account.json`，开发默认 `~/.multivac-dev/private/fcm/service-account.json`；显式 `MULTIVAC_DATA_DIR` 优先。不能用工作文件目录。两个配置文件都不要提交到 Git。

在 macOS 或 Linux 上，以运行服务的用户执行以下命令。请先替换源路径，开发环境改用 `.multivac-dev`。

```sh
data="${MULTIVAC_DATA_DIR:-$HOME/.multivac}"
mkdir -p "$data/private/fcm"
chmod 700 "$data/private" "$data/private/fcm"
install -m 600 /path/to/downloaded-key.json "$data/private/fcm/service-account.json"
```

在 Windows 上，默认生产数据目录为 `%USERPROFILE%\.multivac`。在本地 NTFS 数据目录内创建 `private\fcm`，将文件复制进去并核对权限。目录和文件须归运行服务的用户所有，仅允许该用户、SYSTEM 和本机管理员访问，目录权限须向子目录和文件继承。

各系统都要求 `private` 和 `fcm` 为真实目录。服务账号文件须为独立普通文件，无符号链接或额外硬链接，大小不超过 64 KiB。macOS 和 Linux 上的 `private` 和 `mobile` 目录权限须为 `0700`，`fcm` 目录不可由组或其他用户写入，服务账号文件权限须为 `0600`。

重新启动电脑服务并打开已配对 APP，允许通知。电脑「通知渠道 → 手机推送 · 设备名」中点「发送新编号测试」，在手机核对编号后确认收到，再开启推送。每台手机单独设置，与微信互不影响。

## 已知限制

- 仅接受 `100.64.0.0/10` 的 Tailscale IPv4，使用 HTTP。身份校验不加密网页和业务流量，依赖可信的 Tailscale 隧道和端点，不要将端口暴露到公网。电脑关机、休眠或关闭监听时，手机可能只能提示网络不通。
- 不支持新建工作会话、工作区终端、Git、设置管理或离线提交决定。语音需允许麦克风并在电脑配置转写；录音最长 180 秒，转写后由本人确认发送。
- 提醒文字会经过 Google，待处理数量通知不含事项内容。电脑离线或 Google 不可达会影响投递，超过 24 小时不补发。手机强行停止、后台限制及锁屏隐私设置会影响通知到达和显示。暂停或撤销不能收回已交给 Google 的在途通知。
