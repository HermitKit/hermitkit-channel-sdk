# @hermitkit/hermitkit-channel-sdk

面向 Agent 框架的、与宿主框架无关的 HermitKit 小程序 Channel SDK。它封装了 iLink Bot 的小程序扫码登录、长轮询收消息、文本/媒体发送、CDN 加解密和实时流式消息。SDK 不依赖任何 Agent 框架，可用于实现 DSH、OpenClaw 或其他框架的小程序插件。

开发新插件先阅读 [Agent 接入指南与功能最佳实践](docs/agent-integration-guide.md)，确认 Agent 能力、接入步骤和各项功能的实现方式；再按 [插件接入注意事项](docs/plugin-developer-notes.md) 验证绑定、去重和同步生命周期。模型字段见 [会话与模型协议](docs/session-models.md)。

对外 API 统一使用 `HermitKitClient`、`createHermitKitClient` 等 HermitKit 命名，不再提供旧品牌名称的兼容别名。已有插件升级时需要同步修改导入及调用。默认域名、HTTP 请求头、协议字段、账号 ID 和状态目录不因展示名称而改写。

## Agent 需要具备什么能力

| 接入目标 | Agent / 插件需要提供的能力 |
| --- | --- |
| 基础消息转发 | 程序化提交消息、取得回复、识别成功/失败/取消，管理回复所属的用户和回合。 |
| 小程序会话操作 | 稳定的本地会话 ID、枚举历史会话、创建会话、实际应用权限；通过 `SessionProvider` 提供，并由插件启用会话。单会话 Agent 可提供固定会话，对不支持的操作明确报错。 |
| 历史与自动同步 | 读取包含用户和 Agent 的完整历史，提供稳定消息 UID 和原始毫秒时间；插件实现调度、水位、重试及重绑隔离。 |
| 模型与思考等级 | 读取真实模型目录、当前会话设置，并能对指定会话应用和持久化选择。 |
| 流式及完成提醒 | 提供文本/思考/工具事件与可靠的整轮完成信号；全部回复发送完成后调用 `client.completeTurn()`。 |

SDK 不负责启动 Agent、扫描宿主会话、运行 Agent 工具或定时读取历史。接入指南给出了最小接入与完整接入的差异，以及能力不足时的处理方式。

## 能力

- 使用 HermitKit 小程序扫描终端二维码登录，也支持拆分为“获取二维码 + 等待登录”的 Web UI 流程。
- 长轮询接收文本和媒体消息，仅保存同步游标，`context_token` 只随当前消息传递。
- 发送文本、图片、视频、文件和输入状态。
- 发送 `thinking`、`result`、工具调用和压缩事件等流式节点。
- 支持多账号凭据、设备 ID、游标和上下文的本地持久化。
- 支持一个 Bot 绑定多个 Agent 会话，并通过 `cmd_session` 控制协议管理会话。
- 对外导出高层 `HermitKitClient` 以及底层 API、CDN、协议类型和流式管线，便于定制框架适配层。


## 运行要求

- Node.js 22 或更高版本。
- 从源码构建、运行测试和 TypeScript 示例时使用 Node.js 24 LTS。
- 本包是 ESM 包，请使用 `import`。
- `silk-wasm` 是可选依赖，安装成功时可用于 SILK 语音转码。

## 安装

```bash
npm install @hermitkit/hermitkit-channel-sdk
```

## 快速开始

```ts
import { createHermitKitClient } from "@hermitkit/hermitkit-channel-sdk";

const client = createHermitKitClient({
  stateDir: "/var/lib/my-agent/hermitkit",
  botAgent: "MyAgent/1.0.0",
});

// 首次运行在终端显示二维码，请用 HermitKit 小程序扫描。
// 登录后 SDK 会持久化凭据。
if (!client.configured) {
  await client.login({ source: "my-agent" });
}

await client.start({
  onMessage: async (message) => {
    await client.sendText(message.from, `收到：${message.text ?? "[媒体消息]"}`, {
      groupId: message.groupId,
      contextToken: message.contextToken,
      sessionId: message.sessionId,
    });
  },
  onError: console.error,
});

// start() 在监听启动后即返回。进程关闭时调用：
process.once("SIGINT", () => {
  void client.stop();
});
```

## 运行示例

仓库内置了一个流式 Echo Agent。它会先逐字发送 `thinking`，再发送最终 `result`：

该示例用于验证频道收发，不包含完整会话管理和历史同步。正式 Agent 的长任务应采用 [非阻塞监听示例](examples/nonblocking-listener.ts)，避免阻塞后续控制命令。

```bash
npm install
npm run example
```

首次启动时，请打开 HermitKit 小程序并扫描终端二维码。终端出现“消息监听已启动”后，进程保持运行是正常现象；此时可以在小程序中向 Agent 发送消息。按 `Ctrl+C` 退出。

## 创建客户端

```ts
const client = createHermitKitClient(options);
```

`HermitKitClientOptions` 参数：

| 参数 | 类型 | 默认值 | 作用 |
| --- | --- | --- | --- |
| `token` | `string` | 本地账号凭据 | 直接提供 Bot Token。只在当前客户端内使用，不会因此自动写入账号文件。 |
| `baseUrl` | `string` | `https://hermitkit.weixin.qq.com` | iLink HTTP/WS API 地址。通常不需设置；配置、账号缓存或登录回包中的旧网关域名会自动转换为此域名。 |
| `appBaseUrl` | `string` | `https://hermitkit.weixin.qq.com` | HermitKit AppSvr 网关，供历史导入、完成通知、主动解绑、心跳上报和查询使用；其余协议接口走 `baseUrl`。 |
| `cdnBaseUrl` | `string` | `https://novac2c.cdn.weixin.qq.com/c2c` | 媒体上传和下载的 CDN 基础地址。 |
| `botAgent` | `string` | `HermitKit` | 写入请求 `base_info.bot_agent` 的 Agent 标识，推荐格式为 `Name/Version`。 |
| `routeTag` | `string \| number` | 无 | 可选路由标签，写入 `SKRouteTag`。非空的 `GROUP_KEY` 环境变量优先。 |
| `accountId` | `string` | 第一个已登录账号或 `default` | 指定要使用的本地账号。原始 iLink ID 会被转成安全的文件名。 |
| `userId` | `string` | 扫码账户保存的 `userId` | 绑定用户的 ilink user_id，用于查询用户心跳及主动解绑。插件有自己的绑定记录时推荐显式提供；仅传 bot token、且无扫码缓存时必须提供。 |
| `stateDir` | `string` | `$HERMITKIT_STATE_DIR` 或 `~/.hermitkit` | SDK 状态根目录。该配置在进程内全局生效，同一进程的客户端应共用一个值。 |
| `downloadInboundMedia` | `boolean` | `true` | 是否在回调前下载并解密入站媒体。 |
| `saveMedia` | `SaveMediaFn` | SDK 本地存储 | 自定义媒体落盘函数，适合对接宿主框架的文件系统。 |
| `filterMarkdown` | `boolean` | `true` | 发文本前是否过滤小程序消息组件不兼容的 Markdown。 |
| `sessionProvider` | `SessionProvider` | 无 | 提供本地会话列表、创建会话、权限设置和（可选）历史读取能力；配置后 SDK 自动处理 `cmd_session` 控制消息。 |

`stateDir`、`botAgent` 和 `routeTag` 的底层默认配置是进程级的。如果同一进程管理多个账号，应使用相同状态目录和协议标识配置。

### 测试环境路由

启动 Agent 时设置 `GROUP_KEY=41066` 即可使用测试环境 `g41066`。值填数字，不加 `g` 前缀。切换环境后重启 Agent，让新的 WebSocket 握手也使用该路由。

SDK 会在 HTTP 请求、WebSocket 握手和流式请求、CDN 上传下载及远程媒体下载中同时发送 `SKRouteTag: 41066` 和 `Server_Group_Key: 41066`。SDK 会去掉值两端的空白。变量未设置或仅含空白时，继续使用原来的 `routeTag` 配置，不添加 `Server_Group_Key`。

## 登录

### 终端登录

```ts
await client.login({
  source: "dsh",
  timeoutMs: 8 * 60_000,
  verbose: true,
  abortSignal,
});
```

`login()` 会获取二维码、在终端显示，并等待扫码确认。成功后会更新 `client.accountId`/`client.token` 并持久化凭据。

### Web UI 登录

```ts
const qr = await client.loginWithQrStart({ force: true, source: "dsh" });
if (!qr.qrcodeUrl) throw new Error(qr.message);

// 将 qr.qrcodeUrl 渲染成二维码，供 HermitKit 小程序扫描。
const result = await client.loginWithQrWait({
  sessionKey: qr.sessionKey,
  timeoutMs: 8 * 60_000,
  onQrCode: async (newUrl) => {
    // 二维码过期并刷新时，替换 UI 中的二维码。
  },
  onVerifyCode: async (prompt) => {
    // 由 UI 询问用户并返回验证码。
    return await askUser(prompt);
  },
  onStatus: (status) => console.log(status),
  abortSignal,
});

if (!result.connected && !result.alreadyConnected) {
  throw new Error(result.message);
}
```

二维码生成和刷新仍使用 `https://weclaw.weixin.qq.com`，二维码状态轮询使用 `baseUrl`（默认为 `https://hermitkit.weixin.qq.com`）。CDN 地址保持不变。

获取二维码时，由插件通过可选的 `source` 传入当前 Agent 的名称，例如 DSH 传 `"dsh"`、Codex 传 `"codex"`、Hermes 传 `"hermes"`。`client.login()`、`client.loginWithQrStart()` 和底层 `startHermitKitLoginWithQr()` 均支持此参数。SDK 会在返回的二维码链接中加入 URL 编码后的 `source`，例如 `https://weclaw.weixin.qq.com/...?...&source=dsh`；已有同名参数会被替换，其他参数和链接片段保留。未传或只传空白时不添加参数，二维码过期或验证码失败后自动刷新时继续保留来源。相同账号仅在 `source` 与 `multisession` 均一致时复用已有二维码。

需要使用多会话绑定模式时，在获取二维码时传入 `multisession: true`；返回的二维码链接会追加 `multisession=1`：

```ts
const qr = await client.loginWithQrStart({ force: true, multisession: true });
```

`HermitKitLoginWaitOptions` 参数：

| 参数 | 类型 | 默认值 | 作用 |
| --- | --- | --- | --- |
| `timeoutMs` | `number` | `480000` | 整个等待登录流程的最长时间。 |
| `verbose` | `boolean` | `false` | 是否输出更多登录过程信息。 |
| `onVerifyCode` | `(prompt) => Promise<string>` | 终端读取 | 需要验证码时获取用户输入。Web 集成应当提供。 |
| `onQrCode` | `(url) => void \| Promise<void>` | 无 | 二维码刷新时回调，用于更新 UI。 |
| `onStatus` | `(status) => void \| Promise<void>` | 无 | 接收 `wait`、`scaned`、`confirmed`、`expired` 等扫码状态。 |
| `abortSignal` | `AbortSignal` | 无 | 取消正在等待的登录流程。 |

## 主动解绑

用户主动解绑频道时调用：

```ts
await client.logout();
// 成功后清除插件自己的绑定并停止自动同步，更新 UI。
```

`logout()` 使用当前 bot token，向 `appBaseUrl` 的 `/ilink/ilinkapp/weclaw/mini/WeClawLogout` 发送 `{"userid":"绑定用户的 ilink user_id"}`。服务端将绑定关系的 `more.logout` 置为 `true`，SDK 在成功后停止当前客户端。用户 ID 依次取 `client.logout(userId)` 的显式参数、创建客户端时的 `userId` 配置、扫码账户缓存；缺少用户 ID 或显式参数为空时直接抛错。接口幂等，不删除 SDK 凭据和会话映射。

业务错误、网络错误或无效回包会抛出异常，不自动重试；失败时保留插件绑定，允许用户重试。普通退出、插件卸载和进程重启只调用 `stop()`，不调用 `logout()`。不要把解绑放在通用的退出清理钩子中。

## 接收消息

```ts
await client.start({
  onMessage: async (message) => {
    console.log(message.from, message.text, message.media);
  },
  onStatus: (status) => console.log(status.running, status.lastError),
  onError: (error) => console.error(error),
});
```

`start()` 启动后台长轮询并很快返回，不会等到监听结束。可以用 `await client.waitUntilStopped()` 等待当前监听循环，用 `await client.stop()` 取消正在进行的 HTTP 长轮询和重试等待、关闭流连接并发送停止通知。停止发生在启动通知期间时，也会取消该请求并阻止旧监听启动；停止通知使用独立超时，进行中的历史同步仍会等待完成。

`InboundMessage` 字段：

| 字段 | 类型 | 作用 |
| --- | --- | --- |
| `from` | `string` | 发送者的 iLink 用户 ID，也是回复时的 `to`。 |
| `sessionId` | `string?` | 入站消息所属的 iLink 会话；回复时可作为发送选项传回。 |
| `localSessionId` | `string?` | SDK 根据 `sessionId` 反向解析出的 Agent 本地会话 ID。 |
| `text` | `string?` | 从协议消息中提取的文本。 |
| `media` | `InboundMedia[]` | 成功下载并保存的附件，按协议顺序排列。 |
| `mediaPath` | `string?` | 第一个媒体文件路径的便捷字段。 |
| `mediaType` | `string?` | 第一个媒体的 MIME 类型。 |
| `contextToken` | `string?` | 本次消息的上下文 Token，回复时原样传回。 |
| `groupId` | `string?` | 入站 `group_id`，群消息回复时原样传回。 |
| `typingTicket` | `string?` | 发送输入状态所需的 Ticket。 |
| `raw` | `HermitKitMessage` | 未简化的原始协议消息。 |
| `ts` | `number?` | 消息创建时间，单位毫秒。 |

`InboundMedia.kind` 可为 `image` / `voice` / `file` / `video`；其他字段为 `path`、`mimeType`、可选 `fileName` 和对应的原始 `MessageItem`。

## 发送文本和媒体

```ts
await client.sendText(to, "hello", { groupId, contextToken });
await client.sendImage(to, "/tmp/photo.png", { text: "图片说明", groupId, contextToken });
await client.sendVideo(to, "/tmp/demo.mp4", { groupId, contextToken });
await client.sendFile(to, "/tmp/report.pdf", { groupId, contextToken });

await client.sendTyping(to, "typing", typingTicket);
await client.sendTyping(to, "cancel", typingTicket);
```

`sendImage()`、`sendVideo()` 和 `sendFile()` 都使用同一套媒体上传实现，也可直接调用 `sendMedia()`。省略 `typingTicket` 时，`sendTyping()` 会先从服务端获取。

`HermitKitSendOptions` 参数：

| 参数 | 类型 | 作用 |
| --- | --- | --- |
| `contextToken` | `string` | 仅使用调用者显式提供的当前消息 Token。 |
| `groupId` | `string` | 群消息回复写入 `msg.group_id`。私聊省略。 |
| `sessionId` | `string` | 指定 iLink 会话，实际发送到协议字段 `msg.session_id`；通常直接使用入站消息的 `message.sessionId`。 |
| `rootId` | `bigint \| string` | 将消息挂到指定的流或消息根节点。普通适配层通常不需手动设置。 |
| `clientId` | `string` | 由调用方指定幂等的客户端消息 ID。 |
| `pieceRootId` | `bigint` | 媒体/流式 piece 的根 ID，供底层适配场景使用。 |

SDK 接收网关投递的普通消息和控制命令，取消 `allowFrom` 过滤。请在网关控制允许访问 bot 和会话的发送人。绑定用户仍用于心跳和解绑。

回复时从同一条入站消息传入 `groupId` 和 `contextToken`。SDK 不缓存、不落盘、不恢复 `context_token`，未提供时省略该字段。已移除 token 缓存读写接口，旧版缓存文件不会被读取。控制回包由 SDK 自动透传这两个字段。

## 多会话

小程序使用 iLink `session_id` 区分 Agent 下的多个会话。插件开发者提供本地会话管理器：

```ts
const client = createHermitKitClient({
  token,
  sessionProvider: {
    getModelInfo: async () => agent.getModelInfo(),
    listSession: async () => agent.listSession(),
    createSession: async (workDir, options) => agent.createSession(workDir, options),
    setModel: async (localSessionId, options) => agent.setModel(localSessionId, options),
    setAccess: async (localSessionId, access) => agent.setAccess(localSessionId, access),
  },
});
```

`SessionProvider` 的 `SessionInfo` 字段为 `localSessionId`、`workDir`、`desc`、`updateTime` 和 `access`，可提供当前会话的 `model`、`reasoningLevel`。`access` 的取值为 `0`（只读）、`1`（workspace 写）或 `2`（完全控制）。SDK 会自动处理固定协议会话 `cmd_session` 上的 `list_session` / `create_session` / `set_access` / `set_model` / `sync_msgs` / `sync_heat` 控制消息，不会把控制消息传递给 `onMessage`。

`set_access` 使用协议 `sessionid` 指定会话，SDK 会将它反查为 `localSessionId` 后调用 `SessionProvider.setAccess(localSessionId, access)`，成功时返回 `set_access_resp`。

插件在整轮 Agent 处理及全部回复发送完成后调用 `client.completeTurn(to, { sessionId })`，SDK 立即在后台调用 `WeClawSessionComplete`，服务端判断用户在线状态。通知设置保存在服务端，插件无需接收设置命令或保存票据。流式、普通文本、媒体和文字兜底共用这个入口；`stream.end()` 本身不报告整轮完成。已有插件升级 SDK 后也需要增加这次调用。

```ts
await client.sendText(to, answer, { sessionId, groupId, contextToken });
client.completeTurn(to, { sessionId });
```

`completeTurn()` 使用本轮的收件人和已启用的协议会话 ID，同步返回 `void`，SDK 立即在后台报告完成。请求体仅为 `{ session_id }`，携带 bot token，默认超时 1 秒。用户在线判断由服务端处理：小程序前台每 3 秒调用 `WeClawBeat`，服务端以 5 秒阈值判断，必要时通过 MQ 延迟复查。仅网络失败或超时退避重试，业务错误、HTTP 错误及无效回包不重试；停用会话、停止或重新绑定会取消相关上报和重试。收到 `cmd_session` 心跳不会取消完成上报。

插件应在所有发送成功后每轮调用一次，取消、发送失败和旧绑定回调不调用。Agent 执行失败但已经向用户完整交付最终错误回复时，也可以标记本轮输出完成。不要在无条件执行的 `finally` 中调用。

具体时序和请求格式见 [对话完成接口](docs/session-complete.md)，小程序设置通知的流程见 [小程序接入文档](docs/miniprogram-session-complete-guide.md)。

`cmd_session` 收到可解析但不支持的 `action` 时，SDK 将原命令名加上 `_resp` 作为回包 `action`，`ret` 为 `1002`，`errmsg` 为 `"unknown_cmd"`。例如收到 `{ "action": "cmd1" }`，向原发送者回复 `{ "action": "cmd1_resp", "ret": 1002, "errmsg": "unknown_cmd" }`，沿用入站上下文，不转发给 Agent。该回包不要求插件实现 `SessionProvider`。

### 获取会话列表（摘要协议）

模型信息随 `list_session_resp.model_info` 返回并纳入同一摘要，不增加模型查询命令。详细字段与兼容规则见 [会话模型与思考等级协议](docs/session-models.md)。

该文档也说明小程序的列表缓存、模型展示、创建参数和兼容处理。

`list_session` 的请求和响应通过 `cmd_session` 传输，使用同名字符串字段 `digest` 判断列表是否发生变化。摘要计算和比对由 SDK 统一处理，DSH、Codex 等插件继续提供 `SessionProvider` 数据，无需各自实现摘要逻辑。

首次请求或本地没有列表缓存时，不传摘要；传空字符串也表示请求完整列表：

```json
{
  "action": "list_session"
}
```

请求摘要缺失、为空或与当前摘要不同时，成功响应返回完整的 `sessions`、`workspaces` 和当前摘要。以下示例中的 `摘要A` 代表实际的 SHA-256 摘要字符串：

```json
{
  "action": "list_session_resp",
  "ret": 0,
  "errmsg": "",
  "digest": "摘要A",
  "model_info": {
    "default_model": "model-a",
    "models": [
      { "id": "model-a", "name": "模型 A", "reasoning_levels": ["low", "high"], "default_reasoning_level": "low" }
    ]
  },
  "sessions": [
    {
      "sessionid": "session-001",
      "work_dir": "/project/demo",
      "desc": "示例会话",
      "update_time": 1793100000000,
      "access": 1,
      "archived": false,
      "origin": "user",
      "blank": false,
      "model": "model-a",
      "reasoning_level": "high"
    }
  ],
  "workspaces": [
    {
      "id": "workspace-001",
      "title": "demo",
      "path": "/project/demo",
      "created_at": 1793000000000,
      "session_ids": ["session-001"]
    }
  ]
}
```

后续请求携带本地列表缓存对应的摘要：

```json
{
  "action": "list_session",
  "digest": "摘要A"
}
```

请求摘要与当前摘要相同时，两个列表均返回空数组，但仍正常返回当前摘要和成功状态：

```json
{
  "action": "list_session_resp",
  "ret": 0,
  "errmsg": "",
  "digest": "摘要A",
  "sessions": [],
  "workspaces": []
}
```

摘要相同时省略 `model_info`；旧插件没有实现 `getModelInfo()` 时，完整响应返回 `model_info: null`。模型信息在零会话时仍正常返回。

摘要与缓存规则：

- 摘要覆盖经过权限过滤、协议会话 ID 映射和字段默认值处理后的 `sessions`、`workspaces` 和 `model_info`。模型目录、支持等级、默认值、会话模型或等级变化都参与摘要，即使会话 `update_time` 不变也会更新摘要。
- 计算前按 `sessionid` 稳定排序会话、按 `id` 稳定排序工作区和模型，并排序每个工作区的 `session_ids` 及模型的等级集合；对象字段按固定顺序序列化。排序只作用于摘要计算，完整响应保留插件返回顺序。对规范化后的 `{ sessions, workspaces, model_info }` 的 UTF-8 JSON 计算 SHA-256，使用 64 位小写十六进制字符串。`action`、`ret`、`errmsg` 和 `digest` 自身不参与计算，也不加入请求时间等易变值。
- 小程序按绑定的 bot 分别保存会话、工作区、模型信息和对应摘要，只有持有完整快照时才携带摘要。缓存丢失或重新绑定后，不传摘要以重新获取完整列表。
- 成功响应摘要相同时，保留会话、工作区和模型信息；摘要不同时，用完整响应整体替换缓存并保存新摘要，包括模型目录变空或 `model_info` 变为 `null`。不能仅凭空数组判断“无变化”。
- 失败响应不更新列表或摘要缓存。老小程序不传摘要，继续收到完整列表；新小程序收到不带 `digest` 的旧 SDK 响应时，按原有完整列表处理，并清除该 bot 缓存的摘要。

### 创建时选择模型和思考等级

插件实现 `getModelInfo(): Promise<AgentModelInfo>`，返回 `models: [{ id, name, reasoningLevels, defaultReasoningLevel? }]` 和可选 `defaultModel`。模型和等级 ID 由 Agent 提供，SDK 不设置固定枚举。

```json
{
  "action": "create_session",
  "sessionid": "session-new",
  "work_dir": "/project/new",
  "model": "model-a",
  "reasoning_level": "high"
}
```

SDK 调用 `createSession(workDir, { model, reasoningLevel })`。两项都省略时仍调用 `createSession(workDir)`；只传模型时使用该模型默认等级，只传等级时由插件解析默认模型。显式非法参数返回 `1001`，原生创建失败返回 `1005`；旧插件不支持指定参数时返回 `1010`，默认创建继续兼容。成功响应仍返回 `sessionid`，实际配置通过下一次会话列表读取。

### 更新会话模型和思考等级

插件实现可选的 `setModel(localSessionId, options: SetModelOptions): Promise<void>`，其中 `model` 必填、`reasoningLevel` 可选。调用方发送：

```json
{
  "action": "set_model",
  "sessionid": "已绑定的协议会话 ID",
  "model": "model-a",
  "reasoning_level": "high"
}
```

省略等级时使用所选模型的默认等级。只改等级时仍传当前模型；仅修改目标会话，后续模型请求生效。插件须应用并持久化选择后再返回，不修改全局默认配置。成功返回 `set_model_resp`、`ret: 0` 和 `sessionid`，最终配置及更新后的摘要通过 `list_session` 获取。

参数或组合无效返回 `1001`，会话未绑定返回 `1003`，插件未适配返回 `1010`，查询或更新失败返回 `1011`。模型目录已提供不代表旧插件必然实现了 `setModel`。

### 同步历史会话

实现可选的 `SessionProvider.listHistoryMessages(localSessionId)` 后，SDK 会处理 `sync_msgs` 控制消息：

1. 反查 `sessionid` 对应的本地会话，校验通过后回复 `sync_msgs_resp`（`status: "start"`）；
2. 之后在后台上传，不阻塞 `getUpdates` 长轮询：调用 `listHistoryMessages` 读取历史，按 `create_time_ms` 升序，按条数（40）和序列化大小（512 KiB）分批调用 `importHistoryMsgs`；
3. 任一批次 `errcode` 非 0 立即停止，不在 SDK 内重试；
4. 全部成功回复 `status: "finish", result: "success"`，否则回复 `result: "fail"`（`ret` 1009）。失败后由小程序重新发起 `sync_msgs`，已写入的消息服务端会跳过。

`client.stop()` 会等待进行中的同步回复 `finish` 后再退出。

`client.start()` 后，SDK 使用当前 bot token 立即上报和查询一次心跳，之后通过 `appBaseUrl` 每 **3 秒**调用 `WeClawBeat`（正文 `{}`），每 **2 秒**调用 `WeClawGetLastBeat`（正文 `{"id":"绑定用户的 ilink user_id"}`）。上报记录 bot 在线状态；查询读取用户在线状态。绑定用户默认取扫码账户保存的 `userId`，仅使用 bot token 且无扫码缓存时通过 `createHermitKitClient({ token, userId })` 提供。缺少用户 ID 时仅上报 bot 心跳，不发查询。

`client.lastSyncHeartbeatAt` 的唯一来源是 `WeClawGetLastBeat` 回包的 `data.last_beat_ms`，保留服务端毫秒时间戳。尚未查到心跳或服务端返回无记录时为 `undefined`；查询失败保留上一次成功值，让它自然过期。停止、重新绑定或消息监听结束时取消定时器和在途请求，并清空缓存；重新启动后重新查询。插件可在定时同步前检查该值，不存在或距今超过 60 秒时跳过定时同步。主动 `sync_msgs` 全量同步不受此限制。

小程序在前台每 3 秒以用户登录态调用 `WeClawBeat`，供 SDK 查询。`cmd_session`（包括 `sync_heat`）不再刷新心跳；旧 `sync_heat` 仍被接收，不回复、不转发给 Agent，也不触发历史上传。

历史上传使用 `JSON → gzip → Base64`：SDK 将 `messages` 数组序列化为 UTF-8 JSON，使用 gzip 等级 6 压缩后做一次 Base64 编码，请求体为 `{ session_id, encoded: true, compression: "gzip", encoded_messages }`。调用 `client.importHistoryMsgs(sessionId, messages)` 时仍传普通消息数组，无需自行压缩或编码。实际上传使用异步 gzip；同步的 `buildImportHistoryRequest` 生成相同编码格式，便于调试和 curl 重放。512 KiB 分批大小按压缩前的消息计算。

上传地址为 `POST /ilink/ilinkapp/weclaw/mini/WeClawImportHistoryMsgsNew`（cmdid `29349`），写入原生消息的 TableKV + TTLKV，通过 `WeClawGetMsgsByTime` 读取。旧的 `WeClawImportHistoryMsgs`（cmdid `27570`）恢复写入独立历史 TTLKV，供旧调用方继续使用；新版 SDK 的上传和请求预览均使用新地址。

服务端须先支持 `compression: "gzip"`：HTTP JSON 转 protobuf 时会自动 Base64 解码 `encoded_messages`，业务层再 gzip 解压并解析消息数组；gzip 解压后的 JSON 上限为 16 MiB。服务端继续兼容明文 `messages`，以及缺省 `compression` 或取值 `"none"` 的仅 Base64 请求。升级时先更新服务端，再更新 SDK。

请求不合法时不回复 `start`，直接回复 `finish` + `fail`：缺少 `sessionid`（1001）、会话未绑定（1003）、同一会话已有同步在进行（1008）、未实现 `listHistoryMessages`（1099）。

`listHistoryMessages` 返回的每条消息需要带稳定的 `client_id`。服务端去重涉及发送者身份与 clientid，目标 bot 或 `session_id` 改变不能代替 ID 隔离；重新绑定时必须处理旧 ID 关联和同步水位。当前绑定收到的用户消息应复用原始 clientid，其他历史使用绑定范围内稳定的 ID。上传返回成功也可能是重复消息被忽略，详见 [插件接入注意事项](docs/plugin-developer-notes.md)。

插件开发者可以管理本地会话与协议会话的绑定：

```ts
const sessionId = await client.enableSessionId(localSessionId);
await client.disableSessionId(localSessionId);
const enabledSessionId = client.getSessionId(localSessionId);

await client.sendText(to, text, { sessionId: enabledSessionId, groupId, contextToken });
```

绑定会按账号持久化。`disableSessionId()` 不会删除已有协议会话；重新启用时会复用原 `sessionId`。入站消息会同时提供 `sessionId` 和 `localSessionId`；未知或已禁用的显式协议会话不会进入 `onMessage`。未携带 `session_id` 的旧消息仍按旧版默认行为传递。

## 流式输出

流式 WebSocket 断开后会按 1 秒起步、最长 30 秒的退避间隔自动重连。TLS 握手或连接创建失败通过当前请求返回错误，连接状态会清理以允许后续重试；后台重连失败由 SDK 记录，不产生未处理的 Promise 拒绝。

推荐接入方显式开启 `buffered: true`，由 SDK 统一处理文本缓冲和批量发送。

```ts
const stream = await client.createStream(to, {
  groupId,
  contextToken,
  sessionId,
  buffered: true,
});

try {
  await stream.sendThinking("正在查询", { end: false });
  await stream.sendThinking("正在查询天气", { end: true });

  await stream.sendToolCallStart({
    toolName: "weather",
    toolCallId: "call-1",
    args: { city: "深圳" },
  });
  await stream.sendToolCallResult({
    toolCallId: "call-1",
    result: "晴，30℃",
  });

  await stream.sendResult("深圳", { end: false });
  await stream.sendResult("深圳今天晴，30℃。", { end: true });
  await stream.end();
  client.completeTurn(to, { sessionId });
} catch (error) {
  await stream.abort(String(error));
  throw error;
}
```

### 快照语义

`sendThinking()` 和 `sendResult()` 每次接收的是“当前完整文本快照”，而不是单次新增的字符：

```ts
await stream.sendResult("a");
await stream.sendResult("ab");
await stream.sendResult("abc", { end: true });
```

SDK 会自动计算增量，线上实际发送 `a`、`b`、`c`。建议快照单调增长；如果新快照不以上一个快照开头，SDK 会把新快照当作当次更新，并在 `end` piece 中写入最终全量。

`sendResult(text, { end: true })` 会使用相同的 ID 持久化一条最终 TEXT 消息，因此不要再对同一结果调用 `client.sendText()`，否则用户会收到重复消息。

如果要实现“先显示思考摘要 A，再显示最终答案 B”，应先用 `sendThinking(A, { end: true })`，然后用 `sendResult(B, { end: true })`。两者是独立节点，不需要把 A 包含在 B 中。

### SDK 缓冲发送

**推荐流式接入方开启 `buffered: true`**，合并高频文本更新并批量发送，减少网络请求对 Agent 输出处理的影响。该选项默认是 `false`，需主动传入 `true`。开启后，普通更新在 SDK 接收数据后返回，网络发送由 SDK 在后台按顺序执行：

```ts
const stream = await client.createStream(to, {
  groupId,
  contextToken,
  sessionId,
  buffered: true,
});

try {
  // 输入仍然是完整快照；buffered 不改变文本参数的含义。
  await stream.sendResult("A");
  await stream.sendResult("AB");
  await stream.sendResult("ABC", { end: true });
  await stream.end();
  client.completeTurn(to, { sessionId });
} catch (error) {
  await stream.abort(String(error));
  throw error;
}
```

- 正文和思考由 SDK 按 **40 个 Unicode 码点或 100ms** 刷出。100ms 从未发送文本首次进入缓冲开始计算，后续小增量不会不断延后截止时间。插件可删除自己的字符阈值、分片和定时刷出逻辑，直接提交最新快照。
- 分片准备好后立即进入发送队列；有积压时每次请求最多合并 10 片，并按约 16KiB 的编码后负载预算限制批次。单个完整结束帧或工具结果可单独超过该预算，沿用原有单帧协议。同一条流只执行一个数据发送请求，不为凑满批次额外等待。
- 切换正文/思考或发送工具、压缩、底层 piece 时，SDK 先刷出并关闭当前文本节点，保持事件顺序。`end: true` 等待当前节点发送和必要落库完成；`end()` 等待所有节点完成，再发送结束信令。`persistItem()` 也会先等待已缓冲的内容完成发送。
- 输入快照应单调增长。如果结束调用提供了修正后的完整终稿，缓冲模式通过结束帧的 `full` 校准最终内容，避免再把整段终稿追加为增量。
- 后台发送失败会使用原分片及序号重试，最多 3 次；持续失败会在后续调用或 `end()` 中抛出。调用方必须等待 `end: true` / `end()` 并处理异常。`abort()` 会清除未发送文本的定时器和排队分片。
- `persist: "manual"` 的职责保持不变：插件仍使用 `persistItem()` 和历史导出一致的 `client_id` 自行持久化。

### 流对象方法

| 方法 | 作用 |
| --- | --- |
| `sendThinking(text, { end? })` | 发送用户可见的思考/过程摘要快照。 |
| `sendResult(text, { end? })` | 发送结果快照；`end: true` 时完成并持久化当前结果节点。 |
| `sendToolCallStart({ toolName, toolCallId, args? })` | 发送工具调用开始事件。 |
| `sendToolCallResult({ toolCallId, result? })` | 发送工具调用结果。 |
| `sendToolCall(params)` | 依次发送一次工具的开始与结果。 |
| `sendToolProgress({ toolCallId, itemKind, ... })` | 发送 `command` 或 `patch` 类型的工具进度。 |
| `sendCompaction("start" \| "end")` | 发送上下文压缩生命周期事件。 |
| `push(piece)` | 直接发送底层 `StreamPiece`。 |
| `end()` | 完成未关闭的 thinking/result 节点，结束上行流并发送 STREAM/END。 |
| `abort(reason?)` | 中止流，并尽力发送 STREAM/END，防止客户端一直等待。 |

`client.createStream(to, options)` 中的 `contextToken` 用于将整条流关联到入站回合，`sessionId` 用于将流的 START/END、piece 落盘消息绑定到指定会话；`contextClearDelayMs` 用于设置流结束后清理自动挂载上下文的延迟，默认为 30 秒。

## 本地状态和日志

默认状态目录为 `~/.hermitkit`，也可通过客户端 `stateDir` 或环境变量 `HERMITKIT_STATE_DIR` 指定。其中保存：

- 账号索引和每账号 Bot Token。
- 每账号稳定的 16 字节设备 ID。
- `get_updates_buf` 长轮询游标。
- 默认保存的入站媒体。

日志默认写入 `~/.hermitkit/logs/hermitkit-channel-sdk-YYYY-MM-DD.log`。日志记录请求大小、状态、耗时等诊断信息。POSIX 日志文件以 `0600` 权限写入。

- `HERMITKIT_LOG_DIR`：日志目录。
- `HERMITKIT_LOG_LEVEL`：`TRACE` / `DEBUG` / `INFO` / `WARN` / `ERROR` / `FATAL`，默认 `INFO`。
- `HERMITKIT_CONFIG`：可选 SDK JSON 配置文件路径，默认为 `<stateDir>/config.json`。

Token 和设备 ID 文件会尽力设置为 `0600` 权限。不要将状态目录提交到代码仓库。

SDK 只读写上述当前状态布局，不会自动读取或迁移其他插件的历史凭据和轮询游标。

从旧产品名升级时，先停止使用 SDK 的进程，将原状态根目录完整迁入 `~/.hermitkit`，并把其中以旧产品名命名的账号子目录更名为 `hermitkit`。使用自定义 `stateDir` 时可保留根目录，但仍需更名账号子目录。迁移应保留账号索引、Token、设备 ID、游标、上下文令牌和 `.session-bindings.json`；后者保存既有的协议会话映射。部署配置中的环境变量也需改用上述新名称。服务端 URL、接口路径及 `ilink_appid` 认证标识暂沿用现有值。

## 生命周期和注意事项

- `client.start()` 是幂等的；已在运行时再次调用会直接返回。
- 服务端 uint64 消息 ID 使用 JavaScript `bigint` 表示，不要转成会丢失精度的 `number`。
- 收到 `-14` 会话过期错误后，SDK 会暂停对该账号的请求一小时。
- 并发时仅使用当前回合入站消息的 `groupId` 和 `contextToken`。
- 运行中的流必须调用 `end()` 或 `abort()`。建议使用 `try/catch` 确保异常时也能关闭。

## 底层 API

对需要更细粒度控制的框架适配层，包根入口还导出：

- 账号/登录：`startHermitKitLoginWithQr`、`waitForHermitKitLogin`、`resolveHermitKitAccount` 等。
- 协议 API：`getUpdates`、`sendMessage`、`initStream`、`syncStream` 等。
- 主动解绑：底层 `logout({ baseUrl, token, body: { userid } })` 返回服务端 `errcode`；普通插件使用 `client.logout()`。
- 消息/CDN：`sendMessageHermitKit`、`sendHermitKitMediaFile`、上传、下载和 AES-ECB 工具。
- 流式：`HermitKitStreamSender`、`StreamPipeline`、`StreamPiece` 和编码工具。
- 监听：`monitorHermitKitProvider`。
- 全部 TypeScript 协议类型和枚举。

普通插件应优先使用 `createHermitKitClient()`；只有当宿主框架需要自己管理消息 ID、流节点或存储时，才建议直接使用底层 API。

## 开发与发布前检查

```bash
npm ci
npm run check
npm pack --dry-run
```

`npm run check` 会依次执行 TypeScript 类型检查、Vitest 测试和构建。`prepublishOnly` 也会执行同样的检查；`prepack` 会重新构建 `dist/`，避免打包过期产物。

## License

[MIT](./LICENSE)
