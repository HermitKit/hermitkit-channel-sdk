# 对话完成与离线提醒

插件在一轮 Agent 处理结束且本轮全部回复成功发送后调用：

```ts
client.completeTurn(message.from, { sessionId: message.sessionId });
```

`sessionId` 必须是已启用的 SDK 协议会话 ID；`to` 使用本轮收件人。接口同步返回 `void`，SDK 立即在后台报告完成。用户是否在线、是否发送通知由服务端判断，SDK 不等待心跳，也不因收到心跳取消完成上报。

## 完成边界

等待整轮宿主处理结束及全部流的 `end()`、最终持久化、普通文本和媒体发送成功后，每轮调用一次。流式失败后成功用完整文字兜底，也调用此接口。Agent 内部执行失败但已经成功交付最终错误回复，可以报告完成；取消、发送失败和旧绑定的回调不调用。

单条流、单个思考/工具/文本节点、历史同步和普通发送方法均不自动报告整轮完成。只升级 SDK、仍仅调用 `stream.end()` 的插件需要补接 `completeTurn()`。

## 服务端在线判断

小程序在前台在线期间，以用户登录态每 3 秒调用一次 `WeClawBeat`，正文为 `{}`。服务端使用接收时的毫秒时间戳保存用户心跳，页面进入前台先立即上报一次，离开前台后停止上报。

`WeClawSessionComplete` 在 1 秒入口预算内读取当前提醒并可靠入队，成功只表示已受理。Worker 处理规则：

1. 用户没有心跳，或心跳距今严格超过 5 秒：检查设置和绑定后尝试发送。
2. 否则固定首次心跳 H0，通过延迟任务在 `H0 + 5.1 秒` 复查；重投不改变 H0。
3. 复查发现心跳更新：消费并取消本次提醒；之后离线也不补发。
4. 心跳未更新且已超过 5 秒：发送前再次检查用户心跳、绑定和通知设置。
5. 提醒重新设置会生成新的 ticket；旧任务不能发送或消费新提醒。读取失败不能视为没有心跳。

SDK 同时每 3 秒以 bot token 调用 `WeClawBeat` 上报 bot 在线状态，每 2 秒以绑定用户的 ilink user_id 查询 `WeClawGetLastBeat`，把服务端返回的用户心跳写入 `client.lastSyncHeartbeatAt`，供历史自动同步使用。绑定用户默认读取扫码账户，只有 bot token 且无扫码缓存时通过客户端选项 `userId` 提供。`cmd_session/sync_heat` 不再维护心跳。历史同步的 60 秒有效期不变，完成提醒仍由服务端使用 5 秒阈值判断；`completeTurn()` 无需等待 SDK 的心跳查询。

## HTTP 请求

```http
POST /ilink/ilinkapp/weclaw/mini/WeClawSessionComplete
Authorization: Bearer <bot token>
AuthorizationType: ilink_bot_token
Content-Type: application/json

{"session_id":"协议会话 ID"}
```

请求复用客户端的 `appBaseUrl` 和 SDK 公共请求头、路由配置；不传 ticket、openid、botid 或用户登录态。也提供低层 `sessionComplete({ baseUrl, token, body: { session_id } })`，直接执行一次请求。插件使用 `client.completeTurn()` 进行后台上报和生命周期清理。

没有提醒或提醒已消费时返回成功；入队失败返回错误。Worker 再根据用户通知设置、绑定和心跳决定是否发送，接口成功不代表已经发送或用户已收到通知。

## 重试和清理

只有网络连接失败、响应传输中断或请求超时（默认 1 秒）会重试。间隔从 1 秒开始，依次为 1、2、4、8、16、32、60 秒，之后保持 60 秒。成功、返回任意业务错误码、HTTP 错误（含 408、429、5xx）及无效 JSON/回包均结束本次上报，不再自动重试。

同一会话在请求或重试期间重复调用会合并，不启动并行上报；不同会话独立处理。收到 `cmd_session` 不会取消上报或重试。停用会话只清理对应会话；`client.stop()` 或成功重新登录清理当前实例全部重试及在途请求。已到达服务端的请求无法通过本地取消撤回。

重试状态只保存在内存，不跨进程恢复；插件仍需拦截旧绑定的延迟完成回调。服务端按当前提醒 ticket、CAS 租约和消费状态处理重复任务；发送前存储错误最多尝试三次，外部发送结果不明确时不自动重发。

小程序的通知设置流程见 [小程序接入文档](miniprogram-session-complete-guide.md)。
