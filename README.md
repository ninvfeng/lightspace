# Light Space（轻空间）

**渐进式的轻量 AI 工作台。**  
官网：<https://space.lighttools.net> · GitHub：<https://github.com/ninvfeng/lightspace>

把你已经订阅好的 AI Coding CLI（Antigravity `agy` / Claude Code / CodeBuddy / Pi 等）装进一个常驻 `tmux` 空间：先启动、选定一个 Router，再按需接入微信、按需挂载多项目 Worker。零云端中转、零额外 API 费、随时回到终端原生接管。

---

## 为什么是「渐进式」？

大多数多 Agent 框架一开始就要你配一堆 API Key、重写 Prompt、维护复杂编排图。  
**Light Space 反过来做——从最小可用开始，按需叠加能力：**

1. **Step 1 · 启动工作台**：只需 Node.js ≥ 24 和 `tmux`，一行 `lightspace setup` 自动扫描本机已安装的 AI CLI。
2. **Step 2 · 指定一个 Router**：挑一个你最顺手的 CLI 订阅作为总控（Router），直接开始对话和干活。
3. **Step 3 · 按需接入微信**：出门想用手机遥控？扫码登录微信即可把对话无缝延伸到手机端；不需要就纯终端使用。
4. **Step 4 · 按需挂载多项目 Worker**：项目多了、任务重了，再把各项目目录挂进来。Router 会自动把复杂/跨项目任务派给独立 tmux Worker 窗口（同项目串行排队、跨项目并行），并按你手头多个订阅的额度节奏动态调度。

---

## 核心架构

```text
  终端 TUI / 微信（可选）
           │
           ▼
   ┌─────────────────────────────────────────────┐
   │   Light Space Service (本地常驻守护进程)      │
   │   • 持久化队列 · 多项目调度 · 笔记 · 定时任务  │
   │   • 零依赖 TUI 监控面板 · 插件拦截管线         │
   └──────────┬────────────────────────┬─────────┘
              │ tmux 原生注入           │ Hook / 扩展回传
              ▼                        │
   ┌───────────────────────────────────┴─────────┐
   │  tmux 会话: lightspace                      │
   │   ├── panel   (实时状态 / 任务 / 定时任务面板) │
   │   ├── router  (你选定的主控 CLI，随时接管)     │
   │   └── w-xxx   (按需拉起的多项目 Worker 窗口)   │
   └─────────────────────────────────────────────┘
```

- **复用现有订阅**：直接驱动本机已登录的 `agy` / `claude` / `codebuddy` / `pi` 等原生 CLI，不需要重新采购 API Key，也不锁死单一模型厂商。
- **随时原生接管**：出门微信遥控，回到电脑前执行 `lightspace attach` 直接进入同一个 `tmux` 会话，随时切窗口（`Ctrl-b w`）看实时输出或亲自接管。
- **严格零污染隔离**：MCP 与 Hook 仅在 `LIGHTSPACE_ROLE` 激活时生效，完全不影响你日常单独运行的 CLI 会话。
- **零外部依赖**：纯 Node.js（ESM，≥ 24）+ `tmux`，无需数据库、无需 Docker、无需前端构建即可运行。

---

## 快速开始（3 分钟上手）

### 1. 环境要求
- **Node.js** `>= 24.0.0`
- **tmux**（Linux / macOS / WSL）
- 至少安装并登录了一个 AI CLI（如 `agy`、`claude`、`codebuddy`、`pi`）

### 2. 安装
```bash
git clone https://github.com/ninvfeng/lightspace.git
cd lightspace
sudo ln -sf "$(pwd)/bin/lightspace" /usr/local/bin/lightspace
```

### 3. 交互式引导配置（推荐）
```bash
# 自动探测本机已装 CLI 订阅 → 选定 Router → 选择是否接入微信 → 添加首个项目
lightspace setup

# 启动工作台并进入 tmux（包含实时监控面板 + Router 窗口）
lightspace
```

### 4. 环境体检
```bash
lightspace doctor
```

---

## 常用命令

```bash
lightspace setup                 # 交互式上手向导（选 Router / 接微信 / 添项目）
lightspace doctor                # 检查 Node、tmux、已装 CLI 订阅、MCP/Hook 与服务状态
lightspace                       # 自动启动服务并进入 tmux 工作台
lightspace up                    # 仅后台启动常驻服务
lightspace attach                # 随时进入 tmux 查看 Panel / 接管 Router 与 Worker
lightspace status                # 查看当前服务、Router、微信、项目与额度状态
lightspace send "帮我看下状态"     # 从命令行直接给 Router 发消息
lightspace reload                # 安全热重载控制面（保留运行中的 tmux 与会话）
lightspace down                  # 优雅停止服务
lightspace logs                  # 查看服务日志
```

### 多实例管理
一套 Light Space 代码可同时运行多个完全隔离的实例（独立配置、独立微信账号、独立 tmux 会话与状态目录）：

```bash
lightspace instances                                 # 查看全部已注册实例
lightspace init work --workspace ~/work --default    # 初始化并注册新实例
lightspace -i work up                                # 启动指定实例
lightspace -i work attach                            # 进入指定实例的 tmux
```

### 笔记、已拍板决定与定时任务
```bash
lightspace notes                 # 查看轻量笔记（也支持在微信发 /note 或 /笔记）
lightspace decisions             # 查看「已拍板决定」（同类问题自动照办不反复询问）
lightspace schedules             # 查看周期 / 单次持久化定时任务
```

---

## 接入微信（可选）

Light Space 通过微信 iLink 协议（兼容 `pi-weixin-bridge`）实现双向消息与图片/文件收发：

1. 在 `lightspace.json` 中启用 `weixin.enabled = true` 并配置 `weixin.bridgeSrc`（或设置环境变量 `LIGHTSPACE_WEIXIN_BRIDGE`）。
2. 执行 `lightspace login` 扫描终端二维码绑定账号。
3. 微信端支持内置快捷指令：

| 微信指令 | 说明 |
| :--- | :--- |
| `/help` | 查看指令菜单（服务直接回复，不消耗 Router 上下文） |
| `/status` | 查看 Router、Worker、项目与队列状态 |
| `/note <内容>` / `/笔记 <内容>` | 仅整理记入轻量笔记，不派发任务 |
| `/compact` / `/压缩` | 触发 Router 原生上下文压缩 |
| `/new` | 开启全新 Router 会话 |
| `/cancel` | 清空待投递队列并中断当前任务 |

---

## 配置文件说明

默认配置文件位于实例目录下的 `lightspace.json`（示例见 `config/lightspace.json`），模型调度策略位于同目录 `models.json`（示例见 `config/models.json`）：

- `workspace`：默认工作目录
- `tmuxSession`：tmux 会话名（如 `lightspace`）
- `router`：主控 CLI 配置（`client` / `model` / `autoCompactEnabled`）
- `workerDefaults`：Worker 默认选型（`client: "auto"` 按 `models.json` 能力匹配 + 额度窗口节奏自动选型）
- `weixin`：是否启用微信、bridge 路径与独立凭据目录
- `projects`：项目列表（含 `id`、`cwd`、`description`、`aliases`；也可在对话中让 Router 动态注册）
- `plugins`：可插拔入站消息拦截插件（参考 `plugins/echo-example.mjs`）

---

## 编写入站插件

把自定义 `.mjs` 放入 `plugins/` 或通过 `plugins.dir` 指定外部目录，即可在消息进入 Router 前直接拦截处理（零 Token 消耗）：

```js
export default {
  id: 'my-plugin',
  name: 'My Plugin',
  description: '自定义快捷指令',
  match(msg) {
    return msg.text.trim().startsWith('ping');
  },
  async handle(msg) {
    return { handled: true, reply: `pong: ${msg.text}` };
  },
};
```

---

## 开发与测试

```bash
npm run check   # 全量源码与测试语法校验
npm test        # 运行全量单元测试（无外部网络依赖）
```

## License

[MIT](./LICENSE)
