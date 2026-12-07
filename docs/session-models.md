# HermitKit 会话列表与模型协议

面向插件和小程序开发者。SDK 接口使用 camelCase；控制命令的文本 JSON 使用下文的协议字段。插件接入步骤与实现建议见 [Agent 接入指南](agent-integration-guide.md)。

## ID 与传输约定

| 场景 | 字段 | 含义 |
| --- | --- | --- |
| Agent / Provider | `localSessionId` | 宿主自己的稳定会话 ID |
| SDK 入站与发送选项 | `sessionId` | 频道协议会话 ID |
| 普通消息外层 | `session_id` | 频道协议会话 ID；控制消息固定为 `cmd_session` |
| 控制命令 JSON | `sessionid` | 被操作的频道协议会话 ID |

控制 JSON 序列化为文本，通过 `cmd_session` 发给目标 bot。SDK 消费命令并回复，插件不再交给 Agent。`enableSessionId(localId)` 建立映射；`getSessionId(localId)` 只返回已启用的协议 ID，未启用时为空字符串。

## Provider 的模型契约

```ts
import type { AgentModelInfo, SessionInfo } from "@hermitkit/hermitkit-channel-sdk";

const catalog: AgentModelInfo = {
  defaultModel: "provider/model-a",
  models: [{
    id: "provider/model-a",
    name: "模型 A",
    reasoningLevels: ["low", "high"],
    defaultReasoningLevel: "low",
  }],
};

const session: SessionInfo = {
  localSessionId: "native-session-1",
  workDir: "/project/demo",
  desc: "原始会话标题",
  updateTime: 1793700000000,
  access: 1,
  model: "provider/model-a",
  reasoningLevel: "high",
};
```

ID 和等级使用宿主的真实值。模型 ID 唯一，`defaultModel` 属于模型目录；默认等级属于该模型支持的等级。无等级可选时返回空数组，不适用的当前值可用 `null`。会话当前值应与目录一致；不能把模型显示名称当作配置 ID。

## 列表及摘要

首次发送 `{"action":"list_session"}`；有完整本地缓存时发送 `{"action":"list_session","digest":"上次摘要"}`。

完整成功回包示例：

```json
{
  "action": "list_session_resp",
  "ret": 0,
  "errmsg": "",
  "digest": "64位SHA-256十六进制摘要",
  "model_info": {
    "default_model": "provider/model-a",
    "models": [{
      "id": "provider/model-a",
      "name": "模型 A",
      "reasoning_levels": ["low", "high"],
      "default_reasoning_level": "low"
    }]
  },
  "sessions": [{
    "sessionid": "session-001",
    "work_dir": "/project/demo",
    "desc": "原始会话标题",
    "update_time": 1793700000000,
    "access": 1,
    "archived": false,
    "origin": "user",
    "model": "provider/model-a",
    "reasoning_level": "high"
  }],
  "workspaces": [{
    "id": "project-demo",
    "title": "demo",
    "path": "/project/demo",
    "created_at": 1793600000000,
    "session_ids": ["session-001"]
  }]
}
```

摘要覆盖实际返回的会话、工作区和模型信息。目录、等级、默认配置或会话设置变化都会更新摘要；插件无需再计算摘要。没有提供 `getModelInfo` 时完整响应的 `model_info` 为 `null`；没有会话也可返回模型目录。

摘要相同时成功响应返回相同 `digest`、`sessions: []`、`workspaces: []`，省略 `model_info`。小程序保留原缓存；摘要不同时整体替换缓存，即使完整列表为空。请求失败不更新缓存；重绑、缓存丢失或旧 SDK 没返回摘要时，不携带旧摘要继续请求。

Provider 的工作区只应包括有可展示会话的项目。SDK 将本地 ID 映射成协议 ID，但当前不会主动删除空工作区；插件需处理停用、删除和初始项目筛选后的空项目。

## 创建会话

```json
{
  "action": "create_session",
  "sessionid": "小程序生成的新协议会话ID",
  "work_dir": "/project/demo",
  "model": "provider/model-a",
  "reasoning_level": "high"
}
```

SDK 将其转换为 `createSession(workDir, { model, reasoningLevel })`，取得本地 ID 后建立映射，再回复 `create_session_resp`。两项均省略时使用宿主默认；只指定模型时使用该模型的默认等级，只指定等级时由插件结合默认模型处理。

已绑定的协议 ID 会复用现有会话，不能用它发起第二次创建或修改既有模型。项目初始同步选择不是创建目录白名单；创建目录的许可应来自独立的宿主权限策略。

## 修改模型或等级

```json
{
  "action": "set_model",
  "sessionid": "session-001",
  "model": "provider/model-a",
  "reasoning_level": "high"
}
```

`model` 必填；只改等级也传当前模型。插件实现 `setModel(localSessionId, { model, reasoningLevel })`，仅修改目标会话，省略等级时使用所选模型默认等级。确认实际应用并持久化后再返回。成功回包为 `set_model_resp`、`ret: 0` 和 `sessionid`；最终值通过下一次列表读取。

## 权限与失败处理

`set_access` 使用 `sessionid` 和整数 `access`：0 只读、1 工作区写、2 完全访问。SDK 反查本地 ID 并调用 `setAccess`，权限是否真正生效由 Agent 决定。

| ret | 含义 |
| --- | --- |
| 0 | 操作成功 |
| 1001 | 请求参数或模型/等级不合法 |
| 1002 | 不支持的命令，errmsg 为 `unknown_cmd` |
| 1003 | 目标会话无有效映射 |
| 1004 | 创建目录参数不合法 |
| 1005 | 创建失败 |
| 1006 | 权限值不合法 |
| 1007 | 权限修改失败 |
| 1010 | 指定模型创建或模型修改等能力未适配 |
| 1011 | 模型修改失败 |
| 1099 | 内部错误，例如未配置 Provider 或会话列表查询失败 |

小程序不要将“返回了模型目录”当作“必然支持修改”。未传模型参数的旧创建请求继续兼容；会话模型字段缺失/为 null 时按未知值展示，不能替用户假定一个当前配置。
