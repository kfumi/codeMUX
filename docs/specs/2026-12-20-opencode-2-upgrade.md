# OpenCode 2.0 接入升级设计

- **日期**：2026-12-20
- **状态**：Implemented（已完成）
- **关联计划**：[2026-12-20-opencode-2-upgrade.md](../plans/2026-12-20-opencode-2-upgrade.md)
- **前序设计**：[2026-07-12-opencode-sdk-agent.md](2026-07-12-opencode-sdk-agent.md)、[2026-08-05-codemux-managed-sdk-runtime.md](2026-08-05-codemux-managed-sdk-runtime.md)、[ADR 0017](../adr/0017-opencode-free-models-virtual-provider.md)

---

## 1. 背景与目标

CodeMUX 当前接入的是 OpenCode 1.x（托管 npm 包为 `opencode-ai` 与 `@opencode-ai/sdk`，最高止步于 `1.19.6`）。OpenCode 2.0（当前 npm 最新 `2.6.6`）进行了全面的架构与协议重写：npm 包名迁移到 `@opencode/cli` / `@opencode/client`，HTTP 服务端引入随机启动口令鉴权，客户端方法、SSE 事件流、配置 Schema 以及本地 `opencode.db` SQLite 表结构均发生破坏性变更。

### 已确认的设计决策

1. **核心接入架构**：继续由 CodeMUX 托管 `@opencode/cli` + `@opencode/client`，按需拉起独立 `opencode serve` 实例，保留按会话隔离模型、凭证、MCP 与附加目录的能力。
2. **彻底切换 2.x**：不维护 1.x / 2.x 双协议分支，移除 1.x SDK 适配代码以保持架构简洁。
3. **旧 1.x Runtime 升级体验**：检测到本机已安装的托管 Runtime 为 1.x（或不符合 2.x 包结构）时，显式标记为“不兼容 / 需升级到 2.x”，在设置页与会话启动入口给出清晰提示和一键安装 2.x 按钮；不静默联网下载，2.x 安装成功后再切换。
4. **历史与子代理读取**：继续在 Rust daemon 侧直读 `opencode.db`，适配 2.x 新 SQLite Schema（`session_v2` / `session_message` / `session_part`），保留免启动 server 秒开历史、token 统计、revert 状态与子代理历史的体验。
5. **功能范围**：本期完成**功能等价的 2.0 完整迁移**（会话、流式输出、思考块、工具调用、原生权限审批、提问表单、revert、fork、compact、agent 切换、子代理、历史读取、MCP 同步、Skills 同步）；对 2.0 新增事件做兼容处理不报错，新交互（Code Mode 专有展示、后台任务面板等）留待后续迭代。

---

## 2. OpenCode 1.x → 2.x 破坏性变更核验基线（基于 2.6.6 实测）

通过拉取真实 `@opencode/cli@2.6.6` 与 `@opencode/client@2.6.6` 并启动隔离 `opencode serve` 实测，确认以下 6 项核心变化：

| 维度 | OpenCode 1.x（现状） | OpenCode 2.x（`2.6.6` 实测） |
|---|---|---|
| **npm 包名** | `opencode-ai` + `@opencode-ai/sdk` | `@opencode/cli` + `@opencode/client`（另附 `@opencode/protocol`、`@opencode/schema`） |
| **二进制路径** | `node_modules/opencode-ai/bin/opencode[.exe\|.cmd]` | `node_modules/@opencode/cli/bin/opencode.exe`（Windows；由 `postinstall.mjs` 从平台可选包硬链/复制）；Unix 下按 `package.json#bin` 定位 |
| **Server 启动与鉴权** | `@opencode-ai/sdk/server` 的 `createOpencodeServer()`，无鉴权 | 无独立 server helper 包；直接 `spawn(opencode, ['serve', '--hostname', '127.0.0.1', '--port', '0'])`，stdout 输出 `server listening on http://127.0.0.1:<port>` 与 `server password <token>`，请求需 Basic Auth（`username: "opencode"`） |
| **Client API** | `createOpencodeClient({ baseUrl, directory })`，返回 `{ data, error }` | `OpenCode.make({ baseUrl, headers })`（`@opencode/client` Promise 导出），直接返回结果或抛 `ClientError`；`location: { directory }` 按请求传入 |
| **SSE 事件结构** | `{ type, properties: { ... } }`，`message.part.updated` / `message.part.delta` 混用 | `{ id, created, type, data: { ... }, durable? }`；细粒度类型化事件：`session.text.*`、`session.reasoning.*`、`session.tool.*`、`session.step.*`、`session.execution.*`、`session.compaction.*`、`form.*`、`permission.*` |
| **配置 Schema** | 顶层 `provider`（含 `npm` / `options`）、顶层 `mcp.<name>` | 顶层 `providers`（含 `package` / `settings` / `canonical` / `env`）、`mcp.servers.<name>`、`permissions` / `policies` 数组、`instructions` 数组 |
| **SQLite 存储** | `opencode.db`：`session` / `message` / `part` | `opencode.db`：`session_v2` / `session_message` / `session_part`（主键 `(message_id, ordinal)`） |

---

## 3. 分模块设计

### 3.1 托管 Runtime 升级与 1.x 不兼容检测（Rust Daemon + Frontend）

涉及模块：
- `crates/daemon/src/runtime/npm.rs`
- `crates/daemon/src/runtime/resolver.rs`
- `crates/daemon/src/runtime/types.rs` / `manager.rs`
- `src/lib/runtimeTypes.ts` 及设置页 Runtime 卡片 / 会话启动错误引导

#### 3.1.1 包规格与完整性校验
- `NpmRuntimeSpec::for_version(Provider::OpenCode, version)`：
  - 要求 `version` 主版本 `>= 2`（拒绝安装 1.x）。
  - 安装包清单改为：`["@opencode/client@<ver>", "@opencode/cli@<ver>"]`。
  - `primary_package(Provider::OpenCode)` 改为 `"@opencode/client"`（用于 `latest` 版本查询与 `node_modules/@opencode/client/package.json` 校验）。
  - 关键文件校验同时覆盖 `node_modules/@opencode/client/package.json` 与 `node_modules/@opencode/cli/package.json`。
- `candidate_binaries(Provider::OpenCode)` 与 `RuntimeResolver::local_key_binaries(Provider::OpenCode)`：
  - Windows：`node_modules/@opencode/cli/bin/opencode.exe`（兜底检查 `node_modules/.bin/opencode.cmd` 或平台包 `@opencode/cli-windows-{x64|arm64}[-baseline]/bin/opencode.exe`）。
  - macOS / Linux：`node_modules/@opencode/cli/bin/opencode` 或 `node_modules/@opencode/cli/bin/opencode.exe`（注：`@opencode/cli/package.json` 的 `bin` 声明可能统一写作 `./bin/opencode.exe`，以实际 `bin` 落盘文件为准，验收时在 Unix 侧双路径兼容）。

#### 3.1.2 旧 1.x Runtime 检测与用户引导
- 在 `RuntimeResolver` 与 `RuntimeManager::check_provider` 中增加 OpenCode 最低主版本校验（`MIN_OPENCODE_MAJOR = 2`）：
  - 若 `current_version` 存在但 `< 2.0.0`，或目录中仅存在旧包 `opencode-ai` 而缺少 `@opencode/cli` / `@opencode/client`：
    - `integrity_ok = false`
    - 状态归类为 `ManagedRuntimeStatus::Outdated`（或新增语义化提示文案，复用既有 `outdated` + 明确 `message`："当前已安装的 OpenCode 1.x Runtime 与新版 CodeMUX 不兼容，请升级到 OpenCode 2.x"；同时在 `ensure_session` 预检返回 `RuntimeErrorKind::CompatibilityFailed`，阻止用 1.x 启动并把升级引导透传到前端）。
  - 严禁静默联网下载；仅在用户点击设置页或会话提示条的“升级 / 安装 OpenCode 2.x”按钮后触发 `install_runtime(opencode)`。
  - 安装沿用既有临时目录 → 完整性校验 → 原子切换 `current` 指针流程，确保 2.x 安装失败时不破坏原有状态。

---

### 3.2 Sidecar OpenCode 2.0 驱动层

涉及模块：
- `apps/sidecar/src/sdkLoader.ts`
- `apps/sidecar/src/opencodeExecutable.ts`
- `apps/sidecar/src/opencodeSdk.ts`
- `apps/sidecar/src/opencodeRuntime.ts`
- `apps/sidecar/src/opencodeEvents.ts`
- `apps/sidecar/src/opencodePermissions.ts`
- `apps/sidecar/src/opencodeSubagentSource.ts`
- `apps/sidecar/src/opencodeSubagentObservations.ts`

#### 3.2.1 SDK 与可执行文件加载
- `sdkLoader.ts`：
  - 移除 `loadOpenCodeServerSdk`（`@opencode-ai/sdk/server` 已不存在）。
  - 新增/改造 `loadOpenCodeClientSdk` 从托管 Runtime 动态加载 `@opencode/client`（`OpenCode.make`）与 `@opencode/client/service`（`headers` 辅助函数，或自行构造 Basic Auth header）。
- `opencodeExecutable.ts`：
  - 查找路径更新为 `node_modules/@opencode/cli/bin`（优先）与 `node_modules/.bin`（兜底），不再查找 `node_modules/opencode-ai/bin`。

#### 3.2.2 自管 `opencode serve` 生命周期与鉴权
在 `opencodeSdk.ts` 中实现 `spawnOpenCodeServer`：
1. 启动命令：`spawn(executablePath, ['serve', '--hostname', '127.0.0.1', '--port', '0'], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })`。
2. 环境变量：
   - 继承宿主环境并注入 `OPENCODE_CONFIG_CONTENT = JSON.stringify(serverConfig)`。
   - 若涉及自定义 Provider 的环境变量凭证（见 3.2.3），注入对应的临时 env 变量。
3. 就绪判定：
   - 持续解析 stdout，同时捕获：
     - `server listening on (https?:\/\/127\.0\.0\.1:\d+)`
     - `server password (\S+)`
   - 默认启动超时沿用 `DEFAULT_OPENCODE_SERVER_START_TIMEOUT_MS = 60_000`（`opencode.exe` 约 273 MB，冷启动需留足余量）。
   - 若超时或子进程提前退出，清理子进程并把 stderr/stdout 摘要写入错误日志。
4. 鉴权 Header：
   - 使用 Basic Auth：`Authorization: Basic base64("opencode:<password>")`，传入 `OpenCode.make({ baseUrl, headers })`。
   - **安全约束**：不得在日志中打印 `server password` 或 `Authorization` 头。
5. 优雅关闭：
   - `close()` 先发终止信号，超时后强杀（Windows 上注意子进程清理避免孤儿进程），并在 `finally` 中删除临时 `additional-directories.md` 指令文件。

#### 3.2.3 配置构造（`buildOpenCodeServerConfig`）
适配 OpenCode 2.0 `Config.Info` Schema：
- **MCP 配置**：`toOpenCodeMcpConfig(servers)` 输出结构挂到 `config.mcp.servers`（而非顶层 `config.mcp`），保留 `type: 'local'`, `command: [cmd, ...args]`, `environment: env`（注意 2.0 使用 `disabled?: boolean` 而非 `enabled: true`，不传 `disabled` 即默认启用）。
- **附加目录**：沿用 ADR 0020，将附加目录清单写成临时 Markdown 文件路径，合并进 `config.instructions` 数组。
- **模型与 Provider 配置**：
  - 原生 `opencode` 免费模型（ADR 0017）：`model: { providerID: 'opencode', model: input.model }` 或 `"opencode/<model>"`。
  - CodeMUX 自定义供应商（`codemux-openai` / `codemux-anthropic` 等）：迁移至 2.0 的 `providers.<id>` 结构（`package`、`settings`、`env`、`models`），并在实施 Phase 0 用本地 mock HTTP 服务实测确认：
    1. OpenCode 2.6.6 内置识别的 OpenAI-compatible / Anthropic `package` 名称与 `activation` 规则；
    2. API Key 是通过 `providers.<id>.settings.apiKey`、`env` 变量还是 `client.credential.create()` 生效。

#### 3.2.4 Client API 完整映射（1.x → 2.x）

| 能力 | 1.x 调用 | 2.x 调用（`@opencode/client`） |
|---|---|---|
| 创建会话 | `client.session.create({ query: { directory } })` | `client.session.create({ location: { directory }, model?, agent?, permissions? })` |
| 恢复会话 | `client.session.get({ path: { id }, query: { directory } })` | `client.session.get({ sessionID })` |
| 删除会话 | `client.session.delete({ path: { id } })` | `client.session.remove({ sessionID })` |
| Fork 会话 | `client.session.fork({ path: { id }, body: { messageID } })` | `client.session.fork({ sessionID, before? })`（`before` 语义需对照 `message.list` 边界） |
| 发送 Prompt | `client.session.promptAsync({ path, query, body: { model, agent, parts } })` | `client.session.prompt({ sessionID, text, files?, delivery? })`（切模型/切 agent 必要时先调 `switchModel` / `switchAgent`） |
| 切换 Agent | 裸 `fetch('/api/session/:id/agent')` | `client.session.switchAgent({ sessionID, agent })` |
| 切换 Model | 随 `promptAsync` 传递 | `client.session.switchModel({ sessionID, model: { providerID, id, variant? } })` |
| 压缩会话 | `client.session.compact` / `summarize` | `client.session.compact({ sessionID, delivery? })` |
| 中断执行 | `client.session.abort({ path: { id } })` | `client.session.interrupt({ sessionID })` |
| 回退（Rewind） | `client.session.revert({ path, body: { messageID } })` | `client.session.revert.stage({ sessionID, messageID, files: false })` + 视语义确认是否 `commit` |
| 查询运行状态 | `client.session.status({ query })` | `client.session.active()`（判断 `sessionID in activeMap`） |
| 权限回复 | `client.postSessionIdPermissionsPermissionId(...)` | `client.permission.reply({ sessionID, requestID, decision })` |
| 提问回复 | 裸 `fetch('/question/:id/reply')` | `client.session.form.reply({ sessionID, formID, answer })`（取消用 `form.cancel`） |
| 订阅事件 | `client.event.subscribe({ query })` | `client.event.subscribe({ signal, onActivity })`（AsyncIterable） |

> **图片附件说明**：1.x 通过 `promptAsync` 的 `parts: [{ type: 'file', mime, filename, url: dataUrl }]` 发送；2.x `session.prompt` 接收 `files: [{ uri, source: { type: 'inline' }, name }]`（或结合 `experimental.blob.create` / data URI，Phase 0 实测确认 data URI 直接作为 `uri` 是否被接受）。

#### 3.2.5 SSE 事件流映射（`opencodeEvents.ts`）
2.x 事件格式统一为 `{ id, created, type, data }`，且把思考、正文、工具、步骤、执行生命周期彻底拆分，**不再需要 1.x 中 `idleStreamKind` / `nextSection` 的启发式猜测**：

| 2.x 事件类型 | 关键 `data` 字段 | 映射到的 CodeMUX 事件 |
|---|---|---|
| `session.reasoning.started` / `.delta` / `.ended` | `sessionID`, `assistantMessageID`, `ordinal`, `delta` / `text` | `stream_event`（`thinking` block start/delta/stop） + 最终 `assistant` thinking block |
| `session.text.started` / `.delta` / `.ended` | `sessionID`, `assistantMessageID`, `ordinal`, `delta` / `text` | `stream_event`（`text` block start/delta/stop） + 最终 `assistant` text block |
| `session.tool.input.started` / `session.tool.called` | `sessionID`, `assistantMessageID`, `id`, `name`, `input` | `tool_started`（跳过提问/表单类内置工具，避免与 `form.created` 重复） |
| `session.tool.progress` | `sessionID`, `id`, `metadata` | 工具进度更新 / 子代理观测（`opencodeSubagentObservations.ts`） |
| `session.tool.success` / `session.tool.failed` | `sessionID`, `id`, `content`, `error`, `metadata` | `tool_finished`（`is_error: false / true`） |
| `session.step.ended` / `session.usage.updated` | `sessionID`, `tokens`, `cost`, `finish` | 上下文 token 用量快照更新 |
| `session.execution.succeeded` / `session.idle` | `sessionID` | Turn 结束 `result`（`subtype: 'success'`） |
| `session.execution.failed` | `sessionID`, `error` | Turn 结束 `result`（`subtype: 'error'`） |
| `session.execution.interrupted` | `sessionID`, `reason` | Turn 中断收尾 |
| `session.compaction.started` / `.ended` / `.failed` | `sessionID`, `reason`, `text` | Compaction 边界标记（抑制摘要正文误渲染为普通回答） |
| `permission.asked` / `permission.replied` | `id`, `sessionID`, `action`, `resources`, `save`, `metadata`, `message` | 写入 `OpenCodePermissionRegistry`，投影为 CodeMUX `permission_request` |
| `form.created` / `form.replied` / `form.cancelled` | `form`（`id`, `sessionID`, `title`, `fields`） | 投影为 CodeMUX `ask_user_question` 交互请求 |
| 其他 2.x 新增事件（如 `artifact.updated`、`experimental.*`、`session.tool.durable` 等） | — | 安全忽略（仅在 `DEBUG_OPENCODE_EVENTS` 下记录调试日志），绝不抛错或中断流 |

---

### 3.3 Daemon 历史与子代理读取（Rust）

涉及模块：
- `crates/daemon/src/agent/opencode_history.rs`
- `crates/daemon/src/agent/opencode_subagent_history.rs`

基于实测的 `opencode.db` V2 Schema 进行适配：
1. **表名与列映射**：
   - 会话表：`session_v2`
     - `id`, `parent_id`, `agent`, `title`, `revert`, `cost`, `tokens_input`, `tokens_output`, `tokens_reasoning`, `tokens_cache_read`, `tokens_cache_write`, `time_created`, `time_updated`。
   - 消息表：`session_message`
     - `id`, `session_id`, `type`（`'user'` / `'assistant'` / `'compaction'` / `'synthetic'` / `'system'` 等）, `seq`, `time_created`, `time_updated`, `data`（JSON）。
     - 排序键改为 `ORDER BY seq ASC, time_created ASC, id ASC`。
   - 分片表：`session_part`
     - `message_id`, `session_id`, `ordinal`, `type`（`'text'` / `'reasoning'` / `'tool'` 等）, `call_id`, `time_created`, `time_updated`, `data`（JSON）。
     - 排序键改为 `ORDER BY ordinal ASC`。
2. **字段解析**：
   - `session_v2.revert` JSON 解析为 `SessionRevert { messageID, partID?, snapshot?, files? }`，按 `messageID` 截断隐藏已回退消息。
   - `session_message`（`type = 'assistant'`）的 `data` 中读取 `tokens` / `model` / `agent` / `finish` / `error`，结合 `session_part` 按 `ordinal` 重建 `thinking` / `text` / `tool_use` / `tool_result` 事件序列。
   - `opencode_subagent_history.rs` 改为查 `session_v2 WHERE parent_id = ?1`，并复用 V2 消息与分片解析器。
3. **表缺失容错**：
   - 若用户本机 `opencode.db` 尚未完成 2.0 首次迁移（缺少 `session_v2` 表），返回空历史并记 `debug` 日志，不崩溃、不误报数据库损坏。

---

### 3.4 MCP 与 Skills 生态适配（Rust）

- **MCP 同步**（`crates/daemon/src/mcp/adapters/opencode.rs`）：
  - `sync_single_server` 改为写入 `config["mcp"]["servers"][name]`。
  - `remove_server` 从 `config["mcp"]["servers"]` 移除；若同时存在旧版顶层 `config["mcp"][name]`（且 key 非 `"servers"` / `"timeout"`），一并清理以免残留。
  - 保持 `type: "local"`（`command` 数组 + `environment`）与 `type: "remote"`（`url` + `headers`）格式对齐 `@opencode/schema/mcp`。
- **Skills 同步**（`crates/daemon/src/skills/adapters/opencode.rs`）：
  - 核验 2.0 全局 Skills 目录仍为 `~/.config/opencode/skills`，若无变化则保持现有实现并补充确认测试。

---

## 4. 非目标（Out of Scope）

- 不保留 OpenCode 1.x 运行时执行兼容。
- 不接入用户本机共享的 OpenCode 2.0 全局后台 Daemon（`opencode service`）。
- 不在本期新增 Code Mode 专属 UI、后台任务（Background Jobs）面板或 Artifacts 预览卡片。
- 不改用 `@opencode/sdk` 进程内托管或 `opencode acp`。

---

## 5. 主要风险与 Phase 0 实测验证项

在正式改写业务代码前，必须通过本地最小化探测脚本（连接本地 mock LLM HTTP server）一次性验证以下 4 项事实：

1. **自定义 Provider 注入方式**：确认 `codemux-openai` / `codemux-anthropic` 在 2.6.6 下如何通过 `OPENCODE_CONFIG_CONTENT`（`providers` + `package` + `settings`）或 `client.credential.create()` 被 `provider.list()` / `session.prompt()` 正常识别并真实发出请求。
2. **多模态图片附件格式**：确认 `session.prompt({ files: [...] })` 是否直接支持 `data:image/...;base64,...` inline URI，还是需先调 `experimental.blob.create`。
3. **真实对话落库后的 `session_message.data` 与 `session_part.data` 样本**：通过一次完整 tool-call + reasoning + text 回合，抓取 `opencode.db` 中真实写入的 JSON 行，作为 `opencode_history.rs` 与 `opencode_subagent_history.rs` 单元测试的权威夹具。
4. **Form（提问）与 Permission（权限）真实事件样本**：验证 `form.created` 的 `fields` 结构与 `session.form.reply` 的 `answer` 映射，确保单选/多选/自由文本问答语义与 1.x 对齐。

---

## 6. 验收标准

1. **Runtime 管理**：设置页可识别旧 1.x Runtime 为不兼容并提示升级；一键安装 `@opencode/cli@2.x` + `@opencode/client@2.x` 成功且完整性校验通过。
2. **核心对话链路**：使用原生 `opencode` 免费模型与 CodeMUX 自定义供应商（OpenAI-compatible / Anthropic）均可正常发起多轮对话、流式输出思考与正文、图片附件、中断执行。
3. **交互与控制**：工具调用、原生权限审批（once/always/reject）、用户提问表单（单选/多选）、会话 Fork、Rewind、Compact、Agent 切换（Plan/Build）均正常工作。
4. **历史与子代理**：重启 CodeMUX 后无需启动 `opencode serve` 即可从 `opencode.db` 完整还原历史对话、上下文 token 统计、revert 截断点与子代理时间线。
5. **生态与测试**：`opencode.json` MCP 写入 `mcp.servers`；`cargo fmt --check`、`cargo clippy -- -D warnings`、`cargo test`、根与 sidecar 的 `npx vitest run`、`npm run build`、`npm run build:daemon` 全部通过。
