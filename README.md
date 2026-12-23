# dsh-deepseek-web-bridge

把**网页版 DeepSeek（chat.deepseek.com）的对话**导入 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（DSH），变成可继续对话的真实会话。其中 100% 的代码由 LLM 生成。

> 名字：`dsh` = DeepSeek Harness 插件前缀，`deepseek` = 数据来源，`bridge` = 桥接（把网页对话带进 DSH，并支持导出 DSH 会话）。

English summary: import DeepSeek web conversations into DSH as resumable sessions — share links need no credentials, an account token is optional. DSH sessions can also be exported as Markdown text (the DeepSeek web app does not support importing conversations).

## 为什么需要它

网页版 DeepSeek 不提供导出对话的入口。想把它带进 DSH，只有两条现实通道：

| 通道 | 凭据 | 覆盖范围 | 稳定性 |
|---|---|---|---|
| **分享链接**（推荐） | 无 | 你主动分享过的对话 | 公开接口，不会因登录态失效 |
| 账号直读（可选） | `userToken` | 账号下全部对话 | 非公开内部接口，可能随时变更 |

分享通道不碰登录态，因此没有账号风险；分享快照还是服务端裁好的**线性历史**，不会把「重新生成」丢弃的旧回答带进来。

## 安装

从 GitHub：

```bash
dsh plugin --profile desktop add github:User-8421/dsh-deepseek-web-bridge
```

> 尚未发布到 npm，请勿用 `npm install` 或 `dsh plugin add dsh-deepseek-web-bridge` 安装（npm 上目前没有这个包）。

从本地目录（开发时用）：

```bash
dsh plugin --profile desktop add link:"<本仓库路径>"
```

安装后在 **Plugins** 里能看到 `dsh-deepseek-web-bridge`；Host 半改动需要重启 DSH 进程才会重新加载。

## 用法

### 分享链接（零凭据）

1. 网页端打开要导入的对话 → 右上角「分享」→ 复制链接；
2. 在 DSH 里：

```text
/bridge-share https://chat.deepseek.com/share/<id>        # 默认导入全部轮次
/bridge-share https://chat.deepseek.com/share/<id> 20     # 只取最近 20 轮
```

### 账号直读（可选，先看列表再挑）

```text
/bridge-token <userToken>          # 只存在内存，不写日志、不落盘
/bridge-list [关键词] [页码]        # 只列标题和日期，不拉正文
/bridge-load <序号|会话id> [N]      # 只加载选中的那条，默认全部轮次
```

`userToken` 取法：浏览器登录 `chat.deepseek.com` → F12 → Console → `localStorage.getItem('userToken')`。

### 其他命令

```text
/bridge-import <分享链接|文本文件>   # 分享链接或粘贴文本导入
/bridge-attach [会话id|分享链接]     # 把已导入的会话补挂进当前工作区
/bridge-export [会话id] [模式]       # 导出 Markdown 文本：transcript | continue | digest
```

## 行为说明

- **默认导入全部轮次**。只有显式给出数字（如 `20`）才只保留最近 N 轮；导入结果会写清「全文 X 轮已全部导入」还是「按你的要求只取最近 Y 轮」。
- 导入的是**静态历史**：不发消息、不开 turn、不生成内容；打开就是一段已完成对话，之后的提问自然以它为上下文。
- 导入完成后会把会话 **attach 进该目录对应的 Workspace**（与官方 schedule 插件同一套 seam），否则侧边栏不会列出它。
- 导入的会话带一个**内容为空的 `system/message` 作为受保护的 surface head**。DSH v4 格式要求第一个 surface 节点是 system，否则「只读正常、续聊一次就报 corrupt」——这是本插件踩过的坑，写盘后还会复查。
- 只导入文字。图片、文件、网页引用折叠成一行占位说明；末尾「问而无答」的提问会被丢弃，保证会话没有未闭合的 turn。

## 隐私与安全

- **分享链接是公开可访问的**。任何拿到链接的人都能看，导入完建议回网页端取消分享。
- `userToken` 等于完整登录态。插件只在单次请求内使用，不落盘、不写日志、不外发；但账号直读走的是**未公开内部接口**，可能随时变更，也可能触发风控，请自行评估。
- 插件自有的写路径都限制在执行命令的那个工作区内（去重索引在 `<工作区>/.dsh-bridge/index.json`），越界路径会被拒绝。
- 导入内容按不可信文本处理，只展示、不执行。

## 与同类插件的区别

- [`dsh-share-import`](https://github.com/Sillykjs/dsh-share-import)：分享链接 → 静态会话，单向导入。
- [`dsh-web-import`](https://github.com/Ranz-Feng/dsh-web-import)：解析 `conversations.json` 的 CLI 工具。
- 本项目：分享链接 / 账号直读 / 粘贴文本三种来源统一到一个会话写入路径，并额外提供把 DSH 会话导出为 Markdown 文本的 `/bridge-export`（网页端不支持导入对话，导出文本仅供保存或复制参考）。

特别说明，npm 上曾有一个包就叫 `dsh-deepseek-bridge`（[Culeot/dsh-deepseek-bridge](https://github.com/Culeot/dsh-deepseek-bridge)，0.2.5），**方向与本项目相反**，因此本插件改名为 `dsh-deepseek-web-bridge`：

| | `Culeot/dsh-deepseek-bridge` | 本项目 |
|---|---|---|
| 方向 | DSH → 网页端：让 agent 用 Playwright 驱动浏览器，把问题发给网页端 V4 Pro，拿回方案再执行 | 网页端 → DSH：把网页端已有对话导入成 DSH 会话，可在 DSH 内继续对话 |
| 依赖 | 需要浏览器 + 保存的登录态（Playwright） | 分享链接零凭据；账号直读是可选项 |
| 产物 | 一次「提问→方案→执行」的运行记录 | DSH 里一条静态历史会话，可继续对话 |
| 名字 | `dsh-deepseek-bridge` | `dsh-deepseek-web-bridge` |

## 开发与测试

零构建、零运行时依赖：`index.js` 是 Cordis 直接加载的 ESM，`client.js` 就是浏览器 bundle。

```powershell
# 离线测试（不需要安装插件，也不会写入真实会话）
$env:ELECTRON_RUN_AS_NODE = '1'
$env:DSH_INSTALL_DIR = 'F:\Program Files\DeepSeek Harness\resources\app.asar\dsh'
& 'F:\Program Files\DeepSeek Harness\DeepSeek Harness.exe' test\smoke.mjs
```

测试文件：

| 文件 | 覆盖 |
|---|---|
| `test/smoke.mjs` | 事件模板、system head、配对与裁剪不变量 |
| `test/writer-e2e.mjs` | 真实持久化后端写入 → 读回 → 恢复 |
| `test/attach.mjs` | Workspace attach 的四种失败路径与幂等 |
| `test/multi-workspace.mjs` | 同一分享跨工作区独立、同工作区去重 |
| `test/workspace-sandbox.mjs` | 写入路径逃逸拒绝 |
| `test/browse-offline.mjs` | 列表→选择→加载（mock fetch） |
| `test/share-offline.mjs` | 分享适配器限量与完整性校验 |

`test/share-real.mjs`、`test/web-token-live.mjs`、`test/browse-live.mjs` 会访问网络，需要真实分享链接或 token。

## License

MIT。这是非官方社区插件，与 DeepSeek 无隶属关系。
