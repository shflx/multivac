# 语音输入

在本机打开「设置 → 能力 → 语音」，选择 DeepSeek，输入语音 API Key，启用后保存。全局 Multivac 和工作会话的输入框支持录音。点击麦克风开始录音，再点击停止按钮开始转写。结果填入光标位置，发送前可以编辑。转写期间可取消。

本机浏览器须允许麦克风，`localhost` 或回环地址可用 HTTP。远程浏览器登录已移除；[配对的安卓 APP](../apps/mobile/README.md) 使用系统麦克风权限和原生录音，经可信 Tailscale 隧道以 HTTP 提交到电脑转写，不需要浏览器录音权限。

## 服务端配置

- `MULTIVAC_SPEECH_PROVIDER` 选择服务商。默认值为 `deepseek`。
- `MULTIVAC_SPEECH_API_KEY` 提供语音专用密钥。配置任一语音环境变量后，环境配置优先，设置页为只读。启用前须提供有效密钥。
- 设置页保存的密钥位于数据目录的 `speech/auth.json`，权限为 `0600`。网页能力和会话模型使用各自的凭据。

录音最长 180 秒，转写接口最大接收 6 MiB 的 16 kHz 单声道 16 位 PCM WAV。DeepSeek 每段最多接收 110 秒。较长录音在靠近上限的安静处切分并按原顺序合并。转写一次处理一份录音，请求整体超时为 180 秒。

Multivac 仅在内存中处理录音，转写请求结束后释放音频。识别时，音频通过 HTTPS 发送给服务商。服务商的数据处理和计费适用其条款。转写结果进入现有草稿，沿用对话草稿的保存规则。

新增服务商时，实现 `TranscriptionProvider` 并在 `bootstrap/speech-provider.ts` 注册工厂和显示名称。设置页由服务端获取服务商列表。参见 [DeepSeek 语音识别文档](https://api-docs.deepseek.com/zh-cn/guides/asr/)。
