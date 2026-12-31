# HermitKit Agent 接入指南与功能最佳实践

面向插件开发者：先判断 Agent 能提供哪些能力，再实现适配层，最后按功能验收。本文以仓库当前导出的 TypeScript 接口为准；[README](../README.md) 提供安装和 API 示例，[插件接入注意事项](plugin-developer-notes.md) 记录绑定、去重和同步的详细约束。

品牌相关的 API 只导出 HermitKit 命名，不提供旧名称兼容层。升级插件时需同步修改客户端工厂、类型及底层函数的导入和调用；示例均使用当前名称。

## 1. 接入前确认 Agent 能力

SDK 运行在 Node.js 22+ 的 ESM 进程中。Agent 可以运行在同进程、子进程或独立服务中，不要求使用 JavaScript。插件需要一个可持久化且重启后可恢复的状态目录。

| 能力 | Agent 需要提供什么 | 能支持的产品功能 |
| --- | --- | --- |
| 提交与接收 | 程序化提交用户文本，取得回复，识别异常 | 基础聊天转发 |
| 稳定会话 | 持久化的本地会话 ID；能把输入送进指定会话 | 小程序选择会话、正确路由回复 |
| 会话管理 | 枚举已有会话、创建会话、读取标题/目录/更新时间 | `list_session`、`create_session` |
| 权限控制 | 能实际限制该会话的工具和文件访问 | `set_access` |
| 历史读取 | 用户和 Agent 原始消息、稳定消息 UID、原始毫秒时间、完成状态 | 全量和增量历史同步、去重 |
| 生成事件 | 文本、思考、工具开始/结束、压缩事件，以及可靠的整轮完成/取消信号 | 流式转发、任务输出完成提醒 |
| 模型控制 | 真实模型目录、每个模型的等级、会话当前配置，能应用并保存选择 | 列表模型信息、指定模型创建、`set_model` |
| 附件 | 能消费本地附件或把其转成宿主支持的上传引用 | 图片、语音、文件、视频输入 |
| 生命周期 | 可取消在途任务、停止事件订阅，能恢复本地会话 | 正常退出、重绑隔离、可靠重试 |

完整接入需要这些能力。基础聊天可以从提交文本和返回最终结果开始，但没有 `SessionProvider` 时无法提供小程序会话列表；显式传入的未绑定会话消息也会被 SDK 丢弃。只完成 Echo 示例不代表完整的小程序插件已经可用。

单会话 Agent 可以提供一个稳定的本地会话，例如 profile 下的 `main`，列出并启用它。不支持新建或权限修改时，接口应明确失败，不能返回成功却没有执行。`SessionProvider` 目前要求 `listSession`、`createSession`、`setAccess` 三个方法；不支持的必选方法可以抛出清晰的错误。未实现可选能力时不要伪造数据，也不要假定协议会自动隐藏对应按钮。

优先使用 Agent 的正式 API、RPC、事件流或数据库读取接口。只有 CLI 的 Agent 可由插件启动为子进程，通过结构化输入输出或宿主的 RPC 接入；不要依赖提示符、终端颜色或展示文本识别任务结束。跨语言适配时，由桥接层转换字段和事件，SDK 仍只在 Node.js 侧运行。

## 2. 三方职责

| 功能 | SDK | 插件 / Agent 适配层 | 小程序 |
| --- | --- | --- | --- |
| 绑定 | 获取二维码、等待确认、保存 SDK 凭据 | 展示二维码、传 `source`、切换运行实例、清理旧绑定缓存 | 扫码确认 |
| 主动解绑 | `client.logout()` 通知服务端并在成功后停止客户端 | 成功后清除插件绑定、停止自动同步；失败保留绑定供重试 | 展示服务端返回的解绑状态 |
| 收发 | 长轮询、上下文、媒体收发、流协议 | 调用 Agent，把宿主事件映射为回复 | 输入和展示 |
| 会话 | 本地 ID 与协议 ID 的持久化映射、控制命令、摘要 | 提供会话数据，决定启用范围，实际执行创建/配置 | 选择会话、发命令、缓存列表 |
| 历史 | 全量同步命令、分批工具、压缩编码和上传 | 导出原始历史、自动调度、水位、并发、失败重试 | 发起手动同步、发送心跳 |
| 完成提醒 | 接收 `completeTurn()`，立即报告 `SessionComplete`，仅网络失败重试 | 整轮处理及回复交付完成后，用正确会话和收件人调用结束接口 | 申请订阅、向服务端保存通知设置、发送心跳 |

SDK 不会发现宿主新会话，不会启动 Agent，不会因为收到心跳而自己轮询历史，也不替宿主执行权限或模型修改。插件应复用这些 SDK 能力，避免另写一套控制协议、摘要计算、上传编码或流缓冲。

## 3. 推荐接入顺序

1. 写 Agent 桥接层，先在本地验证能枚举旧会话、向指定会话提交输入、读取历史并识别整轮结束。记录支持的宿主版本。
2. 实现 `SessionProvider`，把宿主字段转换为下面的契约；不要把宿主服务的注入对象带出其合法生命周期后再访问。
3. 创建一个 `HermitKitClient`，使用稳定的 `stateDir` 和 `botAgent`。首次登录传入 Agent 名称作为 `source`。
4. 确认绑定后立即切换 UI 并启动监听；首次历史上传放到后台，不要一直保留二维码等上传完成。
5. 绑定选中的本地会话，再开始首次同步。正常重启沿用既有启停状态；项目选择只控制初次启用，不限制其他项目创建新会话。
6. 订阅宿主新会话事件，按产品约定调用 `enableSessionId`；不要只依赖启动时扫描一次。
7. 把入站消息快速放入每会话的任务队列，在后台执行 Agent 回合；随后再增加自动同步、模型配置、媒体和完成提醒。
8. 退出或重绑时，先停止调度、取消旧回合，再停止 SDK 并等待在途工作结束，最后切换绑定状态。

```ts
import {
  createHermitKitClient,
  type SessionProvider,
} from "@hermitkit/hermitkit-channel-sdk";

// 由插件实现，具体契约见下一节；不是 SDK 自动提供的 Agent 对象。
declare const provider: SessionProvider;
declare const initiallySelectedLocalIds: string[];

const client = createHermitKitClient({
  stateDir: "/var/lib/my-agent/hermitkit",
  botAgent: "MyAgent/1.0.0",
  sessionProvider: provider,
});
if (!client.configured) await client.login({ source: "my-agent" });

// 仅用于首次绑定/明确选择的启用操作；恢复启动不要把已停用会话全部打开。
for (const localId of initiallySelectedLocalIds) {
  await client.enableSessionId(localId);
}
```

## 4. 会话、工作区和控制命令

| Provider 方法 | 返回 / 参数 | 实现建议 |
| --- | --- | --- |
| `listSession()` | `Promise<SessionInfo[]>` | 枚举持久化会话，不只枚举当前进程刚创建的会话；读取元数据，不在列表查询里调用大模型或全量导出聊天。 |
| `createSession(workDir, options?)` | 返回本地会话 ID | 真正在指定目录创建并持久化，再返回。无模型参数时沿用宿主默认。协议会话绑定由 SDK 完成。 |
| `setAccess(localSessionId, access)` | `Promise<void>` | 将 0/1/2 映射为只读/工作区写/完全访问，并约束实际工具执行；不支持时抛错。 |
| `listWorkspaces?()` | `Promise<WorkspaceInfo[]>` | `sessionIds` 填本地 ID，`title` 用项目名/目录末级名，`path` 保留完整路径。 |
| `getModelInfo?()` | `Promise<AgentModelInfo>` | 返回宿主真实模型目录和默认配置。 |
| `setModel?(localSessionId, options)` | `Promise<void>` | 对目标会话应用并持久化，后续请求生效；不要改全局默认，也不要等待一次大模型生成才回包。 |
| `listHistoryMessages?(localSessionId)` | `Promise<ImportHistoryMessage[]>` | 返回该会话完整、可重复导出的历史，供手动同步使用。 |

`SessionInfo` 必需字段：`localSessionId`、`workDir`、`desc`、`updateTime`、`access`。时间用毫秒，标题优先保留宿主原文；可额外提供 `blank`、`archived`、`origin`、`model`、`reasoningLevel`。当前配置未知时使用 `null` 或省略，不要虚构设置。

列表只展示 SDK 已启用的会话。`disableSessionId` 保留映射，重新启用会复用原协议 ID。Provider 应过滤没有可展示会话的工作区，尤其要考虑会话被停用后的空工作区；当前 SDK 会映射工作区内的 ID，但不会自动删除空工作区。

控制命令由 SDK 消费，不会进入普通 `onMessage`。不要把 `cmd_session` 文本再次转发给 Agent。`digest` 由 SDK 对会话、工作区和模型目录计算；Provider 不要在每次返回中加入当前时间或随机值。模型字段和小程序缓存规则见 [会话与模型协议](session-models.md)。

## 5. 入站路由和长任务队列

每个回合捕获绑定 scope、`message.from`、`message.localSessionId`、`message.sessionId`、`message.groupId`、`message.contextToken`。前两个会话 ID 分别属于宿主和频道协议，不能混用；回复必须用该回合的路由，不使用全局“最后联系人”。

**`onMessage` 只负责接收并入队，尽快返回。** SDK 会等待该回调；如果直接在里面等待完整 Agent 运行，后续 `list_session`、心跳和其他命令也会等待。推荐同一会话串行、不同会话可并发，所有后台 Promise 都有错误处理，并设置适合 Agent 的整体并发限制。

可复制 [非阻塞监听示例](../examples/nonblocking-listener.ts) 到插件中使用。它只是接入示例，不是包根入口导出的 SDK 方法。示例提供每会话队列与取消信号；插件仍负责宿主的取消实现、全局并发配额和重绑 generation 检查。不要让调试页面额外启动第二个消息监听实例。

需要输入状态时，在回合开始调用 `client.sendTyping(message.from, "typing", message.typingTicket)`，在结束或取消时于清理逻辑中发送 `"cancel"`。输入状态不能代替流式 START/END，也不能作为任务完成信号。

## 6. 流式回复、工具和压缩

推荐接入方在 `createStream()` 中显式设置 `buffered: true`，由 SDK 统一处理文本缓冲与批量发送。SDK 默认是 `false`，需要主动开启。

```ts
const stream = await client.createStream(message.from, {
  sessionId: message.sessionId,
  groupId: message.groupId,
  contextToken: message.contextToken,
  buffered: true,
});
try {
  await stream.sendThinking("正在分析", { end: true });
  await stream.sendResult("结论");
  await stream.sendResult("结论及说明", { end: true });
  await stream.end();
  if (message.sessionId) {
    client.completeTurn(message.from, { sessionId: message.sessionId });
  }
} catch (error) {
  await stream.abort(String(error));
  throw error;
}
```

- `sendThinking` / `sendResult` 接收完整累计快照，例如 `A → AB → ABC`；宿主提供 delta 时先在插件中累积。思考和结果分别累积，不相互拼接。
- 开启缓冲后，由 SDK 处理 40 个 Unicode 码点/100ms 文本缓冲和批量 piece。无需再叠加插件定时器；必须等待节点 `end: true`、`stream.end()` 的结果。
- 工具开始/结果复用同一个稳定 `toolCallId`，映射到 `sendToolCallStart` / `sendToolCallResult`；压缩生命周期使用 `sendCompaction("start" | "end")`。
- `end: true` 只关闭一个文本节点，整轮转发完成还必须 `await stream.end()`。失败、取消和重绑使用 `abort()`，不能伪装成正常完成。
- `persist: "auto"` 是默认行为，适合不需要与历史消息统一 ID 的最小接入；已经持久化最终结果后不要再调用 `sendText` 发同一回答。
- 需要实时与历史去重的完整插件，推荐 `persist: "manual"`，用 `stream.persistItem({ clientId, item })` 写每个完成节点，并让历史导出使用同一节点、同一 ID。等待这些写入成功后再结束整条流。只设置 manual 却没有持久化会导致结果仅被实时展示。

宿主的“模型停止吐字”不一定意味着工具、后处理或频道输出完成；应以整个 Agent 回合结束且频道待发送内容全部交付为边界。在这个边界调用一次 `client.completeTurn()`；纯文本和文字兜底也使用同一入口，SDK 不再根据单条流的 `end()` 自动推断整轮结束。

## 7. 历史转换、去重与批量上传

`ImportHistoryMessage` 是插件的输入模型，不要求提供服务端 messageid：

```ts
import { MessageType, MessageItemType, splitHistoryBatches } from "@hermitkit/hermitkit-channel-sdk";
import type { ImportHistoryMessage } from "@hermitkit/hermitkit-channel-sdk";

const messages: ImportHistoryMessage[] = [{
  client_id: "由绑定范围与原始消息UID确定的稳定ID",
  message_type: MessageType.USER,
  create_time_ms: 1793700000000,
  item_list: [{ type: MessageItemType.TEXT, text_item: { text: "用户原始消息" } }],
}];

for (const batch of splitHistoryBatches(messages)) {
  const code = await client.importHistoryMsgs(protocolSessionId, batch);
  if (code !== 0) throw new Error(`history import failed: ${code}`);
}
```

SDK 负责 gzip + Base64 和请求鉴权，插件不要再编码一次。`splitHistoryBatches` 当前按 40 条及压缩前约 512 KiB 分批；`importHistoryMsgs` 本身只上传一批。单条超出预算的记录仍会独占一批，插件必须单独处理其接口大小限制，不能假定切批已解决所有大消息问题。

每条记录保留原始时间与角色：用户为 1，Agent 为 2。导出用户、思考、回复、工具开始/结果及稳定关联，不要只导出最终 Agent 文本。只读当前压缩摘要不能代替读取完整历史；需沿压缩后继/祖先关系收集记录，不能把系统摘要标记为用户发言。

推荐确定性 ID：`hash(绑定 scope, profile/宿主标识, 原始会话ID, 原始消息UID, 节点UID)`。一个节点在重试、重启、实时写入和历史导出中必须具有同一个 ID；跨绑定不能意外复用。不要用当前时间或每次随机值生成历史 ID。

当前绑定收到的小程序用户消息，保存 `message.raw.client_id` 与宿主消息 UID 的关联，历史回传时复用原始 ID；先记录关联再等待 Agent 回答，避免期间同步漏掉用户消息。旧数据库中的 `platform_message_id` 不能脱离绑定归属直接当作新绑定的 ID。上传成功可能表示重复消息被忽略，不代表重新绑定后一定已写入目标会话。

## 8. 手动全量与自动增量同步

手动 `sync_msgs` 由 SDK 处理，调用 `listHistoryMessages(localSessionId)`，在后台排序、切批、上传并返回 start/finish。它不受周期同步的心跳门控影响；任一批失败停止，由调用方重试。`client.stop()` 会等待 SDK 已接收的手动同步完成。

自动同步由插件实现，推荐沿用现有插件策略：

1. 首次绑定完成后，全量同步选中且已启用的会话，显示进度；此阶段可不等待心跳。
2. 每 10 秒检查一次，防止定时器重入。仅在 `client.lastSyncHeartbeatAt` 存在且距今不超过 60 秒时启动周期同步。SDK 启动时立即查询，之后每 2 秒向 `WeClawGetLastBeat` 发送 `{"id":"绑定用户的 ilink user_id"}`，以回包的 `data.last_beat_ms` 更新该值；它是唯一心跳来源，任何 `cmd_session` 均不刷新。用户 ID 默认读取扫码账户，只有 bot token 且无扫码缓存时须通过客户端选项 `userId` 提供。小程序前台每 3 秒以用户登录态调用 `WeClawBeat`；SDK 自身另以 bot token 每 3 秒调用一次，记录 bot 在线状态。无用户心跳记录时清空缓存，查询失败时保留上一次成功时间，让它自然过期。
3. 每个绑定、每个协议会话单独保存水位，最多 15 个会话并发，同一会话的各批串行。它们是插件建议值，不是 SDK 自带调度器或固定全局并发限制。
4. 优先读取宿主原生的变更游标/版本。只支持时间时保留重叠窗口、稳定 ID 去重和待完成记录，处理相同时间戳、晚写入及记录修订；不能仅按消息时间是否晚于上次同步时间筛选。
5. 所有批次成功后才提交该会话的水位。时间水位使用快照边界，不能在上传完成后直接推进到完成时的当前时间，否则上传期间新增的消息可能被跳过。
6. 正在生成的记录延后或作为待完成节点跟踪；失败会话单独重试，已成功会话不回退。每批上传前和提交水位前，复核绑定 generation 与协议映射仍然有效。
7. 首次同步的失败采用“若干会话未成功，稍后自动重试”的汇总，不让详细异常或同步耗时阻塞绑定成功 UI。

SDK 的历史读取接口为 `listHistoryMessages(localSessionId)`，用于手动全量同步。自动增量同步所需的读取范围、游标和筛选由插件根据宿主能力自行管理。

## 9. 模型、等级和权限

模型目录来自 Agent，不能在 SDK 中硬编码一个对所有宿主通用的模型表。`getModelInfo` 的模型 ID 必须与 `SessionInfo.model`、创建和修改操作一致；供应商或渠道不同的同名模型应使用不同 ID。等级按每个模型返回，未知当前值使用 `null`。

SDK 将目录放在 `list_session_resp.model_info` 中并纳入摘要，没有独立的模型查询命令。实现目录查询时必须同时正确接收 `createSession(workDir, options)` 的模型选项。`setModel` 是独立的可选能力；提供目录不代表已经支持修改。

模型和权限操作返回成功前，要确认宿主已应用并持久化。SDK 不会替宿主约束工具执行，也不会把“按钮显示为只读”变成实际只读。已有权限策略有差异时明确映射或拒绝，不要静默降级。

## 10. 附件和媒体

SDK 默认下载、解密并落盘，`message.media` 包含全部成功处理的附件；不要只读取第一个 `mediaPath`。桥接层需把路径、MIME 和文件名转换成宿主需要的附件输入，并确保文件在该回合消费结束前仍存在。

出站使用 `sendImage`、`sendVideo`、`sendFile` / `sendMedia`，不要把本地文件路径作为一条普通文本交给小程序。需要跟随回复时显式传本轮 `sessionId`、`groupId` 和 `contextToken`。宿主不支持的输入类型应给用户明确结果；语音转码依赖可选的 `silk-wasm`，发布时需验证实际环境。

## 11. 消息输出完成提醒

统一结束接口为 `client.completeTurn(to, { sessionId }): void`。插件确认宿主整轮处理结束，且本轮全部回复已成功发送后调用一次；SDK 立即在后台调用 `WeClawSessionComplete`。`to` 使用本轮 `message.from`，`sessionId` 使用已启用的协议会话 ID，不能传宿主本地 ID。通知设置由服务端管理，无需插件预先登记。空收件人、控制会话、未绑定或已停用会话会抛错。

流式回复先等待全部 `stream.end()` 和最终持久化完成；普通文本先等待 `sendText()`，媒体先等待相应发送方法。一轮包含多条流或额外附件时，在全部交付后统一调用。流初始化或发送失败后，如果插件成功用文字兜底完整交付回复，也调用同一个接口。`stream.end()`、节点结束、工具结束、历史同步及普通发送方法都不会自行触发通知。

完成上报在后台进行，不阻塞结束接口。未能交付的回复、取消和 `abort()` 不调用；Agent 内部失败但已完整交付最终错误回复可标记完成。调用前检查回合的绑定 scope 仍为当前绑定，不能把旧回合上报到新绑定，也不要把调用放在无条件执行的 `finally` 中。插件无需解析提醒命令或自行发通知。

此入口需要插件显式接入。仅升级 SDK、仍只调用 `stream.end()`，不会触发长任务提醒。

SDK 不等待心跳，也不因收到 `cmd_session` 取消完成上报。小程序前台每 3 秒调用 `WeClawBeat`；服务端直接读取该用户心跳，以 5 秒为离线阈值，必要时通过 MQ 延迟复查一次后发送或取消。历史同步也使用这份用户心跳，由 SDK 每 2 秒查询后写入 `lastSyncHeartbeatAt`，同步调度使用 60 秒有效期；插件无需自行判断是否发送完成提醒。

请求使用 AppSvr 地址和 bot token，正文仅为 `{ "session_id": "协议会话 ID" }`。默认请求超时 1 秒。SDK 仅对网络失败和请求超时重试，间隔为 1、2、4、8、16、32、60 秒，之后保持 60 秒；停止、成功重新登录或停用会话会取消相关重试及在途请求。业务码、HTTP 错误或无效回包不重试。成功只表示已受理，通知由服务端异步处理。

完整时序见 [对话完成接口](session-complete.md)；小程序通过 `WeClawSetNotifyInfo` 保存通知信息，无需向插件传 ticket，见 [小程序接入文档](miniprogram-session-complete-guide.md)。

## 12. 重新绑定、日志与退出

联调时在宿主进程启动前设置环境变量 `GROUP_KEY`。例如，使用 `GROUP_KEY=41066 pnpm dsh --profile web` 启动 DSH Web。SDK 统一设置 `SKRouteTag` 和 `Server_Group_Key`，插件无需修改请求头。返回原环境时取消该变量并重启宿主。

每次确认新的绑定后生成并持久化一个新的 binding generation；同一绑定正常重启沿用它。以账号、授权用户和 generation 构造插件 scope，隔离消息关联、上传去重、同步水位、当前回合、回复路由和缓存。

重绑先拒绝旧任务、停止同步并等待在途请求，再停止旧 SDK 实例，切换 scope，启动新实例。所有延迟完成的旧回合和水位写入都需检查 generation。取消扫码不应清理当前可用绑定；也不要删除整个 SDK 状态目录来代替清理插件缓存。

用户主动解绑时调用 `await client.logout()`。SDK 使用当前 bot token 向 `appBaseUrl` 的 `WeClawLogout` 发送 `{"userid":"绑定用户的 ilink user_id"}`，成功后停止客户端；服务端校验该用户到已鉴权 bot 的有效管理关系后记录 `more.logout=true`。用户 ID 按调用参数、客户端 `userId` 配置、扫码账户缓存的顺序取值；插件自行保存绑定用户时，推荐创建客户端时传入 `userId: binding.userId`，也可显式调用 `client.logout(binding.userId)`。缺少用户 ID 时直接报错。插件仅在成功后清除本地绑定和同步调度；接口失败时保留绑定并向用户显示错误。解绑期间阻止新扫码，等待已经开始的绑定写入完成，防止旧扫码回调把绑定写回来。普通退出或重启继续使用 `stop()`，不应标记主动解绑。

SDK 日志写入文件，`HERMITKIT_LOG_DIR` / `HERMITKIT_LOG_LEVEL` 控制位置和级别。默认 UI 只显示连接状态、绑定账户/授权用户、历史同步汇总、处理中状态和重新登录方式，不持续打印心跳和正文。排查时记录会话、消息 ID、批次、错误码和耗时，避免将 token、ticket 或完整聊天作为普通诊断输出。`buildImportHistoryRequest` 的返回值包含真实鉴权信息，仅用于受控调试。

退出时取消宿主任务和订阅，停止插件定时器，调用 `client.stop()` 并等待在途工作；不能只刷新浏览器或关闭绑定页面。独立 CLI 插件应由插件进程管理 Agent 子进程与退出清理，前台留给插件的绑定和运行状态。

## 13. 发布和功能验收

插件包名使用 `{agentname}-hermitkit-channel-connector`。插件 README 面向使用者；接入架构、构建和协议放入开发文档。SDK 的包名按发布渠道配置替换，不能把仓库目录当成 npm 包名；发布包必须包含实际需要的运行资源，不要求用户保留相邻 SDK 源码仓库。

按实际结果验收：

- 旧会话列全、空工作区不出现；启停、项目初始选择和其他项目创建互不混淆。
- 长任务运行时仍能及时收到列表、心跳及控制回包；多个会话不会串用户、串上下文。
- 文本、思考、工具和压缩节点正确归属，输出只有一份，失败不假报完成提醒。
- 同步同时包含用户和 Agent，70 条可按 40 + 30 上传；重试不重复，失败不越过水位。
- 相同时间、晚写入、生成中的回复、压缩前后历史不漏传。
- 重启保留同绑定进度，重绑后旧任务、旧 ID 和旧水位不污染新绑定。
- 模型/等级与目录一致，创建和修改在宿主真正生效；权限限制实际影响工具。
- 使用实际打包产物在干净目录安装、登录、退出、恢复与升级，再对外发布。
