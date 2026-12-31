# Light Space（轻空间）

**一个简单入口，完成大部分工作。**

对一个主 Agent 说话——在微信 ClawBot 里，或在终端里。它替你判断是自己回答，还是把任务派给某个项目里的 Worker；Worker 做完，结果自动回到你身边。主 Agent 和 Worker 都是你本机已登录的 AI CLI（Claude Code、Codex、Antigravity、CodeBuddy、Pi），**复用已有订阅，不需要额外 API Key**。

官网：<https://space.lighttools.net> · 文档：[快速上手](docs/getting-started.md) · [架构与设计理念](docs/architecture.md) · [扩展开发](docs/extending.md)

```text
 微信 ClawBot ─┐                                   ┌─ w-app      Claude Code  修 bug、写测试
               ├─► 主 Agent（Router）── 派活 ──────┼─ w-site     CodeBuddy    改文案、小样式
 终端 / 定时 ──┘   统一入口 · 自动选模型            └─ w-api      Antigravity  后端重构
                         ▲                                 │
                         └──────── 结果自动回传 ◄──────────┘
```

## 三步上手

```bash
# 1. 安装（检查 Node ≥ 24 与 tmux，链接到 ~/.local/bin，无需 sudo）
curl -fsSL https://raw.githubusercontent.com/ninvfeng/lightspace/main/install.sh | bash

# 2. 初始化：检查本机 CLI → 选主 Agent → 扫码绑定微信 → 启动（安装脚本会自动进入）
lightspace setup

# 3. 开始用：在微信 ClawBot 里发一句话，或者
lightspace send "把 ~/code/my-app 注册为项目 app，然后帮我看看测试为什么挂了"
```

还没装 AI CLI？`lightspace doctor` 会列出每个 CLI 的安装命令和登录方式；至少装好一个就能开始。

## 为什么用它

- **一个入口**：微信、终端、定时任务、Worker 回报，全部进入同一个持久化队列，由同一个主 Agent 处理。你只需要记住：有事就跟它说。
- **随手派活**：手机微信扫码绑定 ClawBot，出门在外也能让家里 / 公司的电脑干活，做完把结果和使用的模型推给你；回复是适合手机看的纯文本，不夹 Markdown 符号。
- **多项目多 CLI 协作**：每个项目一个独立 Worker 窗口，同项目串行、跨项目并行；按任务类型和各订阅的额度节奏自动选模型；Worker 空闲 1 小时自动关窗（可调），下次派活再拉起。
- **越用越懂你**：你明确拍板过的规则会被记住，只在相关任务里附给 Worker；可开启每日自动整理。
- **原生、透明、可接管**：所有 Agent 都是原生 CLI 跑在 tmux 里，`lightspace attach` 进去就是真实现场，随时接手。
- **零侵入**：MCP 与 Hook 只在 Light Space 启动的窗口里生效，你平时单独用的 CLI 不受任何影响。
- **零依赖、本地运行**：纯 Node.js + tmux，没有数据库、没有 Docker、没有云端中转；微信桥接与二维码也是内置的。

## 支持的 CLI

| CLI | 主 Agent | Worker | 说明 |
| --- | :---: | :---: | --- |
| [Claude Code](https://docs.claude.com/en/docs/claude-code/setup) `claude` | ✓ | ✓ | 原生 Hook + MCP，复杂研发首选 |
| [OpenAI Codex CLI](https://developers.openai.com/codex/cli) `codex` | ✓ | ✓ | 原生 Hook + MCP，复杂实现、重构与深度排查 |
| Antigravity CLI `agy` | ✓ | ✓ | 原生 Hook + MCP |
| CodeBuddy Code `codebuddy` | | ✓ | 高性价比，常规改动与小任务 |
| Pi Coding Agent `pi` | 基础 | ✓ | 聚合第三方 / 自建模型订阅 |

想接入别的 CLI？一个适配器对象即可，见 [扩展开发](docs/extending.md#5-接入新的-ai-cli客户端适配器)。

## 常用命令

```bash
lightspace                # 启动并进入工作台（首次运行自动进入 setup）
lightspace doctor         # 环境体检：依赖、CLI 安装与登录状态、微信，给出修复命令
lightspace send "<消息>"   # 从终端给主 Agent 发消息
lightspace attach         # 进入 tmux：panel 面板 / router 主 Agent / w-<项目> Worker
lightspace status         # 服务、主 Agent、微信、项目与任务状态
lightspace weixin bind    # 扫码绑定（或重新绑定）微信 ClawBot
lightspace clients        # 各 CLI 的更新配置与最近一次更新结果
lightspace reload         # 安全热重启（保留会话、上下文与运行中的 Worker）
lightspace down           # 停止服务
lightspace --help         # 全部命令（笔记、已拍板决定、定时任务、额度、多实例…）
```

微信里：直接说话即可；`/help` 菜单 · `/note <内容>` 只记笔记 · `/compact`（或「压缩」）压缩上下文 · `/new`（或「新对话」）重开会话。

## 扩展

| 想做什么 | 怎么做 |
| --- | --- |
| 调整哪个模型干哪类活 | 编辑 `~/.lightspace/models.json`（同机多实例共用，可按实例覆盖） |
| 微信快捷指令（零 Token，不进主 Agent） | 写一个 `plugins/<id>.mjs` 入站插件 |
| 让主 Agent 能用更多工具 | 用 CLI 原生方式给它加 MCP / Skill |
| 接入新的 AI CLI | 在 `src/clients.mjs` 加一个客户端适配器 |

详见 [docs/extending.md](docs/extending.md)。

## 开发

```bash
npm run check   # 语法检查
npm test        # 单元 + 端到端模拟测试（fake tmux / fake 微信，不触网）
```

## 致谢与许可

微信桥接移植自 [pi-weixin-bridge](https://github.com/fyc09/pi-weixin-bridge)（MIT），基于腾讯官方 ClawBot / iLink 接口，详见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

[MIT](./LICENSE)
