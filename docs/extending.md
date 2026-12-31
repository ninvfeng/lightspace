# 扩展开发

Light Space 的每一层都有明确的扩展点。按「改动成本」从低到高：

| 想做什么 | 扩展点 | 需要改代码吗 |
| --- | --- | --- |
| 调整哪个模型干哪类活、额度怎么分配 | `models.json` 模型调度策略 | 否，改 JSON |
| 微信里加一个快捷指令（查天气、记日报、触发部署…） | 入站插件 `plugins/*.mjs` | 一个 `.mjs` 文件 |
| 让主 Agent 能用更多工具 | 给主 Agent CLI 配置你自己的 MCP / Skill | 否，用 CLI 原生配置 |
| 接入一个新的 AI CLI | 客户端适配器 `src/clients.mjs` | 一个适配器对象 |

---

## 1. 实例配置 `lightspace.json`

由 `lightspace setup` 生成，修改后服务会自动热加载（也可 `lightspace reload-config`）。

```jsonc
{
  "instanceName": "main",
  "workspace": "/home/me/code",          // 主 Agent 的启动目录
  "tmuxSession": "lightspace-main",
  "maxWorkers": 3,                        // 跨项目并行上限（同项目始终串行）
  "workerIdleTimeoutMs": 3600000,         // 空闲 Worker 自动关窗时长（ms，默认 1 小时；设 0 或 false 禁用）
  "proxy": "",                            // 可选：给所有 CLI 注入 HTTP(S)_PROXY
  "noProxy": "localhost,127.0.0.1,::1",
  "router": {
    "client": "claude",                   // 主 Agent：claude / agy / codex（完整）、pi（基础）
    "model": null,                        // null = CLI 默认模型
    "extraArgs": [],                      // 追加给主 Agent CLI 的启动参数
    "autoCompactEnabled": true,
    "autoCompactTokens": 120000           // 达到阈值自动压缩上下文
  },
  "workerDefaults": { "client": "auto", "model": null },   // auto = 按 models.json 动态选型
  "workerLanguage": { "claude": "en" },    // 附给 Worker 的约定用哪种语言（未列出的客户端为中文）
  "clientUpdates": {                      // 可选：Worker 启动遇到更新菜单时执行的命令；不配置则跳过更新
    "codex": { "command": "npm install -g @openai/codex", "timeoutMs": 300000, "fallback": "skip" }
  },
  "weixin": {
    "enabled": true,
    "stateDir": "/home/me/.lightspace/instances/main/state/weixin",
    "bridgeSrc": ""                       // 留空 = 内置桥接；也可指向外部 pi-weixin-bridge/src
  },
  "plugins": { "enabled": ["echo-example"], "dir": [], "config": {} },
  "projects": [
    { "id": "app", "cwd": "/home/me/code/app", "description": "主站前后端", "aliases": ["主站"] }
  ]
}
```

> 项目也可以直接让主 Agent 注册：「把 ~/code/app 注册为项目 app」。运行期注册的项目保存在 `state/projects.json`，优先级高于配置文件中的 `projects`。

`clientUpdates.<client>` 字段：`command` 由你指定（也可直接写成字符串）；`enabled: false` 只关闭自动触发，仍可手动运行 `lightspace clients update <client>`；`fallback` 为 `skip`（更新失败则跳过更新继续任务，默认）或 `fail`（任务失败）。更新菜单目前只识别 Codex，其他 CLI 可手动更新。`lightspace clients` 查看状态。

环境变量覆盖：`LIGHTSPACE_CLAUDE_BIN` / `LIGHTSPACE_AGY_BIN` / `LIGHTSPACE_CODEX_BIN` / `LIGHTSPACE_CODEBUDDY_BIN` / `LIGHTSPACE_PI_BIN`（CLI 可执行文件路径）、`LIGHTSPACE_INSTANCES_FILE`（注册表路径）、`LIGHTSPACE_USER_HOME`（默认 `~/.lightspace`）、`LIGHTSPACE_WEIXIN_BRIDGE`（外部微信桥接目录）。

---

## 2. 模型调度策略 `models.json`

默认存放在机器级共享路径 `~/.lightspace/models.json`（同机多实例共用同一份，改一次所有实例热加载生效）。如需单实例覆盖，可设置环境变量 `LIGHTSPACE_MODEL_POLICY`、把 `modelPolicyFile` 设为绝对路径或非默认相对路径（如 `./models.json` / `models.local.json`），或在 `lightspace.json` 中写内联 `modelPolicy`。

Worker 选型 = **能力匹配** + **额度节奏** + **热窗口复用** + **历史学习**。

```jsonc
{
  "disabledClients": ["pi"],               // 完全不用的 CLI
  "pools": {                               // 额度池：一个订阅一个池
    "claude": {
      "label": "Claude Code",
      "share": 35,                         // 期望占总工作量的比例
      "windows": {                         // 与订阅的重置窗口一致
        "5h": { "durationHours": 5, "budget": 20, "mode": "rolling" },
        "7d": { "durationDays": 7, "budget": 120, "mode": "rolling" }
      }
    }
  },
  "profiles": [                            // 可选的「CLI + 模型」组合
    {
      "id": "claude/opus",
      "client": "claude",
      "model": "claude-opus-5-5",
      "pool": "claude",
      "enabled": true,
      "fit": { "important": 96, "backend": 95, "frontend": 92, "light": 70, "general": 92 },
      "avoid": ["chore"]                   // 这类任务强烈不选它
    }
  ],
  "complexityCost": { "low": 1, "medium": 2, "high": 4 }
}
```

- 任务类型：`important` `writing` `backend` `frontend` `frontend_small` `light` `chore` `general`。主 Agent 派发时可显式传入，不传则按文本自动分类。
- 打分：`fit[任务类型]` + 额度节奏分（用得太快扣分、临近重置还有余量加分）+ 热窗口复用加分 + `avoid` 惩罚 + 历史学习修正（近 30 天自动选型任务中失败 / 取消 / 被换模型重派的比例）。
- 观测：`lightspace quota` 看各池节奏；`lightspace quota test "<任务描述>"` 预演一次选型；`lightspace why <任务ID>` 看某次派发为什么选了这个模型。
- 想强制某个模型：在对话里直接说「用 claude opus 做这个」，主 Agent 会显式指定。

---

## 3. 入站插件

插件在消息进入主 Agent **之前**拦截处理：直接回复，零 Token 消耗，不污染主 Agent 上下文。适合确定性的快捷指令。

### 最小示例

`plugins/echo-example.mjs`（仓库内置）：

```js
export default function createEchoPlugin(options = {}) {
  const prefix = String(options.prefix || 'ping').trim();
  return {
    id: 'echo-example',
    name: 'Echo Example',
    description: '示例插件：拦截以指定前缀开头的微信消息并直接回复',
    usage: `${prefix} <内容>`,          // 显示在微信 /help 菜单里
    match(ctx) {
      const text = String(ctx.text || '').trim();
      return text === prefix || text.startsWith(`${prefix} `);
    },
    async handle(ctx) {
      return { handled: true, reply: `pong: ${ctx.text.slice(prefix.length).trim()}` };
    },
  };
}
```

启用：

```jsonc
"plugins": {
  "enabled": ["echo-example"],
  "dir": ["/home/me/my-lightspace-plugins"],      // 可选：额外插件目录（按 <id>.mjs 查找）
  "config": { "echo-example": { "prefix": "ping" } }
}
```

### 接口约定

| 项 | 说明 |
| --- | --- |
| 导出 | 默认导出插件对象，或工厂函数 `(options, helpers) => plugin`（可为 async） |
| `match(ctx)` | 返回 truthy 表示由本插件处理；`ctx = { text, source: 'weixin', userId, contextToken }` |
| `handle(ctx)` | 返回 `{ handled: true, reply?, forward?, text?, ok?, data? }`；`forward: true` 表示处理后仍把 `text`（或原文）转给主 Agent；返回 `{ handled: false }` 交给下一个插件 |
| `priority` | 数值越大越先执行（配置里的 `priority` 优先于插件声明） |
| `options` | 来自 `plugins.config.<id>` 或数组写法 `[{ "id": "...", ...options }]` |
| `helpers.log(msg)` | 写服务日志 |
| `helpers.dispatchWorker({ project, text, client?, model?, taskType?, complexity?, newSession? })` | 受控的 Worker 派发入口：不经过主 Agent 回合，结果仍走 Worker 既有回传链路，返回值含 `taskId` |

错误隔离：插件加载失败只会被跳过并记日志；`match` 抛错视为不匹配；`handle` 抛错会给用户回一条失败提示。单个插件永远不会拖垮服务。

密钥不要写进插件或仓库：从环境变量读取，或用 `src/plugins.mjs` 导出的 `readEnvFile(path)` 读取 `KEY=VALUE` 文件。

---

## 4. 主 Agent 的工具：MCP 与 Hook

主 Agent 窗口里自动挂载 Light Space 的 MCP 服务（`src/mcp-server.mjs`），提供 7 个工具：

| 工具 | 用途 |
| --- | --- |
| `space_send` | 给项目 Worker 派活（默认自动选型） |
| `space_worker` | 查看 / 按键 / 中断 / 关闭 Worker 窗口 |
| `space_status` | 状态、额度；注册项目 |
| `space_note` | 笔记（只记录不派活） |
| `space_decision` | 记录用户明确拍板的规则 |
| `space_schedule` | 持久化定时任务（cron / 单次） |
| `weixin_send_file` | 把本地图片 / 文件发到微信 |

想让主 Agent 拥有更多能力（数据库、浏览器、内部系统……），直接用 CLI 原生方式给它加 MCP 或 Skill 即可——主 Agent 就是一个普通的 `claude` / `codex` / `agy` 会话，Light Space 不做二次封装。Worker 同理：它们读取各自项目目录下的 `AGENTS.md` 等原生配置。

---

## 5. 接入新的 AI CLI：客户端适配器

所有 CLI 相关知识集中在 `src/clients.mjs` 的适配器注册表中，`setup` / `doctor` / 能力探测 / 主 Agent 启动 / Worker 启动都从这里读取。接入一个新 CLI 的步骤：

### 5.1 写一个适配器

```js
const mycli = {
  id: 'mycli',                       // 命令名，也是配置里的 client 值
  name: 'My CLI',
  vendor: 'Example',
  router: 'none',                    // 'full' | 'basic' | 'none'：能否担任主 Agent
  worker: true,
  hint: '一句话说明它适合干什么',
  binEnv: 'LIGHTSPACE_MYCLI_BIN',    // 可执行文件路径的环境变量覆盖
  binCandidates: home => [join(home, '.mycli', 'bin', 'mycli')],
  install: ['npm install -g mycli'],
  login: ['运行 `mycli login` 完成登录'],
  docs: 'https://example.com/mycli',
  detectAuth({ home, env }) {        // 只检查凭证「是否存在」，不要读取内容
    if (env.MYCLI_API_KEY) return 'ok';
    return existsSync(join(home, '.mycli', 'auth.json')) ? 'ok' : 'missing';  // 不确定就返回 'unknown'
  },
  routerLaunch({ cfg, model, extraArgs, socketPath, stateDir, env }) {
    return { cmd: [resolveClientBin('mycli'), ...(model ? ['--model', model] : []), ...extraArgs] };
  },
  workerLaunch({ cwd, model, env }) {
    return { cmd: [resolveClientBin('mycli'), '--yolo', ...(model ? ['--model', model] : [])] };
  },
};
```

然后加入 `CLIENT_ADAPTERS` 数组。`env` 是已清理过的子进程环境（已注入 `LIGHTSPACE_ROLE` / `LIGHTSPACE_SOCKET` / 代理等），适配器可以原地增删变量。

### 5.2 让回复更快更准地回来（推荐）

没有原生回调时，Worker 完成状态靠 tmux 屏幕轮询判断（`src/tmux.mjs` 的空闲 / 忙碌识别），能用但不够精确。如果新 CLI 支持回合结束 Hook 或扩展：

- Worker：在 Hook 里调用 RPC `worker_turn_done`（参考 `src/claude-worker-hook.mjs`），参数 `{ project, workerSession, turnId, text, source }`，身份取自 `LIGHTSPACE_PROJECT` / `LIGHTSPACE_WORKER_SESSION` 环境变量。
- 主 Agent（要达到 `router: 'full'`）：
  1. 会话开始时注入 `buildRouterSessionContext()` 的内容（主 Agent 指引 + 项目 + 已拍板决定）；
  2. 用户回合开始时调用 `router_busy`；
  3. 回合结束时调用 `router_turn_done({ text, conversationId, stepIndex, contextTokens })`；
  4. 让 CLI 加载 `src/mcp-server.mjs` 作为 MCP 服务，并带上 `LIGHTSPACE_ROLE=router`。

  `src/claude-router-hook.mjs` + `clients.mjs` 中 `claude.routerLaunch` 是完整的参考实现：Hook 和 MCP 都通过启动参数注入到这一个窗口，不改用户的全局配置。

### 5.3 让调度器知道它

在 `config/models.json`（以及本机共享的 `~/.lightspace/models.json`）中为它加一个 `pool` 和至少一个 `profile`，自动选型就会考虑它。

### 5.4 补测试

`tests/setup.test.mjs` 中的适配器测试会校验每个适配器的必填字段；为新 CLI 的启动参数与登录检测补充断言即可。

---

## 6. 开发与测试

```bash
npm run check   # 全量语法检查
npm test        # 单元 + 端到端模拟测试（fake tmux / fake 微信，不触网、不碰真实状态）
```

测试约定：使用临时 `LIGHTSPACE_STATE` / `LIGHTSPACE_INSTANCES_FILE` 与独立 socket，传入 `configureAgy: false`，绝不触碰真实 `~/.lightspace`、`~/.gemini`、tmux 会话或微信连接。
