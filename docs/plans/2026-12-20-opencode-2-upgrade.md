# OpenCode 2.0 接入升级实施计划

- **日期**：2026-12-20
- **关联 Spec**：[2026-12-20-opencode-2-upgrade.md](../specs/2026-12-20-opencode-2-upgrade.md)
- **执行策略**：按依赖顺序分 6 个 Phase 推进；每个 Phase 独立可编译、可测、可回滚。

---

## Phase 0：端到端契约实测（消除未知项）

**目标**：在修改仓库代码前，用本地临时脚本连接 mock LLM HTTP 服务跑通 OpenCode `2.6.6` 的 4 个关键契约点，固化真实样本。

- [ ] **0.1 自定义 Provider 与凭证注入验证**
  - 在临时脚本中启动本地 mock OpenAI-compatible & Anthropic HTTP 服务。
  - 验证 `OPENCODE_CONFIG_CONTENT` 中 `providers.<id>`（`package` / `settings` / `env` / `models`）或 `client.credential.create()` 的正确配置写法，确保 `session.prompt()` 能真实命中 mock HTTP 服务。
- [ ] **0.2 图片附件与 Form 提问验证**
  - 验证 `session.prompt({ files: [...] })` 传 inline data URI 的实际行为（或 `experimental.blob.create` 组合）。
  - 抓取 `form.created` 的真实 `fields` 载荷与 `session.form.reply` 的 `answer` 映射格式。
- [ ] **0.3 真实 `opencode.db` V2 数据行抓取**
  - 执行一轮含 reasoning + text + tool call + revert + subagent 的 mock 对话。
  - 导出 `session_v2`、`session_message`、`session_part` 真实行作为后续 Rust 单元测试夹具。
- [ ] **0.4 核验 Skills 全局目录**
  - 确认 OpenCode 2.6.6 `client.skill.list()` 扫描 `~/.config/opencode/skills` 的行为未变。

---

## Phase 1：托管 Runtime 升级与 1.x 不兼容检测（Rust Daemon + Frontend）

**目标**：将 CodeMUX 托管 Runtime 的 OpenCode 包规格切换到 `@opencode/client` + `@opencode/cli`（`>= 2.0.0`），并让旧 1.x 安装在 UI 与启动入口得到清晰升级引导。

- [ ] **1.1 更新 npm Runtime 规格**（`crates/daemon/src/runtime/npm.rs`）
  - `Provider::OpenCode` 安装包清单改为 `@opencode/client@<ver>` + `@opencode/cli@<ver>`。
  - `primary_package(Provider::OpenCode)` 改为 `@opencode/client`。
  - `NpmRuntimeSpec::for_version(Provider::OpenCode, version)` 校验主版本 `>= 2`。
  - `candidate_binaries(Provider::OpenCode)` 更新为 `node_modules/@opencode/cli/bin/opencode.exe`（Windows）及 Unix 对应路径。
- [ ] **1.2 更新解析器与完整性校验**（`crates/daemon/src/runtime/resolver.rs`、`manager.rs`）
  - `local_key_binaries(Provider::OpenCode)` 指向 `@opencode/cli/bin/`。
  - `check_integrity(Provider::OpenCode)` 增加 `SemverVersion.major >= 2` 与 `@opencode/client/package.json` 检查。
  - 当本地 `current_version` 为 1.x 时，`RuntimeManager::check_provider` 返回 `ManagedRuntimeStatus::Outdated` + 明确不兼容提示，引导用户一键升级；`ensure_session` 预检返回 `CompatibilityFailed` 错误。
- [ ] **1.3 前端升级提示核对**（`src/lib/runtimeTypes.ts` 及设置页 Runtime 组件）
  - 确认现有 `outdated` 状态与 `compatibility_failed` 错误在设置页与会话启动入口均展示清晰的“升级到 OpenCode 2.x”操作按钮与提示文案，不静默触发下载。
- [ ] **1.4 测试**
  - 更新 `crates/daemon/src/runtime/{npm,resolver,seam}.rs` 单元测试（覆盖 2.x 完整包、缺失二进制、1.x 旧版本拒绝与升级状态）。

---

## Phase 2：Sidecar Server 进程管理与 Client SDK 适配

**目标**：在 `apps/sidecar/` 中完成 `@opencode/client` 动态加载、自管 `opencode serve` 启动/鉴权/关闭、2.0 配置构造与全部 Client API 迁移。

- [ ] **2.1 更新可执行文件与 SDK 加载器**
  - `apps/sidecar/src/opencodeExecutable.ts`：查找 `node_modules/@opencode/cli/bin`（优先）和 `node_modules/.bin`。
  - `apps/sidecar/src/sdkLoader.ts`：移除 `loadOpenCodeServerSdk`；更新 `loadOpenCodeClientSdk` 加载 `@opencode/client`（`OpenCode.make`）。
  - `apps/sidecar/package.json`（devDependencies 类型声明，如需要）：将 `@opencode-ai/sdk` 替换为 `@opencode/client`（注意遵守 AGENTS.md：严禁添加到 `dependencies`）。
- [ ] **2.2 实现 `spawnOpenCodeServer` 与 Basic Auth**（`apps/sidecar/src/opencodeSdk.ts`）
  - 启动 `opencode serve --hostname 127.0.0.1 --port 0`，通过环境变量注入 `OPENCODE_CONFIG_CONTENT`。
  - 解析 stdout 中的 `server listening on ...` 与 `server password ...`，构造 Basic Auth Header（日志严格脱敏）。
  - 保留 60s 启动超时、优雅关闭超时保护、以及临时 `additional-directories.md` 清理。
- [ ] **2.3 重写 `buildOpenCodeServerConfig` 与 Client 端口实现**（`apps/sidecar/src/opencodeSdk.ts`）
  - 适配 2.0 Config Schema：`providers`、`mcp.servers`、`instructions`。
  - 按 Spec 3.2.4 映射表切换全部 `OpenCodeClientPort` 方法：`createSession`、`restoreSession`、`forkSession`、`deleteSession`、`prompt`、`compactSession`、`abort`（`interrupt`）、`revertSession`（`revert.stage`/`commit`）、`sessionStatus`（`active`）、`switchAgent`、`respondToPermission`（`permission.reply`）、`respondToQuestion`（`session.form.reply`）、`subscribe`（`event.subscribe`）。
- [ ] **2.4 适配 `opencodeRuntime.ts` 与 `opencodePermissions.ts`**
  - 对齐 `prompt` 模型切换（`switchModel` / `switchAgent`）、权限请求字段（`action` / `resources` / `save` / `source`）与 Form 提问回复载荷。
- [ ] **2.5 单元测试**
  - 更新 `opencodeExecutable.test.ts`、`opencodeSdk.test.ts`、`opencodePermissions.test.ts`、`opencodeRuntime.test.ts`。

---

## Phase 3：Sidecar 事件流与子代理观测适配

**目标**：重写 2.0 事件流投影逻辑，移除 1.x 的启发式流分块猜测，确保流式渲染、工具状态、权限/表单与子代理观测全部等价工作。

- [ ] **3.1 重写 `apps/sidecar/src/opencodeEvents.ts`**
  - 适配 `{ id, created, type, data }` 信封结构。
  - 按 Spec 3.2.5 完整映射 `session.reasoning.*`、`session.text.*`、`session.tool.*`、`session.step.*`、`session.execution.*`、`session.idle`、`session.usage.updated`、`session.compaction.*`、`permission.asked/replied`、`form.created/replied/cancelled`。
  - 对未知 2.0 新事件（如 `artifact.updated`、`experimental.*` 等）安全忽略，不报错、不断流。
- [ ] **3.2 适配子代理实时观测**（`apps/sidecar/src/opencodeSubagentSource.ts`、`opencodeSubagentObservations.ts`）
  - 对齐 2.0 工具事件与子会话事件结构，确保子代理时间线与流式尾迹继续工作。
- [ ] **3.3 单元测试**
  - 更新 `opencodeEvents.test.ts`、`opencodeSubagentSource.test.ts`，覆盖 Phase 0 抓取的真实事件序列。

---

## Phase 4：Rust Daemon 历史与子代理读取适配（`opencode.db` V2）

**目标**：让 `opencode_history.rs` 与 `opencode_subagent_history.rs` 基于 2.0 SQLite Schema（`session_v2` / `session_message` / `session_part`）还原完整历史。

- [ ] **4.1 适配 `crates/daemon/src/agent/opencode_history.rs`**
  - 查询表切换至 `session_v2`、`session_message`、`session_part`。
  - 适配消息排序（`seq ASC, time_created ASC, id ASC`）与分片排序（`ordinal ASC`）。
  - 适配 `session_v2.revert`、`tokens_*`、`session_message.data` 与 `session_part.data`（text / reasoning / tool / compaction）解析。
  - 增加缺表容错（`session_v2` 不存在时返回空历史而非报错）。
- [ ] **4.2 适配 `crates/daemon/src/agent/opencode_subagent_history.rs`**
  - 子会话查询改为 `SELECT id, agent, title FROM session_v2 WHERE parent_id = ?1 ORDER BY time_created ASC, id ASC`。
  - 复用 V2 消息与分片解析逻辑。
- [ ] **4.3 单元测试**
  - 使用 Phase 0 抓取的真实 V2 Schema 与数据行更新全部 Rust 单元测试。

---

## Phase 5：MCP / Skills 适配器与清理

**目标**：完成项目级配置同步适配，清理残留的 1.x 引用。

- [ ] **5.1 更新 `crates/daemon/src/mcp/adapters/opencode.rs`**
  - `sync_single_server` 写入 `config["mcp"]["servers"][name]`。
  - `remove_server` 从 `config["mcp"]["servers"]` 移除，并顺带清理旧版顶层残留的 `config["mcp"][name]`（保护 `servers` 与 `timeout` 字段）。
  - 补充单元测试。
- [ ] **5.2 确认 `crates/daemon/src/skills/adapters/opencode.rs`**
  - 基于 Phase 0.4 核验结果确认路径与同步逻辑，必要时更新并补测。
- [ ] **5.3 清理 1.x 死代码与过时注释**
  - 全局检索 `@opencode-ai/sdk`、`opencode-ai`、`createOpencodeServer`、`promptAsync`、`postSessionIdPermissionsPermissionId`，确保无遗留死代码。

---

## Phase 6：全链路验证与门禁检查

- [ ] **6.1 Sidecar 构建与测试**
  - `cd apps/sidecar && npm run build && npx vitest run`
- [ ] **6.2 Rust Daemon 格式化、Lint、测试与编译**
  - `cd crates/daemon && cargo fmt --all -- --check`
  - `cd crates/daemon && cargo clippy --all-targets --all-features -- -D warnings`
  - `cd crates/daemon && cargo test --all-features`
  - `npm run build:daemon`（按 AGENTS.md 规定始终重新编译 daemon 二进制）
- [ ] **6.3 前端构建与全量测试**
  - `npm run build`
  - `npm run build:web`
  - `npx vitest run`
- [ ] **6.4 手工冒烟验收（`npm run dev:desktop`）**
  - 验证设置页检测到旧 1.x Runtime 时的升级提示与一键安装 2.x。
  - 验证原生 `opencode` 免费模型与自定义 Provider 对话、流式思考/正文、图片附件、工具审批、提问表单、Fork、Rewind、Compact、Agent 切换、重启后历史还原与子代理时间线。
