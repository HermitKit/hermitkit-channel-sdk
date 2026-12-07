# 小程序对话完成通知接入

小程序直接向服务端保存会话的通知信息，插件完成整轮回复后，由 SDK 立即报告 `WeClawSessionComplete`，服务端异步判断在线状态并发送通知。小程序无需向插件发送通知命令或传递 ticket。

## 设置提醒

按小程序订阅消息流程取得用户授权后，使用用户登录态调用：

```http
POST /ilink/ilinkapp/weclaw/mini/WeClawSetNotifyInfo
Authorization: Bearer <用户 token>
AuthorizationType: ilink_jwt_token
Content-Type: application/json

{
  "open_id": "接收通知的 openid",
  "ilink_bot_id": "当前 bot ID",
  "session_id": "当前协议会话 ID",
  "title": "任务名称"
}
```

以接口的 `errcode` 判断设置结果。服务端按 bot 和会话保存信息，有效期 12 小时；再次设置覆盖上一份信息并重新计时。设置成功只表示服务端已保存，不代表通知已经发送。

任务名称使用 `title`。通知点击页面为 `pages/index/index?botId={botid}&sessionId={sessionid}`，参数分别编码，由服务端生成。

## 心跳与离线判断

小程序在前台在线期间，以用户登录态每 3 秒调用：

```http
POST /ilink/ilinkapp/weclaw/mini/WeClawBeat
AuthorizationType: ilink_jwt_token
Authorization: Bearer <用户 token>
Content-Type: application/json

{}
```

进入前台先立即上报一次，离开前台后停止上报。服务端从鉴权身份确定 userid，保存服务端毫秒时间戳。

插件整轮回复完成后立即报告 `WeClawSessionComplete`，入口在 1 秒预算内可靠入队。Worker 按以下规则处理用户心跳：

- 不存在或距今严格超过 5 秒：尝试发送通知。
- 5 秒内有心跳：固定首次心跳 H0，延迟到 `H0 + 5.1 秒` 复查。
- 心跳更新：消费并取消本次提醒；之后离线也不补发。
- 心跳未更新且超过 5 秒：发送前再检查一次心跳、通知设置及绑定。

心跳读取失败不会当作离线。提醒重新设置会替换 ticket，旧任务不能发送或消费新记录。接口 `errcode: 0` 仅表示已受理，不代表已发送通知。

可通过 `WeClawGetLastBeat` 查询最后一次心跳，请求 `{"id":"用户的 ilink user_id 或 botid"}`；有记录时回包为 `{"errcode":0,"data":{"last_beat_ms":"毫秒时间戳"}}`，没有记录时为 `{"errcode":0,"data":{}}`。

SDK 每 2 秒通过 `WeClawGetLastBeat` 查询绑定用户的心跳，并用服务端时间更新 `lastSyncHeartbeatAt`，供插件判断是否进行历史自动同步。小程序前台的 `WeClawBeat` 同时服务于历史同步和完成提醒；`cmd_session/sync_heat` 不再刷新 SDK 心跳，无需为在线状态额外发送该命令。SDK 每 3 秒还会以 bot token 上报 bot 自身心跳，不会代替用户心跳。

## 服务端发送与用户设置

`WeClawSessionComplete` 由 bot token 鉴权，请求只有 `session_id`，小程序不主动调用。服务端检查关联用户的 `disablenotify`、会话通知信息和消费状态后决定是否发送。完成后不会通过 `cmd_session` 额外发送通知回包。

用户设置使用用户登录态：

```http
POST /ilink/ilinkapp/weclaw/mini/WeClawSetUserInfo
Content-Type: application/json

{"user_info":{"disablenotify":true}}
```

`true` 表示禁用通知；恢复时设置为 `false`。`WeClawGetUserInfo` 请求体为 `{}`，返回 `data.user_info.disablenotify`；未设置时默认为 `false`。

插件必须接入整轮完成接口；仅升级 SDK、没有调用 `completeTurn()`，不会上报完成。当前 SDK 已移除旧 `tasknotify` 命令和票据触发器，该 action 会返回标准的 `unknown_cmd`，小程序不再通过控制命令设置提醒。SDK 仅对网络失败和超时重试；业务码、HTTP 错误及无效回包不重试。

插件接入和准确时间边界见 [对话完成接口](session-complete.md)。
