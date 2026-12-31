# Light Space Project Rules

Light Space（轻空间）是基于**独立常驻守护进程 + tmux 原生通信**的多项目 Agent Router 与微信中控服务，统一打通 **微信（iLink）/ 终端 TUI ↔ Router（`agy`）↔ 多项目 Worker**。

## 1. 代码或配置修改后必须热重启服务生效

- 每次修改 `src/`、`bin/` 或 `config/` 并完成校验（`npm run check && npm test`）后，**必须**执行 `lightspace reload`（或 `lightspace restart`，默认已走安全热重启）使改动立即生效。
- 热重启前会自动执行 `node --check` 语法预检与沙盒启动自检（`--verify-boot`），失败直接拦截且不影响运行中的旧服务；通过后仅切换控制面 `service.mjs`，**完整保留 tmux 会话、Router 对话上下文、Panel 和所有运行中的 Worker 窗口**，在 `w-lightspace` 内自举修改也能安全完成热更新。
- 仅在需要彻底销毁并重建 tmux 会话时才显式使用 `lightspace restart --cold` 或 `lightspace down && lightspace up`；仅修改 `lightspace.json` 时会自动热加载，也可手动运行 `lightspace reload-config`。
- 重启后应通过 `lightspace status` 确认 Router 已进入 `就绪` 状态且微信已连接（若配置启用了微信）；如有异常，执行 `lightspace logs` 查看 `state/service.log`。

## 2. 技术栈与目录结构

- **运行环境**：Node.js `>=24.0.0`，纯 ESM（`.mjs`），**零第三方 npm 依赖**。微信桥接默认使用内置的 `src/weixin-ilink.mjs`；仅当配置了 `weixin.bridgeSrc`（或 `LIGHTSPACE_WEIXIN_BRIDGE`）时才用 Node 原生 TS strip 加载外部 `pi-weixin-bridge` 的 `.ts` 模块。
- **单实例与稳态内核**：`cli.mjs` 通过 `flock -n state/service.lock` 拉起极简内核 `src/supervisor.mjs`，由其看护控制面 `src/service.mjs`（热重启退出码 `75` 零退避无缝拉起，异常崩溃指数退避自恢复并带熔断）；控制面使用 Unix Domain Socket（`/tmp/lightspace-<uid>-<hash>/service.sock`，权限 `0600`）传输换行分隔 JSON-RPC，`client.mjs` 对瞬时断连自带短退避重试。

| 路径 | 职责 |
| --- | --- |
| `bin/lightspace` | CLI 入口包装脚本，解析符号链接后执行 `src/cli.mjs` |
| `config/lightspace.json` | 默认配置（工作目录、tmux 会话名、并发上限、代理、Router/Worker 默认客户端、微信桥接路径、初始项目列表） |
| `src/cli.mjs` | 命令行接口（`up`/`down`/`reload`/`restart`/`reload-config`/`attach`/`status`/`send`/`projects`/`logs`）与启动前沙盒自检 |
| `src/supervisor.mjs` | 极简稳态内核（持有 `flock`，看护 `service.mjs` 无缝热重启与崩溃退避自恢复） |
| `src/service.mjs` | 常驻控制面：管理 tmux 窗口认领/生命周期、持久化入站队列、微信桥接、Worker 调度、配置热加载与 JSON-RPC 服务 |
| `src/client.mjs` | Unix Socket JSON-RPC 客户端（`rpcCall`），供 CLI / MCP / Hook / Pi 扩展共用 |
| `src/runtime.mjs` | 路径解析、配置合并、`cleanEnv`、`findBin`、实例注册表（`LIGHTSPACE_INSTANCES_FILE` → 仓库内旧 `config/instances.json` → `~/.lightspace/instances.json`），以及 `~/.gemini/config/{mcp_config,hooks}.json` 的幂等注册 |
| `src/clients.mjs` | **客户端适配器注册表**：每个 CLI 的元数据、Router 支持级别（full/basic/none）、安装/登录引导、登录态检测（只看凭证是否存在）、`routerLaunch`/`workerLaunch` 启动命令；setup/doctor/capabilities/service/worker-manager 均从此读取 |
| `src/setup.mjs` | `lightspace setup`（= 无参 `init`，首次运行 `lightspace` 自动进入）四步向导：检查环境 → 选主 Agent/Worker → 扫码绑微信 → 启动；`lightspace doctor` 体检（阻断问题时退出码 1） |
| `src/weixin-ilink.mjs` / `src/qrcode.mjs` | 内置零依赖 iLink 微信桥接（移植自 pi-weixin-bridge，MIT，见 `THIRD_PARTY_NOTICES.md`）与终端二维码编码器 |
| `src/mcp-server.mjs` | stdio MCP 服务，严格按 `LIGHTSPACE_ROLE` 门控工具暴露 |
| `src/router-hook.mjs` | `agy` 生命周期 Hook（`SessionStart` / `PreInvocation` / `Stop`），读取 `transcript_full.jsonl` 回传最终回复与单次请求 token 用量 |
| `src/router-context.mjs` / `src/claude-router-hook.mjs` / `src/codex-hook.mjs` | Router 上下文读数、手动与自动压缩共用的状态机，以及 Claude / Codex 专用生命周期 Hook |
| `src/worker-manager.mjs` | 多项目 Worker 调度、热窗口复用、串行/并行控制、原生回调与 tmux 屏幕轮询兜底 |
| `src/pi-worker-ext.mjs` | Pi Worker 专用极简扩展，在 `turn_end` 时将最终回复通过 RPC 推回 Light Space |
| `src/tmux.mjs` | tmux 窗口/会话管理、安全文本发送、TUI 就绪/空闲/忙碌/信任提示检测 |
| `src/weixin.mjs` | 微信适配层：默认内置桥接，`weixin.bridgeSrc` 为可选外部覆盖；长轮询、收发文本/文件、输入态、按实例隔离的凭证目录与独占锁（`resolveWeixinStateDir`） |
| `plugins/` | 可插拔入站插件目录（内置 `echo-example.mjs` 示例，生产实例可通过 `plugins.dir` 挂载外部插件） |
| `state/` | 运行期持久化目录（`inbox.json`、`tasks.json`、`projects.json`、`service.lock`、`service.log`） |
| `src/decisions.mjs` | 「已拍板决定」存储（`state/decisions.json`）：只收用户明确拍板的决定+原话，每作用域上限 15 条、supersedes 顶替；`detectWorkerAsk` 识别 Worker 提问 |
| `src/schedules.mjs` | 定时任务（Cron / Schedules）持久化存储（`state/schedules.json`）、标准 5 位 cron 解析与时区计算、防重入调度及动作执行（`weixin_image`/`router`/`worker`） |
| `src/panel.mjs` | tmux TUI 面板（概览、笔记、定时任务等）；与 CLI/MCP 一样，通过 Unix Socket RPC 读取和管理定时任务 |
| `src/usage.mjs` | 读取 agy / Claude 状态栏脚本写出的 `usage-cache.json`，统一为 5h/7d 已用百分比，供面板「可用 CLI 与模型」区展示 |
| `src/client-updates.mjs` | CLI 客户端更新管理：Worker 启动遇到更新菜单时，按 `clientUpdates.<client>` 执行用户配置的更新命令（并发去重、超时、`fallback=skip/fail`），记录写入 `state/client-updates.json`；未配置则按 Escape 跳过 |
| `src/events.mjs` | 只追加事件流水（`state/events.jsonl`：task.created/finished/asked/corrected）与 `computeRoutePriors` 路由先验统计 |
| `tests/*.test.mjs` | 基于 `node:test` 的单元测试与端到端模拟测试（`setup.test.mjs` 向导/适配器，`weixin-builtin.test.mjs` 内置桥接/二维码/Claude Router Hook） |

## 3. 核心架构与数据流

- **入站链路**：微信消息 / Worker 回复 / `lightspace send` → 写入 `state/inbox.json` → `service.mjs` 检测 Router 空闲后通过 `tmux send-keys` 注入。
- **上下文压缩**：自动压缩达到阈值后触发；微信 `/compact`、`压缩` 精确匹配（去首尾空白）可手动触发，不受自动阈值或开关限制。两者共用投递门闩，只在空白且空闲的输入框提交原生 `/compact`。压缩期间消息继续入盘；超时不发送中断键，确认空闲后再放行。热重启认领同一 pane 时须保留待执行请求、压缩状态与冷却记录。
- **出站链路**：Router（`agy`）回合结束触发 `Stop` Hook → `router-hook.mjs` 从 `transcript_full.jsonl` 提取最后一条无 `tool_calls` 的 `PLANNER_RESPONSE` → RPC `router_turn_done` → 去重后发回微信并释放 `busy`。
- **Worker 回传链路**：
  - `agy` Worker：由 `router-hook.mjs` 的 `Stop` Hook 回调 `worker_turn_done`。
  - `pi` Worker：由 `pi-worker-ext.mjs` 的 `turn_end` 回调 `worker_turn_done`。
  - `claude` Worker：通过该窗口的 `--settings` 注册 `claude-worker-hook.mjs` 为 `Stop` Hook，不修改全局配置。
  - `claude` Router：窗口级 `--settings` 注册 `claude-router-hook.mjs`（SessionStart 注入 `buildRouterSessionContext()`、UserPromptSubmit 上报忙碌、Stop 读取 transcript 回传回复并带 session+行号去重、PostCompact），窗口级 `--mcp-config` 挂载 `mcp-server.mjs`（`LIGHTSPACE_ROLE=router`），均不写全局配置。Claude Stop Hook 读取 transcript 时带短暂重试（最终回复可能晚于 Stop 落盘）。
  - `codex` Router / Worker：幂等 upsert `src/codex-hook.mjs` 到 `~/.codex/hooks.json`（保留 `herdr` 等已有条目，非 Light Space 会话立即空退出），通过 `--enable hooks --dangerously-bypass-hook-trust --dangerously-bypass-approvals-and-sandbox` 以原生 tmux TUI 启动；长/多行投递使用 tmux bracketed paste（`set-buffer` + `paste-buffer -p -d`）避免触发 Codex 粘贴突发检测吞掉回车；Router 模式通过 `-c mcp_servers.lightspace=...` 窗口级挂载 MCP（不写全局 `config.toml`），`SessionStart` 注入 Router 上下文，`UserPromptSubmit` 上报忙碌，`Stop` 回传回复与 token 用量；Worker 模式仅 `Stop` 回调 `worker_turn_done`（`source=codex-hook`）。
  - agy / Pi / Claude / Codex 的原生回调可在任务结束后转发新回合，标记为 `[Worker:<项目> 后续 <任务ID>]`，不改动原任务；只接受当前 Worker 会话有身份、可去重的有效回复。
  - 其他客户端或 Hook 遗漏时：`worker-manager.mjs` 仅在任务运行时通过 tmux 屏幕状态轮询兜底，不通过空闲抓屏推送通知。
- **指令拦截**：微信 `/help` 由 `service.mjs` 直接回菜单。`/new`（含 `[微信消息] /new` 及附带后续提示词）与精确匹配的 `新对话` 均重启 Router 窗口，不将原文注入对话，同时清空队列中未提交的用户消息，保留 `worker`/`system` 通知；与仅压缩上下文的 `/compact`、`压缩` 不同。

## 4. 关键设计约束（修改代码时必须遵守）

1. **严格的 `LIGHTSPACE_ROLE` 隔离与零侵入**
   - `router`：MCP 仅暴露 7 个精简工具（`space_send`、`space_worker`、`space_status`、`weixin_send_file`、`space_note`、`space_decision`、`space_schedule`）；Hook 在 `SessionStart` 注入精简引导，`PreInvocation` 仅上报 `router_busy`（不注入 token），`Stop` 回传微信。
   - `worker`：MCP 必须暴露 `[]`（0 工具）；Hook 在 `SessionStart` 零提示词注入，仅 `Stop` 回传回复。
   - 普通 `agy` 会话（未设置 `LIGHTSPACE_ROLE`）：MCP 返回 `[]`，Hook 立即输出 `{}` 退出，禁止产生额外延迟或上下文污染。
   - 写入 `~/.gemini/config/mcp_config.json` 与 `~/.gemini/config/hooks.json` 时必须幂等 upsert，严禁覆盖 `pihub`、`herdr` 等已有配置。
   - 启动子进程必须使用 `cleanEnv()` 清理残留的 `LIGHTSPACE_*` 与 `PI_HUB_*` 环境变量。
2. **零“模型自监听”与零轮询**
   - 不要求 Router 或 Worker 自己运行监听脚本或轮询任务状态；消息投递与回复推送全部由 `service.mjs` 和 Hook/扩展完成。
3. **Worker 调度与客户端兼容**
   - 同项目任务串行执行，跨项目并行执行（上限由 `maxWorkers` 控制）；默认复用已有窗口 `w-<project>`，仅在 `newSession=true`、客户端/模型变更或 pane 退出时重建。
   - `pi` Worker 必须通过 `--no-extensions -e src/pi-worker-ext.mjs` 启动，避免加载全局 `pi-weixin-bridge` 抢占微信锁。
4. **tmux 操作安全**
   - 重建窗口时必须先 `new-window` 再销毁旧窗口，避免 tmux 会话因无窗口而意外关闭。
   - `sendText` 需保持分片 `-l` 发送与 `C-j` 换行，防止长文本截断或换行误触发提交。
5. **配置与运行期状态优先级**
   - `loadConfig()` 会优先用 `state/projects.json`（由运行期 `space_status` 注册项目生成）覆盖 `config/lightspace.json` 中的 `projects` 字段；修改项目配置后若未生效，需检查是否存在 `state/projects.json`。
   - 微信凭证与独占锁存放在实例的 `weixin.stateDir`（默认 `<实例>/state/weixin`）；仅当配置了外部 `bridgeSrc` 且未设 `stateDir` 时才使用该桥接的共享存储。不可绕过锁机制。

## 5. 开发与测试规范

- **校验命令**：
  ```bash
  npm run check && npm test
  ```
- **新增 CLI**：在 `src/clients.mjs` 增加适配器对象并在 `config/models.json` 加 pool/profile，详见 `docs/extending.md`。
- **测试隔离要求**：
  - 所有测试必须使用临时 `LIGHTSPACE_STATE`（如 `os.tmpdir()` 下的临时目录）、独立 `socketPath`、fake tmux 与 fake weixin modules，并传入 `configureAgy: false`。
  - 严禁在测试中触碰生产 `state/`、实例注册表（设置临时 `LIGHTSPACE_INSTANCES_FILE` / `LIGHTSPACE_USER_HOME`）、全局 `~/.gemini/config/`、真实 tmux 会话或真实微信连接。
- **测试覆盖**：修改屏幕识别规则（`tmux.mjs`）、MCP/Hook 角色隔离、微信命令拦截、可插拔入站插件（`src/plugins.mjs` / `plugins/*.mjs`）或 Worker 调度逻辑后，应在 `tests/lightspace.test.mjs` 中补充或更新对应断言。
- **插件约定**：可插拔入站插件放于 `plugins/<id>.mjs`（或配置 `plugins.dir`），默认导出 `{ id, name, description, usage?, priority?, match(ctx), handle(ctx) }` 或工厂函数 `(options, helpers) => plugin`；严禁把真实密钥写进仓库，敏感口令应通过 `envFile` 或环境变量读取。`helpers.dispatchWorker({ project, text, client?, model?, taskType?, complexity?, newSession? })` 是受控的 Worker 派发入口（白名单参数、复用 `worker_send`、不经过 Router 回合），派发结果的回推走 Worker 既有链路。

## 6. 注意力与沉淀（已拍板决定 / 习惯学习）

- **Router 回复照常每条发微信**；Worker 回复若在等决定（`detectWorkerAsk`）会以 `[Worker:xxx 提问]` 注入 Router，Router 先按「已拍板决定」自行判断并回 Worker，红线类（删数据/停服/花钱/对外发消息/密钥权限/产品方向）或无依据时才带选项转问用户。
- **已拍板决定**只记用户明确拍板的决定，Agent 推断不记；Router `SessionStart` 注入全部，Worker 按任务定向筛选本项目+全局的相关条目（限条数与字数），只读查询不附带，热窗口不重复注入同版本条目。英文 Worker（`workerLanguage`，默认 `claude: en`）使用 `summaryEn`，缺失则跳过并由整理报告提示补齐。每日整理：`lightspace schedules add-decisions-tidy`。CLI：`lightspace decisions`。
- **习惯学习**不进 prompt：`events.jsonl` 统计近 30 天自动选型任务的不良率（失败/取消/30 分钟内被显式换模型重派），以 `learned±N` 加减分喂给 `model-scheduler`；显式指定模型的任务不计样本。CLI：`lightspace why [任务ID]`。

