# Changelog

本项目所有重要变更将记录在此文件。

格式基于 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.0.0/)，
版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [Unreleased]

自 0.1.0 以来的主要变更，将在正式开源版本中一并发布。

### Added

#### Agent 运行时
- 接入 `OpenCode` 作为第三个完整可用的 Agent 运行时，基于官方 `@opencode-ai/sdk`
  - 随应用分发独立 OpenCode Server，用户无需单独安装
  - 支持会话持久化与恢复、原生权限请求桥接（`once` / `always` / `reject`）
  - 支持 `plan` / `build` 双 Agent 切换，对应 Plan Mode
  - 支持图片附件输入与 `question.asked` 交互问答
  - 复用 CodeMUX 统一事件模型、工具卡片、权限审批 UI
  - SSE 事件订阅、去重、归一化与异常重连
- `Codex` 增加 Strict Local Plan Mode，会话级保存权限与计划模式
- `Claude Code`、`Codex`、`OpenCode` 三套运行时统一接入 MCP / Skills 适配器

#### 任务与自动化
- 新增工作任务看板（待办 / 进行中 / 等你处理 / 完成四列）：任务按项目配额排队，在 `git worktree` 隔离分支里创建真实会话执行，完成后可合并 / 标记完成 / 重新开始
- 新增定时任务：支持一次性、每日、每周、间隔等时点，到点自动新建会话执行指令，带启停开关、立即执行与运行历史

#### 对话与工作区
- 新增内置浏览器侧边面板：沙箱 webview（独立 partition、可配 CDP），随「设置 → 浏览器控制」开关提供内置 `codemux-control` MCP，支持选取网页元素加入对话
- 新增对任意用户消息的回退（可同时回滚文件）与从任意回复分叉出新会话
- 整轮 AI 输出折叠为「已处理 + 时长 + 步骤数」，可展开查看思考、工具卡片与子智能体过程
- 新增流式输出速度显示（`xx.x tok/s`）
- 支持导入 Claude Code / Codex / OpenCode 的外部 CLI 会话历史
- 子智能体拥有独立时间线与实时预览面板
- 模型无视觉能力时，可用兜底视觉模型解析图片后注入上下文

#### 外观
- 外观可自定义主题、强调色、界面字体与字号、代码字号、圆角风格与幕布宽度，实时生效并持久化

#### 客户端
- 前端统一为一套构建（`dist-web/`）：桌面 UI、同机浏览器与手机浏览器共用；局域网 / 远程通过扫码配对访问

#### Provider 与模型
- 重构 Provider Profile：按 Claude Code / Codex / OpenCode 分标签管理
- Claude Code 默认供应商直接复用 `~/.claude/settings.json`，切换时自动备份为 `.bak` 并支持回滚
- Claude Code 供应商支持 Sonnet / Opus / Fable 独立 1M 声明
- 新增模型选择器组件，替代原下拉选择，支持品牌图标与 1M 标记
- OpenCode 支持多 AI SDK Adapter（`@ai-sdk/openai`、`@ai-sdk/anthropic`、`@ai-sdk/openai-compatible`、`@ai-sdk/google`、`@ai-sdk/amazon-bedrock`）

#### 使用统计与用量
- 新增使用统计页面：365 天活跃热力图（按 token 消耗着色）
- 每日 token 堆叠柱状图，分输入 / 缓存 / 输出三段
- 按 Agent / 模型分布统计，支持时间窗口（7 / 30 / 90 / 365 天）与 Agent 类型筛选
- 概览卡片：会话总数、累计 token、缓存命中率
- 后端聚合 365 天 token 数据，从各 Agent 原生历史中提取

#### 对话与交互
- 新增 `AskUserQuestion` 交互卡片，支持选项选择与自由文本回答
- 新增图片附件输入与预览（多模态）
- 新增实时上下文使用进度组件，展示 token 占用与上下文窗口占比
- 切换至 `@assistant-ui/react` 作为对话运行时框架

#### 工作区
- Git 分支管理：分支切换、新建分支、AI 辅助生成 Commit Message
- Git Commit / Push 一站式操作（含未暂存改动选项）
- Plan Preview 面板

#### 系统通知与提示音
- 任务完成、权限审批、用户问答时自动触发系统通知
- 内置多种提示音（bell / chime / ding / success / task-complete），支持预览与切换

#### 自动更新
- 启动时检查 GitHub Releases，支持下载、校验、安装并重启的一站式流程
- 侧边栏更新入口展示版本信息与进度

#### Skills
- Skills 以 `~/.codemux/skills/` 作为单一数据源
- Windows 下按 symlink → junction → copy 回退链处理跨卷与权限问题
- 每个 Skill 维护 4 个独立的 per-agent 启用开关（Claude / Codex / Gemini / OpenCode）

#### 开发与诊断
- 开发模式性能诊断覆盖层（FPS、渲染时长等）
- 前端日志按模块前缀输出（`[agentStore]`、`[CodeMuxThread]` 等）
- Sidecar 日志包含会话初始化、输入发送、错误信息，并对大内容智能截断
- 电脑控制新增**假驱动**（`DriverHost::install_stub`）：契约测试不再需要真驱动与真桌面。原先只能靠真驱动 + 真窗口观测的不变量（翻译/裁决/闸门的顺序、脱敏之后的整形、`elementIndex` 与 `snapshotId` 的成对纪律、「写剪贴板失败就不粘贴」）现在在任何机器上都能跑，不必再整条跳过

#### 键盘快捷键
- 新增可改键的快捷键系统：9 条内置命令（后退 / 前进、新建会话、打开设置、搜索、折叠侧边栏 / 侧面板、停止生成、聚焦输入框），每条都能在「设置 → 快捷键」里重绑、禁用或恢复默认
- 键位按物理键（`event.code`）匹配，与键盘布局无关；只允许带修饰键或 F1–F12 的键位，录制时直接拒绝系统保留键位与已占用键位
- 键位覆盖存于 daemon `config.json`（随所有 Daemon Client 一致）；「显式解绑」与「用出厂默认」是两种不同状态
- 搜索对话框新增「命令」分区，搜索结果与按钮提示直接展示当前键位
- 「设置 → 快捷键」分区按分组列出全部命令：点键位即进入录制，行尾图标单独禁用或恢复该命令，标题栏右侧一键恢复全部默认
- 键位提示跟随改键：侧栏「新对话 / 搜索」在该行悬停或键盘聚焦时显示当前键位，标题栏、设置与停止按钮的 tooltip 及 `aria-keyshortcuts` 同步更新
- 决策与取舍见 [ADR 0013](docs/adr/0013-user-configurable-keyboard-shortcuts.md)

#### 电脑控制
- 新增「审批方式」设置（设置 → 电脑控制，默认最严格）：**逐次确认**（只读按会话记住、输入动作逐步问或给限时授权）/ **本会话记住**（只读免问，非敏感输入首次确认后本会话不再问）/ **持久放行**（非敏感输入不再询问，开启前再确认一次）。敏感场景（登录/支付/验证码/密码/删除/关闭防护）、受保护目标硬拒与步数上限在任何档位下都不放宽；这仍是 CodeMUX 闸门自己的口径，输入动作在智能体任何权限模式下都不豁免

#### MCP 与内置自动化
- 新增 `computer_save_screenshot`：把某个窗口的画面直接落盘成 PNG（后台截取、不抢焦点），「截图存盘」类任务不再需要模型自己拼 shell 脚本；只做窗口级，整屏仍走 `computer_screenshot`（保留前台受保护应用的整屏拒拍）。内置 MCP 的电脑控制工具由 14 增至 15
- 电脑控制的元素级动作（`computer_type` / `computer_key` / `computer_scroll` / `computer_click` / `computer_set_value`）明确 `elementIndex` 必须与 `computer_elements` 回包里的 `snapshotId` 成对：`computer_elements` 的回执现在带上 `snapshotId`，缺配对在本地即被拒并给出可行动的措辞（此前会带着驱动的 `bare element_index is not accepted` 失败）

### Changed

#### 架构（Daemon 边界）
- 移除 Tauri 壳，发布面切换为 **Electron 桌面壳 + 独立 Rust daemon 进程**（`codemux-daemon`，见 ADR 0011 / 0012）
  - daemon 为权威进程：拥有 SQLite、会话、Agent 编排、Sidecar、MCP、Skills 与定时任务，启动即监听回环并写 `daemon-run-state.json`
  - Electron 壳作为 supervisor 拉起 / 附着 / 重启 daemon（健康检查 + 版本配对仲裁），只承载窗口、托盘、通知、自动更新与 Browser Host
  - 壳崩溃不再影响权威；`src-tauri/` 目录名保留，内容为 daemon crate
  - 前端 `@tauri-apps` 依赖与 invoke 后端全部退役，壳能力改经 contextBridge（`window.codemuxDesktop`）暴露
- 自动更新迁移到 electron-updater（GitHub Releases feed），系统通知改用 Electron AppUserModelID
- 内置 Browser Host 迁移 Chromium：渲染层沙箱 `<webview>`（独立 partition，与应用 IPC 隔离），CDP 经 `webContents.debugger` 可用
- 新增 daemon→壳受控自动化接缝：桌面 UI 事件出口（sessions-changed 等）与浏览器自动化请求队列，均复用既有控制面 WS 通道
- 桌面 UI、移动伴侣（PWA）与本机 CLI 统一为 Daemon Client，共享回环 Companion REST/WS + CodeMUX Event 协议
- 「电脑控制」的活动真值与急停权威收敛到 daemon 后，删掉渲染层那条旧路径（并存期结束）：渲染层不再计算「该不该武装」、不再发武装心跳，`codemux:setEmergencyStopArmed` / `codemux:emergencyStopHeartbeat` 两个 IPC 通道、心跳看门狗（`armed-heartbeat.ts`）与工具名判定（`computerUseActivity.ts`）一并退役。现在提示条与全局 Esc **只认 daemon 的活动事件**，活性判据是控制面链路（含 Ping/Pong 保活）：链路断开、daemon 报没有活动、或注册不到全局 Esc 时一律 fail-hidden；渲染进程崩掉 / 卡死 / 根本没加载都不再影响这台机器上的提示与急停
- 「CodeMUX 正在操作电脑」提示条与全局 Esc 新增 **30s 空闲自动收起**（判据是 daemon 侧「最后一次驱动动作的时刻」）：一个回合里 CUA 调完之后模型继续做别的事时，不再长期挂着提示条、占用全局 Esc；下一次 CUA 动作重新点亮。等待你放行期间不算空闲（审批卡最长挂 120s，那段时间是你在决定）。见 [ADR 0019](docs/adr/0019-computer-use-approval-modes-and-idle-reclaim.md)

#### Agent 运行时
- 新增 `pi` 运行时：基于 pi RPC 的极简多供应商编码 Agent，支持会话恢复、工具审批、`AskUserQuestion` 与 steer

#### 界面
- 设置面板改为面板式表单切换，不再使用弹窗 Modal
- 外观设置通过 CSS 变量覆盖（`applyAppearance()`），UI 状态经 localStorage + Zustand 持久化
- 视图切换统一使用 `animate-fade-in-up` 动画
- Claude Code token 用量计算统一使用 `input_tokens + cache_read_input_tokens`，并优先取 `result` 事件的 `last_token_usage`
- Codex 启动统一从 `~/.codex/` 读取配置，保留登录与 vendor 信息

#### MCP 与内置自动化
- 内置 MCP 由 `codemux-browser` 更名为 `codemux-control`：一个 server 同时承载浏览器级（10）与电脑控制（14）工具，新名取「浏览器控制」「电脑控制」两个设置页的公共词；工具名本身不变，只有运行时全名前缀从 `mcp__codemux-browser__*` 变为 `mcp__codemux-control__*`（历史会话里的旧前缀仍被识别）
- 内置 MCP 描述精简为一行；工具清单改由 daemon 按当前开关现算——设置页显示「· N 个工具」并悬停列出全部工具名，两族工具在卡片标题上直接显示中文名（如「桌面截图」「读取页面快照」）而不是 server 名

### Fixed

- 修复冷启动白闪：主题真值在 daemon 配置里，之前要等 `fetchConfig()` 往返才给 `<html>` 打上 `.dark`，这段窗口里界面按亮色绘制；现在 `index.html` 在 `<head>` 里用一段同步引导脚本按缓存的主题先行上色，首帧即为目标主题
- 修复启动加载画面底色固定为深色导致浅色主题下「深底 → 浅底」跳色：底色改为跟随主题
- 修复侧边栏会话列表首屏先闪一下「暂无对话」空态再换成真实列表：区分「还没加载」与「确实为空」，加载中改为渲染骨架行
- 修复 Windows 主窗口隐藏到托盘后点击系统通知无法唤醒的问题
- 修复点击系统通知唤起后主窗口没有回到最顶层：Electron 迁移时丢了旧 Tauri 壳的 Z 序提升，只剩 `show + focus`，而 Windows 的前台锁会静默拒绝后台进程抢前台 —— 用户正在用别的软件时，CodeMUX 就停在它下面。现在恢复「临时置顶 → 取消置顶 → 移到最前 → 聚焦」（只提一次 Z 序，不留下常驻置顶），托盘「打开 CodeMUX」与二次启动同样受益
- 修复 OpenCode 会话中断后残留孤儿进程的问题
- 修复 Codex 会话历史恢复时上下文丢失的问题
- 修复重复权限请求导致前端重复弹窗的问题
- 修复 `computer_launch` 永远失败（报「缺少必填参数 processId」）：目标窗口的解析跑在启动应用的裁决之前，使 launch 分支成了死代码；现在按工具分派，启动应用不再需要 processId，被拒时的文案也不再误导模型去列窗口
- 修复桌面元素级动作必然失败：`elementIndex` 与驱动的 `snapshotId` 配对纪律此前没有落到工具面（`computer_type` / `computer_key` / `computer_scroll` 连参数都没有），模型只能退回像素坐标
- 修复电脑控制的敏感值脱敏形同虚设：`computer_elements` 此前转发驱动自己渲染的元素树文本（里面带 `value="原始值"`），而脱敏只作用于结构化元素 —— 密码、验证码这类值会原样进入模型上下文与会话记录。现在模型可见的树文本由 CodeMUX 用已脱敏的结构化元素自己渲染，值不可能泄漏（拿不到结构化树时宁可不给文本）；`computer_wait` 的 `value_equals` / `value_changed` 与 `text_present` / `text_absent` 落在敏感控件上也改为直接拒绝（`reason=sensitive_refused`），不再把控件的值当证据回给模型，也堵掉用子串逐字试探读值的通道
- 修复 `computer_paste` 是死工具：它在工具清单、审批摘要与技能文档里都宣传着，但参数翻译表里没有它的分支，调用必然被本地拒成「translate 不认识桌面工具 computer_paste」（403）。现在按设计实现成两步（先把文本写进系统剪贴板，再向窗口投一次 Ctrl+V），并补上必填的 `windowId` 与可选的 `deliveryMode`（驱动报 `background_unavailable` 时可显式升级）；写剪贴板失败就**不粘贴**，文案说清「你的剪贴板没有被改动」并给出替代路径（驱动 v0.30.1 的 `clipboard_write` 在部分环境恒定报 `OSError(5) 拒绝访问`，那种环境会明确报错而不是静默失败）
- 修复「CodeMUX 正在操作电脑」提示条可能比渲染层活得久：提示条宣传的是「按 Esc 急停」，但它的显示与否完全由渲染层算出的武装窗口决定 —— 渲染进程卡死、被回收、断链或回合状态卡在「在跑」时，屏幕上会一直挂着一条按不动的急停提示。现在武装期间渲染层按 5s 周期发心跳，壳侧长时间（分钟量级）收不到就自己收起提示条并解除全局 Esc；卡顿恢复后渲染层会重新声明一次，桌面操作不被误判为结束。隐藏没成功也不再只改记账：窗口层降级销毁并把「其实没隐藏成功」如实回报给调用方，宁可下次重建，也不谎称已消失
- 修复提示条在副屏操作时出现在主屏：定位从「主屏工作区」改为**光标所在显示器**，并跟随显示器增删/改分辨率重定位（此前换屏后它会留在错误位置，等于没有提示）
- 修复提示条每段操作都要重新建窗 + 加载页面带来的可见延迟：隐藏改为「播完 120ms 离场动画后 `hide()`」，窗口保留复用，下一次显示立即出现，并在每次显示时重申置顶（Windows 隐藏透明窗口会清掉 `WS_EX_TOPMOST`）；系统主动关掉窗口时自愈重建
- 修正上一轮提示条兜底自己带来的反噬（复核发现）：① 看门狗原先取 15s，而窗口被遮挡/最小化时 Chromium 会把渲染层定时器压到分钟级（`main.ts` 刻意保留默认节流），于是「还活着的渲染层」被判成失联、提示条与 Esc 在长时间后台操作里每 15s 拆一次 —— 现在超时取到 120s，另外渲染进程崩溃改由 `render-process-gone` 直接收尾（不必等超时）；② 「系统关窗 + 重建失败」时窗口层只改自己的本地状态没有用，服务层会一直记着「已显示」并把后续显示请求全短路，现在经 `onVisibilityLost` 如实上报；③ 退出等待期间渲染层的武装心跳会重新声明武装，从而在关机过程里重建提示条窗口、重占全局 Esc，现在退出中一律拒绝武装且 `dispose()` 之后服务层就地失效；④ 窗口复用的首帧 `executeJavaScript(active)` 可能落在导航提交前的文档上（新文档一提交就被丢掉），首次显示会停在 opacity 0，现在页面加载完成后补一次状态切换
- 修复电脑控制审批在没人能应答时干等满两分钟：放行请求本质是「等一个界面来点」，但 daemon 此前从不检查**有没有界面能点**。于是「渲染层没武装」的第三种运行形态（PC 浏览器 / 手机浏览器 / 无人值守）下有两种坏行为 —— 系统里根本没有界面（定时任务跑在没开壳的机器上）时，这一步仍占满整段 120s 等待窗口；有界面但看的是**别的**会话时，请求帧广播出去没人认领，模型照样干等两分钟才拿到「超时按拒绝」。现在 daemon 按**受众**判定：控制面（桌面壳）没有客户端、本会话也没有界面在订阅时，立刻按 `no-ui` 收口；「可能有人看到」（壳在跑，或有人正看着这条会话）时保留整段等待窗口，不砍掉「用户两分钟内打开会话放行」这条既有能力；唯一能展示审批卡的界面断开时，挂起的放行一起按「放行界面已断开」收口，而不是让模型干等满超时
- 修复「正在操作电脑」在没人开界面时既看不见也停不下来：提示条与全局 Esc 此前完全由桌面渲染层算出的窗口决定，于是无人值守（定时任务/后台会话）或从 PC/手机浏览器发起的电脑控制期间，机器被真实驱动而屏幕上没有任何提示、Esc 也按不到；渲染进程没了之后，按 Esc 又只能杀驱动、停不了回合。现在**活动真值与急停都上移到 daemon**：daemon 在执行每一个桌面动作前标记「这台机器正在被驱动」（按 (会话, 回合) 记账、随回合结束清除、进程重启即空，不发明自己的 TTL），经控制面事件 `computer-use-activity` 广播（新接入的界面拿到一份快照），壳只做显示/输入适配器 —— 收到事件就显示/收起提示条并武装/解除全局 Esc，按 Esc 时一次调用 `/api/computer-use/estop` 把**驱动子进程、限时授权与有活动的回合**一起停下，不再依赖渲染层回话；并存期两个来源只能「加」不能「减」（任一报有活动就保持武装，两个都说没有才收起），渲染层心跳看门狗只撤渲染层那一半，控制面链路断开（含 Ping/Pong 保活判出的假死）一律 fail-hidden —— 收起提示条 + 解除 Esc，绝不挂一条按不动的「按 Esc 急停」。注意随之而来的行为变化：**后台/无人值守的电脑控制会占用本机全局 Esc**，提示条在没人开界面时也会出现（见 `docs/guides/computer-use-guide.md`）
- 修复 agent 运行时在回合结束前退出（崩溃 / 被杀 / 事件流断）后「回合真值 + 电脑控制活动」一起挂着：事件泵在 `Sidecar stream closed` 处只写一行日志，于是 `turn_active` 永远为真 —— 提示条不收起、全局 Esc 一直被占、界面卡在「正在执行」（`isSessionTurnActive` 也一直回 true）。现在流关闭时按终态对账：清回合真值并广播 `state: running=false`（界面已有的 `settleIdleTurnFromState` 兜底路径据此收尾）、清活动并广播 `computer-use-activity`（提示条收起、Esc 解除）、排队消息按同一收尾路径派发。守卫两道：只有这个回合**还挂着**时才收口（正常结束的回合重复收口会把排队消息再推一遍），且只有死掉的仍是这条会话**当前**的 sidecar 时才认（换了新 sidecar 的会话不该被旧泵的关闭作废）

## [0.1.0] - 2026-06-07

### Added
- Agent 对话面板，基于 Claude Agent SDK，支持流式响应
- 流式 Markdown 渲染，支持 GFM 语法高亮、表格、原始 HTML
- 工具调用可视化卡片，展示工具名称、参数和执行结果
- Thinking 思考块（可折叠）
- 终端输出块（终端风格渲染）
- Diff 代码对比块（统一 Diff 格式 + 语法高亮）
- Todo 列表组件，支持进度状态实时更新
- 交互式提问卡片（选项选择 + 自由文本）
- 多提供商配置：Anthropic、OpenAI 兼容端点、DeepSeek
- 每个提供商独立 API Key、Base URL、默认模型配置
- 提供商连通性测试与延迟显示
- 模型列表自动拉取
- Token 用量与费用统计（输入/缓存读取/输出 分别计价）
- MCP 服务器管理：增删改查界面
- MCP 三种传输协议支持：stdio、HTTP Streaming、SSE
- MCP 配置向导（图形化参数填写）
- MCP 启动自动探测连通性，状态指示灯
- MCP 配置双写（SQLite + `~/.claude.json`，兼容 Claude CLI）
- Skills 技能系统：从 GitHub 仓库浏览安装
- 内置技能：`find-skills`、`skill-creator`
- Skills 斜杠命令调用
- Skills 启用/禁用/卸载管理
- 文件预览面板：文件树浏览器、文件内容查看器、统一 Diff 视图
- 会话与项目管理：多会话按项目分组、重命名、删除
- 主题系统：亮色 / 暗色 / 跟随系统
- 上下文窗口进度条
- 斜杠命令系统：内置命令 + 自定义命令 + 技能命令，支持中文别名
- 自定义标题栏（frameless 窗口）
- SQLite 本地数据持久化（会话、消息、MCP、Skills）
- Windows / macOS / Linux 跨平台支持

---

## 版本说明

- **Added** — 新功能
- **Changed** — 已有功能的变更
- **Deprecated** — 即将移除的功能
- **Removed** — 已移除的功能
- **Fixed** — Bug 修复
- **Security** — 安全相关
