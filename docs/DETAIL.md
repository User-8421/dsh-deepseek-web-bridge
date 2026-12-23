# DeepSeek 网页对话桥

把 **网页版 DeepSeek（chat.deepseek.com）** 的对话导入成 DeepSeek Harness 里的真实会话，打开就能看、接着能聊；另外可以把当前 DSH 会话导出成 Markdown 文本，供保存或复制参考（网页端不支持导入对话）。

两条导入通道，**默认走分享链接**：

| 通道 | 凭据 | 选择性 | 代价 |
|---|---|---|---|
| **分享链接**（推荐） | 无需任何凭据 | 你在网页端分享哪段，就导入哪段 | 每段手动点一次分享；分享内容公开可访问 |
| 账号直读（可选） | 需要 `userToken` | 列表里勾选 | token 会失效、泄露即账号被接管 |

## 用法

### 通道一：分享链接（零凭据）

1. 网页端打开要导入的对话 → 右上角「分享」→ 复制链接；
2. 在 DSH 里：

```text
/bridge-share https://chat.deepseek.com/share/<id>        # 默认导入全部轮次
/bridge-share https://chat.deepseek.com/share/<id> 60     # 只取最近 60 轮
```

导入后会告诉你「全文 X 轮已全部导入」或「原文共 X 轮，按你的要求只取最近 Y 轮」，并提示分享链接是公开的、导入后可回网页端取消分享。

> 为什么默认全量：只取尾部会让「标题是开头那问、正文却是最后 20 轮」——用户拿到的会话跟标题完全对不上。全量导入 100 轮约 290 KB、361 轮约 3 MB，实测构建耗时 1 ms，写入无压力。

这条通道不碰登录态，因此**不会失效、不存在账号风险**。分享快照是服务端裁好的线性历史（实测：780 条消息、唯一根、零分支父节点），所以不会把「重新生成」丢弃的旧回答带进来。

### 通道二：账号直读（可选，先看列表再挑）

```text
/bridge-token <userToken>        # 只存内存，recordInput: false，不进会话日志
/bridge-list [关键词] [页码]      # 只列标题+日期，绝不拉正文
/bridge-load <序号|会话id> [只取最近 N 轮]  # 只读你选中的那一个，默认全部轮次
```

`userToken` 取法：浏览器登录 `chat.deepseek.com` → F12 → Console → `localStorage.getItem('userToken')`。

注意：账号侧的 `chat_messages` 是**消息树**（编辑提问、重新生成都会保留旧分支，实测某会话 5637 个节点只对应 2781 轮可见历史）。插件沿 `current_message_id` 的 `parent_id` 链取可见分支，并把同一次回答拆出的多条 assistant 合并。

### 通道三：粘贴文本

按 `User: … / Assistant: …` 或 `## 标题` 粘贴即可；没有对应回答的提问会补一条明确标注的占位，不伪造内容。

### 会话归属：导入后进得了侧边栏

侧边栏渲染的是 **Workspace 自己的 `sessionIds`**，而不是存储目录里存在哪些文件。插件调 `sessionPersistence` 写盘只保证「恢复得回来」；要让 DSH 把它列出来，还得把会话登记进该目录对应的 Workspace。导入成功后插件会自动做这一步（`workspaceRegistry.resolveByPath(cwd)` → `attachSession(sessionId)`，与官方 schedule 插件同一套 seam），成功与失败都会在结果里明说。

已经导入过、但当时还没登记进 Workspace 的旧会话，用这条补挂：

```text
/bridge-attach                    # 当前工作区只有一条导入记录时自动选它
/bridge-attach <sessionId|分享链接>  # 指定会话
```

重复导入同一来源时（`ALREADY_IMPORTED`）也会顺带重试登记，不会因为「已存在」就跳过归属修复。

### v4 格式硬要求：第一个 surface 节点必须是 `system/message`

这是 DSH 的会话格式约束（`dsh-session` 的 surface 折叠规则）：第一个进入模型可见 surface 的事件若是 `system/message`，它就成为**受保护的 head**；一旦 surface 从别的类型开始，这个 head 就永远建不起来。

后果很隐蔽：

- 只读打开完全正常，看起来一切健康；
- 但只要在这条会话里**继续聊一次**，agent-loop 就会在请求前记录 system prompt，此时「已有 surface、却没有 head」，校验直接抛
  `system/message requires a protected first surface head`，整个日志被判 corrupt，之后每次打开都报错。

早期版本导入时没有写 system 头，所以「第一次续聊之后才坏」。现在导入会在第一轮 `step/start` 之后写入一个**内容为空的 `system/message`**（`content: []`，`source: {kind:'system-prompt'}`）：

- 空 system 节点在派生历史里不产生消息，模型看到的上下文不变；
- 但受保护 head 得以建立，之后 DSH 更新 system prompt 走「精确替换 head」或合法 append，不会再破坏日志。

写盘后的 `assertVerified` 也会复查这一点：首个 surface 事件不是 `system/message` 就拒绝导入（`VERIFY_FAILED`），不再产出「能打开、但一续聊就坏」的会话。

已经损坏的旧会话无法靠打开修复，只能改日志（在 `step/start` 之后插入一条空 system 并重排 seq），或者删掉重新导入。

### 导出：把 DSH 会话导出为 Markdown

```text
/bridge-export [sessionId] [transcript|continue|digest]
```

`continue` 会加上「这是既有上下文，请直接等我的下一个问题」的包装，方便把文本当作上下文粘贴到其他支持长文本的工具。**网页版 DeepSeek 不支持导入对话**，导出结果仅供保存或复制参考，不能直接导回网页端续聊。

## 超长会话

分享与账号通道**默认导入全部轮次**——这是「把那个对话拿过来」的直觉预期。如果只想看最近几句，在命令后面再加一个数字（例如 `/bridge-share <链接> 20`），就只保留最近 20 轮；导入结果会明确写「已全部导入」还是「按你的要求只取最近 Y 轮」。实测全量导入 100 轮约 290 KB、361 轮约 3 MB，构建与写入都在毫秒级。

## 文件写在哪

| 目标 | 位置 | 说明 |
|---|---|---|
| 去重索引 | `<会话工作区>\.dsh-bridge\index.json` | 插件自有状态，**跟随执行命令的那个会话所在的工作区** |
| 会话日志 | Harness 的 `sessionPersistence` 存储根 | 产品存储，插件不直接开文件，只调 `create/append/flush/close` 并读回校验 |
| 会话归属 | Harness 的 Workspace 注册表 | 导入后把会话 attach 进该目录的 Workspace，侧边栏才会列出它 |
| 其他 | 无 | 导出通过命令返回文本，不落盘 |

**目标工作区取自执行命令的会话**（`ctx.workingDirectory.ensure(agent)`），不是进程启动目录——一个 Harness 进程服务所有工作区，用进程目录会让导入落到错误项目，并让所有工作区共用同一份去重索引。同一个分享在不同工作区是**两个独立会话**（会话 id 含工作区路径），可以各导一份，互不遮挡。

所有插件自有的写路径都过一遍 `assertInsideWorkspace`：`..` 逃逸、绝对路径逃逸、前缀相似的兄弟目录（`工作区10号-evil`）一律拒绝。导入目标目录也必须位于工作区内，否则报 `WORKSPACE_REQUIRED`。

会话日志本身无法挪进工作区——那是 DSH 用来列出/恢复会话的地方，移进去会话就会从侧栏消失。插件能做的是「不自己写那个文件」，并且写完把会话 attach 进对应 Workspace，让侧栏能列出它。

## 限制与风险

- **分享链接是公开可访问的**。任何拿到链接的人都能看，导入完建议回网页端取消分享。
- 分享快照可能不完整（服务端标记还有更多、消息未完成、最后一条提问没有回答）。默认**拒绝导入**并报 `SHARE_INCOMPLETE`；确认要残缺内容时需显式允许。
- **token 直读是未公开接口**，没有契约，官方改版即失效。token 等于完整登录态，插件只在单次请求内使用，不落盘、不写日志；但仍请评估风控与被登出的可能。
- 导入的是**静态历史**：不发消息、不开 turn、不生成内容。
- 只导入文字。图片、文件、网页引用折叠成一行占位说明。
- 末尾「问而无答」的提问会被丢弃，保证会话里没有未闭合的 turn。
- 会话文件格式属于实现细节。只用 `sessionPersistence` 的公开写入路径并读回校验；Harness 升级后格式变化会明确失败，而不是写坏文件。

## 错误码

`TOKEN_MISSING` · `TOKEN_INVALID` · `TOKEN_DISABLED` · `RATE_LIMITED` · `NETWORK_FAILED` · `SOURCE_UNAVAILABLE` · `SHARE_NOT_FOUND` · `SHARE_INCOMPLETE` · `PARSE_FAILED` · `EMPTY_CONVERSATION` · `FORMAT_UNSUPPORTED` · `ALREADY_IMPORTED` · `WORKSPACE_REQUIRED` · `PERSISTENCE_UNAVAILABLE` · `WRITE_FAILED` · `VERIFY_FAILED` · `LIMIT_EXCEEDED` · `INTERNAL`

## 验证状态

**已实测**

- 事件模板（含 `stream: []` 与 `session/end-seed`）被 reader 接受；`deriveMessages()` 能从导入日志重建 `user,assistant,…` 历史；
- zstd 落盘路径与产品一致，写后读回校验通过，重复导入被拒；
- 分享通道三条真实链接跑通：3 轮 / 32 轮 / 361 轮，默认限量后分别 29 KB、175 KB、205 KB（最后一条原文 2.7 MB）；
- 分享快照的结构特性：单根、零分支父节点、从末尾回溯覆盖全部；
- 账号通道曾跑通：列表 100 条、一个 2781 轮真实长会话能正确取可见分支并合并连续回答（其 token 后来自然失效）。

**未实测**

- 浏览器代取 token 的路径（需要你在受控浏览器里登录一次）；
- 面板 UI 尚未交付，当前入口只有上面几条命令；
- 端到端「导入后刷新侧栏、打开、追问」需要插件装进 profile 后验证。
