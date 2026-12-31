# 快速上手

目标：**几分钟内**完成「装好 → 检 CLI → 绑微信 → 开用」，之后所有事情都从一个入口发起——在微信 ClawBot 里或终端里，对主 Agent 说一句话。

## 0. 你需要准备

| 依赖 | 说明 |
| --- | --- |
| Node.js ≥ 24 | Light Space 是零依赖的纯 ESM，无需 `npm install` |
| flock | 防止重复启动；Linux 一般自带，macOS 用 `brew install flock` 安装 |
| tmux | 所有 Agent 都运行在一个常驻 tmux 会话里，随时可以接管 |
| 至少一个 AI Agent CLI | `claude`（Claude Code）、`codex`（OpenAI Codex CLI）、`agy`（Antigravity CLI）、`codebuddy`、`pi` 任选；**复用你已有的订阅，不需要额外 API Key** |

### 支持的 AI CLI

| CLI | 主 Agent | Worker | 说明 |
| --- | :---: | :---: | --- |
| [Claude Code](https://docs.claude.com/en/docs/claude-code/setup) `claude` | ✓ | ✓ | 原生 Hook + MCP，复杂研发首选 |
| [OpenAI Codex CLI](https://developers.openai.com/codex/cli) `codex` | ✓ | ✓ | 原生 Hook + MCP，复杂实现、重构与深度排查 |
| Antigravity CLI `agy` | ✓ | ✓ | 原生 Hook + MCP |
| CodeBuddy Code `codebuddy` | | ✓ | 高性价比，常规改动与小任务 |
| Pi Coding Agent `pi` | 基础 | ✓ | 聚合第三方 / 自建模型订阅 |

还没装？`lightspace doctor` 会列出每个 CLI 的安装命令和登录方式。想接入别的 CLI，见[扩展开发](extending.md#5-接入新的-ai-cli客户端适配器)。

> 微信是可选的。不绑微信也能在终端里完整使用。

## 1. 安装

```bash
curl -fsSL https://raw.githubusercontent.com/ninvfeng/lightspace/main/install.sh | bash
```

安装脚本只做三件事：检查 Node/tmux → 把代码放到 `~/.lightspace/app` → 把 `lightspace` 链接到 `~/.local/bin`（无需 sudo）。结束后会自动进入初始化向导。

也可以手动安装：

```bash
git clone https://github.com/ninvfeng/lightspace.git
cd lightspace && ./install.sh
```

## 2. 初始化：`lightspace setup`

向导共 4 步，每一步都有默认值，一路回车即可：

1. **检查环境**：探测 Node、tmux 以及本机已安装的 AI CLI 和登录状态。
   - 一个 CLI 都没有？向导会列出每个 CLI 的安装命令和登录方式，装好后按回车重新检测，无需重跑。
2. **选主 Agent 与 Worker**：主 Agent（Router）是你的统一任务入口，推荐 `claude`、`codex` 或 `agy`；Worker 默认启用所有可用 CLI，任务会按能力与额度自动分配。若当前目录是一个项目（有 `.git` / `package.json` 等），会询问是否注册为第一个项目。
3. **绑定微信 ClawBot**：终端直接显示二维码，手机微信扫一扫并确认即可。
4. **启动**：后台启动常驻服务并进入 tmux 工作台。

非交互环境（脚本 / CI）：

```bash
lightspace setup --yes --router claude --workspace ~/code --no-start
```

常用参数：`--router <cli>`、`--workers claude,codebuddy`、`--workspace <目录>`、`--name <实例名>`、`--weixin / --no-weixin`、`--start / --no-start`、`--force`（覆盖已有配置）。

## 3. 开始使用

**微信**：打开与「ClawBot」的对话，直接说：

```
你好，介绍一下你能帮我做什么
把 ~/code/my-app 注册为项目 app，然后帮我看看测试为什么挂了
```

主 Agent 会自己判断：简单问题直接回答；需要动代码的任务派给对应项目的 Worker（独立 tmux 窗口），完成后结果自动推回微信。

**终端**：

```bash
lightspace send "帮我看看 app 项目最近一次提交改了什么"
lightspace attach        # 进入 tmux：panel 面板 / router 主 Agent / w-<项目> Worker
```

微信里的快捷指令（由服务直接处理，不消耗主 Agent 上下文）：

| 指令 | 作用 |
| --- | --- |
| `/help` | 指令菜单（含已启用插件的指令） |
| `/note <内容>`（或 `/笔记`、`#笔记`） | 只记笔记、不派活；不带内容则查看笔记 |
| `/compact`、`压缩` | 压缩主 Agent 上下文，不重开会话 |
| `/new [消息]`、`新对话` | 重开主 Agent 会话；`/new` 可附带新会话的第一条消息 |

主 Agent 按纯文本风格回复；万一带了 Markdown，发送前也会清理掉加粗、标题、代码围栏等标记，链接和路径保留。

想知道运行状态，直接问主 Agent「现在什么状态」即可（它会调用 `space_status`）。

### 常用命令

```bash
lightspace                # 启动并进入工作台（首次运行自动进入 setup）
lightspace doctor         # 环境体检：依赖、CLI 安装与登录状态、微信，给出修复命令
lightspace send "<消息>"   # 从终端给主 Agent 发消息
lightspace attach         # 进入 tmux：panel 面板 / router 主 Agent / w-<项目> Worker
lightspace status         # 服务、主 Agent、微信、项目与任务状态
lightspace weixin bind    # 扫码绑定（或重新绑定）微信 ClawBot
lightspace quota          # 各订阅的额度节奏
lightspace clients        # 各 CLI 的更新配置与最近一次更新结果
lightspace reload         # 安全热重启（保留会话、上下文与运行中的 Worker）
lightspace down           # 停止服务
lightspace --help         # 全部命令（笔记、已拍板决定、定时任务、额度、多实例…）
```

## 4. 检查与排错：`lightspace doctor`

```text
AI Agent CLI（复用你已有的订阅，至少需要一个）：
  ✓ agy        已登录  [Router/Worker]
  ! claude     未登录  [Router/Worker]
  · codebuddy  未安装  高性价比 Worker，适合常规改动与小任务
建议：
  Claude Code 已安装但未登录：
    - 运行 `claude`，按提示用 Claude 账号登录（会话内也可输入 /login）
```

`doctor` 只读取凭证文件**是否存在**，从不读取 token 内容；macOS 上 Claude Code 的凭证在钥匙串里，会显示「登录状态未知」，不影响使用。存在阻断问题（Node 过低 / 无 tmux / 无任何 CLI）时退出码为 1，便于脚本判断。

| 现象 | 处理 |
| --- | --- |
| 微信发消息没反应 | `lightspace status` 看「微信」行；未连接就 `lightspace weixin bind` 重新扫码 |
| 微信提示 Session 过期 | 重新 `lightspace weixin bind` |
| 主 Agent 一直「启动中」 | `lightspace attach` 切到 router 窗口，看 CLI 是否在等你登录 / 信任目录 |
| Worker 窗口自己关了 | 空闲超过 `workerIdleTimeoutMs`（默认 1 小时）会自动回收，下次派活重新拉起；设为 `0` 可关闭 |
| 想看服务日志 | `lightspace logs` |
| 想换主 Agent | `lightspace setup --force` 重新生成配置，或改 `lightspace.json` 的 `router.client` 后 `lightspace restart --cold` |

## 5. 文件都在哪

| 路径 | 内容 |
| --- | --- |
| `~/.lightspace/instances.json` | 实例注册表（一台机器可以跑多个完全隔离的实例） |
| `~/.lightspace/models.json` | 机器级共享模型调度策略（同机多实例共用，支持单实例显式覆盖） |
| `~/.lightspace/instances/<名>/lightspace.json` | 实例配置 |
| `~/.lightspace/instances/<名>/state/` | 运行期状态：队列、任务、笔记、定时任务、日志、微信凭证（权限 0700） |

## 6. 开机自启（可选）

`bin/lightspace-boot` 会依次启动所有已注册实例，参考 `config/lightspace.service.example` 配置 systemd 即可。

## 下一步

- [架构与设计理念](./architecture.md)：为什么是「一个入口」、组件如何协作
- [扩展开发](./extending.md)：自定义插件、接入新的 CLI、调整模型调度策略
