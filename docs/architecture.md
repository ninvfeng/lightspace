# 架构与设计理念

## 一句话

**一个简单入口，完成大部分工作。** 你只需要对一个主 Agent 说话——在微信 ClawBot 里，或在终端里——它替你判断：自己回答，还是把任务派给某个项目里的 Worker；Worker 做完，结果自动回到你说话的地方。

## 设计理念

### 1. 一个入口，而不是一堆窗口

多 Agent 工具常见的问题是：入口越来越多——这个项目开一个 Claude，那个项目开一个 Codex，手机上再装一个 App。Light Space 把入口收敛成一个：**主 Agent（Router）**。微信消息、终端 `lightspace send`、定时任务、Worker 的回报，全部进入同一个持久化队列，由同一个主 Agent 处理。你记住的只有一件事：有事就跟它说。

### 2. 复用订阅，而不是重新买 API

你已经为 Claude Code / Codex / Antigravity / CodeBuddy / Pi 付过费。Light Space 不调用任何模型 API，而是**直接驱动你本机已登录的 CLI**。没有中转服务器，没有额外账单，也不会被锁死在某一家厂商。

### 3. 原生 CLI，而不是重造 Agent

主 Agent 和 Worker 都是原汁原味的 CLI TUI，跑在 tmux 窗口里。Light Space 只做「调度和传话」：把消息注入输入框、通过各 CLI 原生的 Hook / 扩展拿回最终回复。所以：CLI 的新能力自动可用；任何时候 `lightspace attach` 进去，你看到的就是真实现场，可以直接接管。

### 4. 零侵入、零污染

- 零依赖、本地运行：纯 Node.js + tmux，没有数据库、没有 Docker、没有云端中转；微信桥接与二维码也是内置的。
- Light Space 只在**自己启动的窗口**里生效：MCP 工具与 Hook 严格按 `LIGHTSPACE_ROLE` 门控，你平时单独打开的 `claude` / `codex` / `agy` 完全不受影响。
- Claude Code 的 Hook 与 MCP 通过启动参数（`--settings` / `--mcp-config`）注入到单个窗口，不写全局配置。
- Codex 的 MCP 同样按窗口挂载；Hook 幂等写入 `~/.codex/hooks.json` 并保留已有条目，非 Light Space 会话立即退出。
- Worker **零 MCP 工具、启动时零提示词注入**；只有任务命中「已拍板决定」时，才随任务附上几条相关约定。

### 5. 稳定常驻，而不是跑个 Demo

为「每天开着」设计：单实例锁、看护进程崩溃自恢复、热重启不丢 tmux 会话与上下文、消息队列落盘、微信会话独占锁、上下文自动压缩。

### 6. 渐进与可扩展

先用一个主 Agent 跑起来；需要时再绑微信、注册项目、加 Worker、写插件、调模型策略。每一层都是可选的，每一层都有清晰的扩展点。

## 整体结构

```text
        你：微信 ClawBot ／ 终端 lightspace send ／ 定时任务
                              │
                              ▼
┌──────────────────────────────────────────────────────────────┐
│  Light Space Service（本地常驻，Unix Socket JSON-RPC）        │
│                                                              │
│  入站插件链 ─► 持久化队列 ─► 主 Agent 投递（空闲时注入）       │
│  Worker 调度（同项目串行 / 跨项目并行 / 额度感知选型）          │
│  笔记 · 已拍板决定 · 定时任务 · 事件流水 · 热重载               │
└───────────┬───────────────────────────────▲──────────────────┘
            │ tmux 注入                      │ Hook / 扩展回传
            ▼                               │
┌──────────────────────────────────────────────────────────────┐
│  tmux 会话 lightspace-<实例>                                  │
│   ├─ panel      实时面板（状态 / 任务 / 笔记 / 定时任务）       │
│   ├─ router     主 Agent：claude / codex / agy（MCP + Hook）    │
│   └─ w-<项目>   Worker：各 AI CLI，零 MCP，空闲自动回收         │
└──────────────────────────────────────────────────────────────┘
```

## 一条消息的旅程

1. **入站**：你在微信给 ClawBot 发「帮我修一下 app 的登录 bug」。内置 iLink 桥接长轮询收到消息。
2. **拦截**：先过内建指令（`/help`、`/new`、`/compact`、`/note`），再过**入站插件链**——插件可以直接处理并回复，完全不进主 Agent。
3. **排队**：写入 `state/inbox.json`（落盘，重启不丢）。服务确认主 Agent 输入框空闲后，通过 `tmux send-keys` 注入。
4. **决策**：主 Agent 判断这是 app 项目的研发任务，调用 MCP 工具 `space_send`。
5. **调度**：服务按 `models.json` 的能力评分 + 各订阅的额度节奏，选出最合适的 CLI/模型，复用或拉起 `w-app` 窗口，把任务（附上相关「已拍板决定」）注入。
6. **回传**：Worker 回合结束时，CLI 原生回调（Claude / Codex / agy Stop Hook、Pi `turn_end` 扩展）把最终回复推回服务；没有原生回调的客户端由屏幕状态轮询兜底。
7. **汇报**：Worker 回复以 `[Worker:app]` 注入主 Agent，主 Agent 整理后回复；它的 Stop Hook 把回复清理成纯文本后推送到微信，并附上本次派发使用的模型。

Worker 的提问（`[Worker:app 提问]`）会先交给主 Agent：能按「已拍板决定」或一贯做法自己定的就直接回 Worker 继续干；涉及删数据、花钱、对外发消息等红线才转问你。

## 角色与隔离

| 角色 | MCP 工具 | Hook | 说明 |
| --- | --- | --- | --- |
| `router` | 7 个：`space_send` `space_worker` `space_status` `space_note` `space_decision` `space_schedule` `weixin_send_file` | SessionStart 注入指引；busy 上报；Stop 回传回复 | 统一任务入口 |
| `worker` | 0 个 | 仅 Stop 回传最终回复 | 专注干活，零上下文开销 |
| 未设置 | 0 个 | 立即返回 `{}` | 你平时单独使用的 CLI 完全不受影响 |

主 Agent 支持级别：

| CLI | 主 Agent | Worker | 回传机制 |
| --- | --- | --- | --- |
| `claude` | 完整（窗口级 `--mcp-config` + Hook） | ✓ | Stop Hook 读 transcript |
| `codex` | 完整（窗口级 MCP + Hook） | ✓ | Stop Hook |
| `agy` | 完整（MCP + Hook） | ✓ | Stop Hook 读 transcript |
| `pi` | 基础（终端对话） | ✓ | `turn_end` 扩展 |
| `codebuddy` | — | ✓ | 屏幕状态轮询 |

## 可靠性设计

- **稳态内核**：`flock` 单实例锁 → `supervisor.mjs` 看护 `service.mjs`。热重启（退出码 75）零退避拉起；异常崩溃指数退避自恢复并带熔断。
- **安全热重启**：`lightspace reload` 先做全量语法预检 + 沙盒启动自检，失败直接拦截、不影响旧服务；通过后只替换控制面，tmux 会话、主 Agent 上下文与运行中的 Worker 全部保留，重启后重新认领。
- **落盘队列**：入站消息、任务、笔记、定时任务全部原子写入 `state/`。
- **微信独占锁**：同一账号同一时刻只有一个连接，带心跳与过期接管；多实例各自独立凭证目录。
- **上下文管理**：主 Agent 达到阈值自动触发原生 `/compact`，只在输入框空白且空闲时提交；压缩期间消息继续入队。
- **空闲回收**：Worker 空闲超过 `workerIdleTimeoutMs`（默认 1 小时，`0` 关闭）自动关窗；忙碌、排队、启动或更新中的 Worker 以及主 Agent、面板窗口不会被关，下次派活重新拉起。
- **CLI 更新不卡住任务**：Worker 启动时若停在更新菜单（目前识别 Codex），默认跳过；配置了 `clientUpdates` 则先执行你的更新命令，再重新拉起并继续原任务。
- **投递与屏幕识别**：Codex / agy 使用 bracketed paste 分块投递长文本；自动处理信任提示、反馈弹窗和 agy 的 Agent View 分栏，避免误判就绪。
- **投递去重**：每条回复按会话 + 步骤去重，网络重试不会重复推送。

## 已拍板决定

只记录你明确拍板的规则，不记 Agent 的推断。

- **定向附带**：按项目、任务内容、任务类型和客户端筛选，限制条数与字数；只读查询不附带，同一热窗口不重复附带同一版本。
- **中英文案**：每条可带英文摘要 `summaryEn`。Claude Worker 默认收英文，其他默认收中文，可用 `workerLanguage` 调整；缺英文摘要的条目会跳过，并在整理报告里提示补齐。
- **每日整理**：`lightspace schedules add-decisions-tidy` 开启（默认每天 03:30），检查重复、冲突、过期和旧称残留；`lightspace decisions tidy --dry-run` 可先预览。需要取舍的问题交给主 Agent 处理或向你确认。
- **预演**：`lightspace decisions preview` 查看某个任务会附带哪些条目。

## 状态与配置

```text
~/.lightspace/
├─ instances.json                 实例注册表（default + 名称 → 目录）
├─ models.json                    机器级共享模型调度策略（额度池、能力评分，多实例共用）
└─ instances/<名>/
   ├─ lightspace.json             实例配置（主 Agent、Worker 默认、微信、项目、插件）
   └─ state/                      运行期状态（0700）
      ├─ inbox.json tasks.json projects.json notes.json decisions.json schedules.json client-updates.json
      ├─ events.jsonl             事件流水（路由先验学习的数据来源）
      ├─ service.log
      └─ weixin/                  微信凭证与会话锁（0600）
         └─ inbound/              微信收到的附件（按实例隔离，文件名净化 + 时间戳随机前缀）
```

一台机器可以注册多个实例（如「工作」「个人」），各自独立的配置、微信账号、tmux 会话与状态目录。

## 源码导览

| 模块 | 职责 |
| --- | --- |
| `src/cli.mjs` | 命令行入口：setup / doctor / up / attach / send / weixin … |
| `src/setup.mjs` | 初始化向导与环境体检 |
| `src/clients.mjs` | **客户端适配器注册表**：每个 CLI 的元数据、安装/登录引导、登录检测、Router/Worker 启动命令 |
| `src/supervisor.mjs` · `src/service.mjs` | 稳态内核与常驻控制面 |
| `src/worker-manager.mjs` · `src/model-scheduler.mjs` | Worker 调度与额度感知选型 |
| `src/client-updates.mjs` | CLI 客户端更新：执行、去重、超时与状态记录 |
| `src/mcp-server.mjs` | 主 Agent 的 MCP 工具（按角色门控） |
| `src/router-hook.mjs` · `src/claude-router-hook.mjs` · `src/claude-worker-hook.mjs` · `src/codex-hook.mjs` · `src/pi-worker-ext.mjs` | 各 CLI 的原生回调 |
| `src/weixin.mjs` · `src/weixin-ilink.mjs` · `src/qrcode.mjs` | 微信适配层、内置 iLink 桥接、零依赖二维码 |
| `src/plugins.mjs` · `plugins/` | 入站插件机制与示例 |
| `src/tmux.mjs` · `src/panel.mjs` | tmux 操作与 TUI 面板 |
| `src/notes.mjs` · `src/decisions.mjs` · `src/schedules.mjs` · `src/events.mjs` | 笔记、已拍板决定、定时任务、事件流水 |

扩展方式见 [extending.md](./extending.md)。
