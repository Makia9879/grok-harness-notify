# pi 会话结束通知

**加载扩展不等于开启通知。** 只有在某个 pi 会话中执行 `/harness-notify on`，该会话的一轮任务停止自动续跑后，才会向指定 webhook 发一次 POST。其他会话不受影响。

## 安装与加载

适用于 pi 1.7.0、Node.js 22 或更高版本、支持 POSIX 文件权限的系统。不需要安装 npm 包。将本目录放在固定位置，保留 `pi/harness-notify.ts`、`notify.mjs`、`config.example.json` 的相对位置。

在本目录运行：

```sh
node notify.mjs --init
pi -e "$PWD/pi/harness-notify.ts"
```

要在其他工作目录启动任务，可以先在本目录执行 `ext="$PWD/pi/harness-notify.ts"`，切到任务目录后运行 `pi -e "$ext"`。`-e` 是额外加载，不会禁用其他扩展；不需要改动已有通知扩展或全局设置。

`--init`（或会话中的 `/harness-notify init`）会把无密钥模板复制到 `~/.config/harness-notify/config.json`，目录权限为 `700`，新文件权限为 `600`，已有文件不会被覆盖。占位配置不能投递。

**每个管家 Bot 实例使用自己的 webhook 地址，实例之间不共用。** 请在每台机器上分别编辑仓库外的 `~/.config/harness-notify/config.json`，将该机管家 Bot 实例的地址填入 `webhook_url`，按需填写 `headers`。仓库中的 `config.example.json` 只保留占位符。接收方无需鉴权时可用 `"headers": {}`。不要把实际 URL 或鉴权值粘贴到 pi 命令、聊天记录或仓库中。接收方应接受 JSON POST 并返回 2xx；使用 HTTPS，仅允许数字回环地址以 HTTP 自测。

如已有配置权限不符，执行：

```sh
chmod 700 "$HOME/.config/harness-notify"
chmod 600 "$HOME/.config/harness-notify/config.json"
```

## 管家如何只开启这一次

在任务所属 pi 会话中，**先开通知，再下发任务**。命令由扩展用 `pi.registerCommand` 注册，无需模型执行。

| 输入 | 效果 |
|---|---|
| `/harness-notify status`（或不带参数） | 分别显示会话开关、配置是否就绪。不回显配置内容，不访问 webhook。就绪只表示本地检查通过。 |
| `/harness-notify init` | 建立仓库外占位配置，保留已有配置；不会开启通知。 |
| `/harness-notify on` | 只为当前会话开启。不发测试消息，也不持久化开关。 |
| `/harness-notify test` | 开启时立即发送一条 `status: test` 的固定测试消息；关闭时不发送。 |
| `/harness-notify off` | 停止后续通知，清除缓存的输出。不撤回已经发出的请求。 |

使用 RPC 的 bot 可在同一 pi 进程的 stdin 发送 `{"id":"enable","type":"prompt","message":"/harness-notify on"}`，等到响应 `success: true` 且 `data.disposition` 为 `handled` 后再发送任务。不要把 slash 命令拼进任务正文。

**验证隔离：**在会话 A 执行 `on`，再打开同样加载扩展的会话 B；B 的 `status` 应为关闭。B 执行 `test` 或完成一轮任务都不应产生本扩展的 webhook 请求。A 执行 `off` 后也一样。开关只在扩展内存中：新建、切换、恢复、派生会话或重载扩展后均要重新开启。其他通知扩展原有的提醒不受此开关控制。

## 接收方会看到什么

只在 `agent_settled` 投递自动通知，不在可能随后重试、压缩或继续执行的 `agent_end` 投递。`message_end` 仅用于在本轮内记住最近一条助手消息的停止原因和可见文本；后续重试结果会替换旧结果。

| `status` | 判断依据（中止优先） |
|---|---|
| `aborted` | `agent_settled.aborted` 为真，或最后助手消息以 `aborted` 停止。 |
| `failed` | 最后助手消息的 `stopReason` 为 `error`。单个工具报错可能已经恢复，不单凭它判定整轮失败。 |
| `truncated` | `stopReason` 为 `length`，输出可能不完整。 |
| `waiting_input` | 正常 `stop` 且已 settled，即本轮结束、可以再输入；不是名为「等待输入」的官方事件，也不表示业务任务已成功。 |
| `idle_unknown` | 已 settled，但缺少明确的终止原因；不猜测成功或失败。 |

没有统一的失败事件。进程被强杀、启动失败等未到 `agent_settled` 的情况无法通知。该扩展不监视执行途中弹出的交互对话框。

请求体包含 `session_id`、`status`、`cwd`、`log_path`（pi 会话日志路径；内存会话为 `null`）和 `output_tail`（最后助手可见文本的末尾，最多 4096 个 UTF-16 码元中的最后五行，无文本为空数组）。不读取或上传日志文件，不提取思考块、工具参数或鉴权头作为正文。**可见文本和路径仍可能敏感**，只对受信任的接收端开启。请求不跟随重定向，不自动重试；投递失败不会改变任务状态。

## 脚本接口与离线自检

`node notify.mjs` 无参数时静默退出；`--init` 创建模板，`--check` 只做本地检查。`--send` 是一次调用的显式发送许可：从标准输入读 JSON（`session_id`、`status`、`cwd`、`log_path`、`output`），裁剪输出并发送。扩展只在当前会话已开启时传入 `--send`。退出码 0 表示所请求的操作成功，非 0 表示失败，诊断不含 URL、响应正文或鉴权值。

在本目录运行 `node --test tests/smoke.mjs`。它在临时 HOME 中启动真实 pi RPC，用回环 HTTP 服务返回固定文本并记录 webhook 请求，验证命令、会话隔离、状态及实际 POST。不读日常会话配置，不调用远端模型，不需要真实密钥。

官方参考：[Extensions](https://docs.pi.dev/latest/extensions) · [Configuration](https://docs.pi.dev/latest/configuration)。

Codex 与 Claude Code 暂不接入，以后再说。
