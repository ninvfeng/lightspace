#!/usr/bin/env node
// Minimal stdio MCP server for Light Space.
// Strictly role-gated via LIGHTSPACE_ROLE:
// - router: 7 concise tools (space_send, space_worker, space_status, weixin_send_file, space_note, space_decision, space_schedule)
// - worker / unset / other: [] (zero MCP overhead on Workers & normal agy sessions)
import { fileURLToPath } from 'node:url';
import { rpcCall as defaultRpcCall } from './client.mjs';
import { CLIENT_IDS } from './clients.mjs';

export const ROUTER_MCP_TOOLS = [
  {
    name: 'space_send',
    description: '向指定项目的 Worker 发送消息/任务（默认根据任务类型与模型额度节奏动态选择最合适的 CLI 与模型，自动复用或拉起 tmux Worker，完成后 Light Space 自动把回复推回给你，无需轮询）',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: '项目 ID 或别名' },
        text: { type: 'string', description: '发送给 Worker 的自然语言消息：请用开发者本人直接对话的第一人称口语表达需求，避免【任务】/【追加需求】/Router/Worker 等模板化措辞或第三人称转述' },
        taskType: {
          type: 'string',
          enum: ['important', 'writing', 'backend', 'frontend', 'frontend_small', 'light', 'chore', 'general'],
          description: '可选：任务类型提示，帮助动态调度选型（不传则自动识别）',
        },
        complexity: {
          type: 'string',
          enum: ['low', 'medium', 'high'],
          description: '可选：任务复杂度（low/medium/high），用于估算额度消耗',
        },
        client: { type: 'string', enum: ['auto', ...CLIENT_IDS], description: '可选：显式指定 Worker 客户端（默认 auto 动态选择）' },
        model: { type: 'string', description: '可选：显式指定模型' },
        newSession: { type: 'boolean', description: '可选：true 时重建全新 Worker 会话（默认复用）' },
      },
      required: ['project', 'text'],
    },
  },
  {
    name: 'space_worker',
    description: '查看或控制指定项目的 Worker 窗口（inspect 看屏幕 / key 发按键 / cancel 中断当前任务 / close 关闭窗口）',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: '项目 ID 或别名' },
        action: { type: 'string', enum: ['inspect', 'key', 'cancel', 'close'], description: '默认 inspect' },
        key: { type: 'string', description: 'action=key 时的按键（如 Escape / C-c / Enter）' },
        lines: { type: 'number', description: 'action=inspect 时返回行数（默认 40）' },
      },
      required: ['project'],
    },
  },
  {
    name: 'space_status',
    description: '查看 Light Space 状态（项目/Worker/微信），或传入 id 与 cwd 注册/更新项目',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '可选：注册/更新项目 ID' },
        cwd: { type: 'string', description: '可选：注册/更新项目绝对路径' },
        description: { type: 'string', description: '可选：项目简介' },
        client: { type: 'string', enum: CLIENT_IDS, description: '可选：默认客户端' },
        model: { type: 'string', description: '可选：默认模型' },
        aliases: { type: 'array', items: { type: 'string' }, description: '可选：别名列表' },
      },
    },
  },
  {
    name: 'weixin_send_file',
    description: '发送本地图片/视频/文件给当前微信用户（文字回复会自动发回微信，无需调用）',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '本地文件绝对路径' },
      },
      required: ['path'],
    },
  },
  {
    name: 'space_note',
    description: '记录或管理轻量笔记（想法/待办/感悟/碎碎念）。笔记模式仅整理并记录，不派发 Worker 任务。根据笔记派发任务并拿到结果后，用 update + updateSummary + taskId 给该笔记记一条简短处理结果',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['add', 'list', 'get', 'update', 'delete', 'delete_update'],
          description: '操作类型：add(新增笔记)/list(查看列表)/get(查单条)/update(修改笔记，或用 updateSummary 追加处理结果)/delete(删除笔记)/delete_update(删除某条处理记录，需 id+updateId)；传了 content 时默认 add，否则默认 list',
        },
        id: { type: 'string', description: 'get/update/delete 时的笔记 ID' },
        title: { type: 'string', description: '可选：简短标题（add 不传则自动从正文首行提取）' },
        content: { type: 'string', description: '整理后的笔记正文（add 必填）' },
        category: {
          type: 'string',
          enum: ['memo', 'idea', 'todo', 'thought'],
          description: '可选：分类（memo=随记/碎碎念，idea=想法灵感，todo=想做的事/待办，thought=感悟思考，默认 memo）',
        },
        tags: { type: 'array', items: { type: 'string' }, description: '可选：标签列表' },
        query: { type: 'string', description: '可选：list 时的关键词过滤' },
        limit: { type: 'number', description: '可选：list 返回条数（默认 20）' },
        updateSummary: { type: 'string', description: 'update 时：追加一条简短处理结果（一句话，≤300 字，别贴长日志）；别名 result。笔记默认随之标记为 done' },
        result: { type: 'string', description: 'updateSummary 的别名' },
        taskId: { type: 'string', description: 'update 时：该处理结果关联的 Worker 任务 ID（space_send 返回的 taskId）' },
        updateId: { type: 'string', description: 'update 时：传已有处理记录 ID（如 U1）则修改该条，而非追加；配合 updateSummary 的空串不可用，删除请用 action=delete_update' },
        status: { type: 'string', enum: ['open', 'done', 'archived', 'all'], description: 'update 时：显式设置笔记状态（open=未处理，done=已处理，archived=归档）；list 时按状态过滤，默认不含已归档，all=含归档的全部' },
      },
    },
  },
  {
    name: 'space_decision',
    description: '「已拍板决定」：只记用户明确拍板的决定（带原话），之后同类问题直接照办不再问。每个作用域最多 15 条，冲突时用 supersedes 替换旧决定；支持区分适用侧（router 仅调度对话 / worker 仅干活执行 / both 双侧）、标签、精简文案与 tidy 整理',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['add', 'list', 'update', 'delete', 'restore', 'tidy'], description: '操作类型：传了 rule 且无 id 默认 add，有 id 且无 action 默认 update，否则默认 list' },
        rule: { type: 'string', description: 'add/update：提炼后的一句话规则（如「demo 项目改动不需要二次确认即可发布到测试环境」）' },
        quote: { type: 'string', description: 'add/update：用户的原话' },
        kind: { type: 'string', enum: ['do', 'dont'], description: 'do=定的事（默认），dont=不做的事/拒绝过的' },
        scope: { type: 'string', description: 'global（默认）或项目 ID' },
        appliesTo: { type: 'string', enum: ['router', 'worker', 'both'], description: '可选：适用侧（router=仅调度/模型/通知/笔记/定时策略，不注入 Worker；worker=仅执行侧；both=双侧；不传则自动判断）' },
        tags: { type: 'array', items: { type: 'string' }, description: '可选：主题标签（如 deploy/go/docker/testing/browser/wechat/web），辅助按任务精准匹配' },
        summary: { type: 'string', description: '可选：给 Worker 的精简短文案（≤100字），不传则自动提炼' },
        summaryEn: { type: 'string', description: 'add/update：appliesTo 为 worker/both 时必填。给 Claude 等英文 Worker 的英文短文案（≤240 字符）；修改 rule 时须一并更新，否则旧译文会被清除' },
        pinned: { type: 'boolean', description: '可选：true 时标记为受保护长期规则，自动整理绝不归档' },
        supersedes: { type: 'array', items: { type: 'string' }, description: 'add：被本条替换的旧决定 ID' },
        id: { type: 'string', description: 'update/delete/restore：目标决定 ID' },
        dryRun: { type: 'boolean', description: 'tidy：true 时仅预览整理建议，不落盘' },
        staleTempDays: { type: 'number', description: 'tidy：临时规则过期提醒天数（默认 14）' },
      },
    },
  },
  {
    name: 'space_schedule',
    description: '管理 Light Space 定时任务（周期任务用标准 5 位 cron；单次任务用 runAt / delayMinutes / delaySeconds，无需 cron；默认 Asia/Shanghai 时区）：所有定时巡检/延迟提醒/过夜监测都应通过它创建；支持查看、新增、修改、启停、删除与立即执行（动作类型：weixin_image 拉图发微信 / router 发指令给 Router / worker 派发给项目 Worker / decisions_tidy 定期整理已拍板决定）',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'get', 'add', 'update', 'toggle', 'delete', 'run'],
          description: '操作类型（默认 list；传了 name+cron+taskAction 时默认 add）',
        },
        id: { type: 'string', description: 'get/update/toggle/delete/run 时的定时任务 ID（如 S001）' },
        name: { type: 'string', description: '任务名称' },
        cron: { type: 'string', description: '周期任务：标准 5 位 cron 表达式（如 "0 7 * * *"）；单次任务不需要' },
        runAt: { type: 'string', description: '单次任务触发时间：ISO 字符串（如 2026-12-06T23:30:00+08:00）或毫秒时间戳' },
        delayMinutes: { type: 'number', description: '单次任务：从现在起延迟多少分钟触发（自动换算为 runAt）' },
        delaySeconds: { type: 'number', description: '单次任务：从现在起延迟多少秒触发（可与 delayMinutes 叠加）' },
        autoDelete: { type: 'boolean', description: '单次任务：执行成功后自动删除记录（默认 false，仅自动停用并保留记录）' },
        timezone: { type: 'string', description: 'IANA 时区，默认 Asia/Shanghai' },
        enabled: { type: 'boolean', description: '是否启用' },
        taskAction: {
          type: 'object',
          description: '动作配置：{ type: "weixin_image", url, timeoutMs?, retries?, caption?, detailUrl? } 或 { type: "router", text } 或 { type: "worker", project, text, client?, model? } 或 { type: "decisions_tidy", dryRun?, notifyRouter?, staleTempDays? }',
        },
      },
    },
  },
];

export function toolsForRole(role = process.env.LIGHTSPACE_ROLE) {
  if (role === 'router') return ROUTER_MCP_TOOLS;
  return [];
}

export async function handleMcpRequest(msg, options = {}) {
  const role = options.role ?? process.env.LIGHTSPACE_ROLE ?? '';
  const rpcCall = options.rpcCall || defaultRpcCall;
  const socketPath = options.socketPath || process.env.LIGHTSPACE_SOCKET;
  const tools = toolsForRole(role);

  if (msg.method === 'initialize') {
    return {
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: msg.params?.protocolVersion || '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'lightspace', version: '0.3.0' },
      },
    };
  }
  if (msg.method === 'notifications/initialized' || msg.method === 'initialized') return null;
  if (msg.method === 'tools/list') {
    return { jsonrpc: '2.0', id: msg.id, result: { tools } };
  }
  if (msg.method === 'tools/call') {
    const name = msg.params?.name;
    const args = msg.params?.arguments || {};
    if (!tools.some(t => t.name === name)) {
      return {
        jsonrpc: '2.0',
        id: msg.id,
        result: { content: [{ type: 'text', text: `当前角色(${role || 'none'})不可调用工具：${name}` }], isError: true },
      };
    }
    try {
      let data;
      const call = (m, p) => rpcCall(m, p, { socketPath });
      if (name === 'space_send') data = await call('worker_send', args);
      else if (name === 'space_worker') data = await call('worker_control', args);
      else if (name === 'space_status') {
        data = args.id && args.cwd ? await call('projects_upsert', args) : await call('status_compact');
      } else if (name === 'weixin_send_file') data = await call('weixin_send_file', args);
      else if (name === 'space_note') {
        const action = args.action || (args.content ? 'add' : 'list');
        if (action === 'add') data = await call('notes_add', { ...args, source: 'router' });
        else if (action === 'list') data = await call('notes_list', args);
        else if (action === 'get') data = await call('notes_get', { id: args.id });
        else if (action === 'update') data = await call('notes_update', args);
        else if (action === 'delete') data = await call('notes_delete', { id: args.id });
        else if (action === 'delete_update') data = await call('notes_update_delete', { id: args.id, updateId: args.updateId });
        else throw new Error(`不支持的 space_note action：${action}`);
      }
      else if (name === 'space_decision') {
        const action = args.action || (args.id && (args.rule !== undefined || args.appliesTo !== undefined || args.tags !== undefined || args.summary !== undefined || args.summaryEn !== undefined || args.pinned !== undefined) ? 'update' : (args.rule ? 'add' : 'list'));
        if (action === 'add') data = await call('decisions_add', { ...args, source: 'router' });
        else if (action === 'list') data = await call('decisions_list', args);
        else if (action === 'update') data = await call('decisions_update', args);
        else if (action === 'delete') data = await call('decisions_delete', { id: args.id });
        else if (action === 'restore') data = await call('decisions_restore', { id: args.id });
        else if (action === 'tidy') data = await call('decisions_tidy', { dryRun: args.dryRun, staleTempDays: args.staleTempDays, notifyRouter: false, trigger: 'router' });
        else throw new Error(`不支持的 space_decision action：${action}`);
      }
      else if (name === 'space_schedule') {
        const hasOnce = args.runAt !== undefined || args.delayMinutes !== undefined || args.delaySeconds !== undefined;
        const op = args.action || (args.name && (args.cron || hasOnce) && args.taskAction ? 'add' : 'list');
        const timing = {
          ...(args.runAt !== undefined ? { runAt: args.runAt } : {}),
          ...(args.delayMinutes !== undefined ? { delayMinutes: args.delayMinutes } : {}),
          ...(args.delaySeconds !== undefined ? { delaySeconds: args.delaySeconds } : {}),
          ...(args.autoDelete !== undefined ? { autoDelete: args.autoDelete } : {}),
        };
        if (op === 'list') data = await call('schedules_list', {});
        else if (op === 'get') data = await call('schedules_get', { id: args.id });
        else if (op === 'add') {
          data = await call('schedules_add', {
            name: args.name,
            cron: args.cron,
            ...timing,
            timezone: args.timezone,
            enabled: args.enabled,
            action: args.taskAction,
          });
        } else if (op === 'update') {
          data = await call('schedules_update', {
            id: args.id,
            ...(args.name !== undefined ? { name: args.name } : {}),
            ...(args.cron !== undefined ? { cron: args.cron } : {}),
            ...timing,
            ...(args.timezone !== undefined ? { timezone: args.timezone } : {}),
            ...(args.enabled !== undefined ? { enabled: args.enabled } : {}),
            ...(args.taskAction !== undefined ? { action: args.taskAction } : {}),
          });
        } else if (op === 'toggle') {
          data = await call('schedules_toggle', { id: args.id, enabled: args.enabled });
        } else if (op === 'delete') {
          data = await call('schedules_delete', { id: args.id });
        } else if (op === 'run') {
          data = await call('schedules_run', { id: args.id, trigger: 'router' });
        } else {
          throw new Error(`不支持的 space_schedule action：${op}`);
        }
      }
      return {
        jsonrpc: '2.0',
        id: msg.id,
        result: { content: [{ type: 'text', text: JSON.stringify(data) }] },
      };
    } catch (err) {
      return {
        jsonrpc: '2.0',
        id: msg.id,
        result: { content: [{ type: 'text', text: `调用 ${name} 失败：${err.message}` }], isError: true },
      };
    }
  }
  return {
    jsonrpc: '2.0',
    id: msg.id,
    error: { code: -32601, message: `Method not found: ${msg.method}` },
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  let buffer = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', chunk => {
    buffer += chunk;
    let nl;
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      void handleMcpRequest(msg).then(reply => {
        if (reply && msg.id !== undefined) process.stdout.write(JSON.stringify(reply) + '\n');
      });
    }
  });
}
