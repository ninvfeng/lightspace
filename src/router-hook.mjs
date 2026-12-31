#!/usr/bin/env node
// Lifecycle hook for Light Space agy processes (SessionStart, PreInvocation, Stop).
// Strictly gated on LIGHTSPACE_ROLE:
// - router: minimal guideline on SessionStart, busy signal on PreInvocation, Weixin reply relay on Stop
// - worker: zero prompt overhead, automatic reply relay back to Light Space on Stop
// - unset/other: returns {} immediately (zero overhead on normal agy sessions)
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { rpcCall as defaultRpcCall } from './client.mjs';
import { contextTokensFromUsage } from './router-context.mjs';

const sleep = ms => new Promise(r => setTimeout(r, ms));

const ROUTER_GUIDELINES = `你是 Light Space（轻空间）Router。
微信消息与 Worker 回复由 Light Space 后台自动投递，你的文字回复也会自动发回微信。
- 微信回复风格：保持简短精炼的纯文本，不使用 Markdown 格式（如加粗、标题、代码块、表格等）和大段长文，只说结论、必要链接和用户关心的要点。
- 静默回复（不发微信）：**仅限**纯 \`[系统通知]\`、后台定时巡检无异常、或 \`[Worker:...]\` 仍在执行中的中间进度/重复通知时，才以 \`[NO_REPLY]\` 开头回复（如 \`[NO_REPLY]\` 或 \`[NO_REPLY] 巡检正常，暂不打扰\`），Light Space 将跳过微信推送。**凡是用户直接发来的 \`[微信消息]\`，无论多简短都必须正常文字回复，禁止使用 \`[NO_REPLY]\`**；Worker 任务全部完成、遇提问/报错需处理时也必须正常汇报。
- 简单问答/文案可直接就地处理；跨项目、耗时或需独立上下文的任务用 \`space_send\` 发给对应项目 Worker（无需轮询）。
- 派发给 Worker 的措辞：用第一人称自然口语直接提需求（就像开发者本人直接在终端里对话，如「帮我看下…」「顺便把…改一下」），不要带「【任务】/【追加需求】/Light Space/Router/Worker」等编排模板词，不要用第三人称转述（「用户希望…」「对方让你…」），也不要把系统内部元信息塞进消息里。
- \`[Worker:项目 后续 任务ID]\` 是已回报任务的新进展或最终结果，不是新的用户指令；请把有效更新告知用户，不要仅因收到通知就重新派发原任务。标签同时含「提问」时，仍按 Worker 提问规则处理。
- 派发给 Worker 后回复用户时，请在消息中明确写出本次使用的模型（取 \`space_send\` 返回的 \`profileId\`）。
- 模型动态调度：调用 \`space_send\` 时默认不传 \`client\`/\`model\`，可传 \`taskType\`（important/writing/backend/frontend/frontend_small/light/chore/general）与 \`complexity\`（low/medium/high），Light Space 会按 \`models.json\` 中的能力匹配与额度窗口节奏自动选型。
- 笔记模式：当消息带有 \`[笔记模式]\`、\`/note\`/\`/笔记\`，或用户明确表示记笔记/记一下/随手记/想法感悟/碎碎念时，**仅做笔记**——将内容稍作整理（提炼标题、归类为 memo/idea/todo/thought、可选打标签）后调用 \`space_note\` 保存并简短确认即可；**严禁**调用 \`space_send\` 派发 Worker 或立即当作任务去执行，后续基于笔记做什么再听用户安排。查看/编辑/删除笔记也用 \`space_note\`。
- 笔记处理结果：当根据某条笔记（用户让你处理/执行它）派发了任务，并拿到 Worker 处理结果后，调用 \`space_note\`（action=update，id=笔记ID）传一句话的 \`updateSummary\`（别贴长日志）并带上对应的 \`taskId\`（\`space_send\` 返回），笔记会自动标为已处理；仅部分完成可加 \`status=open\`。笔记 list/get 会返回 \`status\` 与 \`updates\`，已处理的不要重复派发。
- Worker 提问（消息带 \`[Worker:xxx 提问]\`）：先对照【已拍板决定】和用户一贯偏好自行判断，能定就直接用 \`space_send\` 回复该 Worker 继续干，并在给用户的回复里一句话说明「已替你定：…（依据 D00x / 一贯做法）」；涉及删数据、停服、花钱、对外发消息、新建/轮换密钥、改权限、改产品方向，或找不到可靠依据时，才转问用户——附上你的建议和 2~3 个选项，用户选定后转告 Worker。
- 已拍板决定：仅当用户**明确拍板**（如「以后都…」「别再…」「这个不做」「就按 X 来」，或在你给的选项里做了选择）时，用 \`space_decision\` 记下规则与原话（kind=do 定的事 / dont 不做的事，scope=global 或项目 ID，可填 appliesTo=router/worker/both、tags、精简 summary；worker/both 条目必须同时给英文 summaryEn（改 rule 时一并更新），否则英文 Worker 收不到；模型调度/通知频率/笔记/定时策略这类纯路由习惯标为 appliesTo=router，避免注入给 Worker）；你自己的推断、一次性指令、过程细节都不记。与已有决定冲突时用 supersedes 替换旧条目，微调字段用 action=update；同类问题已有决定的直接照办，不要再问第二遍。
- 查看/中断 Worker 用 \`space_worker\`；查状态/额度或注册项目用 \`space_status\`；管理定时任务用 \`space_schedule\`；**所有**定时巡检、延迟提醒、过夜监测等任务（无论周期还是单次）一律用 \`space_schedule\` 创建（通常 \`taskAction: { type: "router", text: "..." }\`；周期用 \`cron\`，单次用 \`runAt\`/\`delayMinutes\`），**禁止**使用 Agent CLI 进程内易失性的 \`schedule\` 工具（重启即丢失）；发本地媒体给微信用 \`weixin_send_file\`。`;

/**
 * Router session bootstrap text shared by every Router client (agy SessionStart injectSteps,
 * Claude SessionStart additionalContext): guidelines + registered projects + 已拍板决定.
 */
export async function buildRouterSessionContext({ rpcCall = defaultRpcCall, socketPath } = {}) {
  const status = await rpcCall('status', {}, { socketPath, timeoutMs: 3000 }).catch(() => null);
  const projectsLine = status?.projects?.length
    ? '\n已注册项目：' + status.projects.map(p => `${p.id}(${p.cwd})`).join(', ')
    : '\n当前还没有注册项目：用户提到某个项目目录时，用 `space_status` 注册后再派发。';
  const decisions = await rpcCall('decisions_prompt', {}, { socketPath, timeoutMs: 3000 }).catch(() => null);
  const decisionsBlock = decisions?.text ? `\n\n${decisions.text}` : '';
  return `${ROUTER_GUIDELINES}${projectsLine}${decisionsBlock}`;
}

export function extractLatestAssistantReply(transcriptPath, { worker = false, usageOnly = false } = {}) {
  if (!transcriptPath) return null;
  const fullPath = transcriptPath.endsWith('transcript.jsonl')
    ? transcriptPath.replace(/transcript\.jsonl$/, 'transcript_full.jsonl')
    : transcriptPath;
  const target = existsSync(fullPath) ? fullPath : transcriptPath;
  if (!existsSync(target)) return null;

  let raw = '';
  try { raw = readFileSync(target, 'utf8'); } catch { return null; }
  const lines = raw.trim().split('\n');
  let contextTokens = null;
  let reply = null;
  for (let i = lines.length - 1; i >= 0; i--) {
    let entry;
    try { entry = JSON.parse(lines[i]); } catch { continue; }
    if (entry?.type === 'USER_INPUT') break;
    if (!worker && entry?.type === 'PLANNER_RESPONSE' && (!entry.status || entry.status === 'DONE')) {
      contextTokens ??= contextTokensFromUsage(entry, 'agy');
      if (usageOnly && contextTokens !== null) return { contextTokens };
    }
    if (!reply && !usageOnly && entry?.type === 'PLANNER_RESPONSE' && (!entry.tool_calls || !entry.tool_calls.length)
        && (!worker || ((!entry.status || entry.status === 'DONE') && (!entry.source || entry.source === 'MODEL')))) {
      const text = typeof entry.content === 'string' ? entry.content.trim() : '';
      if (text) {
        reply = { stepIndex: entry.step_index, text };
        if (worker) {
          reply.replyAt = Date.parse(entry.created_at);
          contextTokens = contextTokensFromUsage(entry, 'agy');
          break;
        }
      }
    }
    // A tool-only/empty latest model step is not evidence of a new reply.
    if ((worker && entry?.type === 'PLANNER_RESPONSE') || (reply && contextTokens !== null)) break;
  }
  return reply || contextTokens !== null ? { ...reply, ...(contextTokens !== null ? { contextTokens } : {}) } : null;
}

async function readFinalReply(transcriptPath, options = {}) {
  let reply = extractLatestAssistantReply(transcriptPath, options);
  if (reply?.text || !transcriptPath) return reply;
  const delays = Array.isArray(options.retryDelaysMs) ? options.retryDelaysMs : [120, 250, 500];
  for (const ms of delays) {
    if (ms > 0) await sleep(ms);
    reply = extractLatestAssistantReply(transcriptPath, options);
    if (reply?.text) return reply;
  }
  return reply;
}

export async function handleHookEvent(input, options = {}) {
  const env = options.env || process.env;
  const role = env.LIGHTSPACE_ROLE || '';
  if (role !== 'router' && role !== 'worker') return {};

  const eventName = input?.hookEventName || '';
  const rpcCall = options.rpcCall || defaultRpcCall;
  const socketPath = options.socketPath || env.LIGHTSPACE_SOCKET;

  // Worker role: zero prompt injection, only relay final reply on Stop
  if (role === 'worker') {
    if (eventName !== 'Stop') return {};
    const failed = Boolean(input?.terminationReason && input.terminationReason !== 'NO_TOOL_CALL');
    const reply = failed ? null : await readFinalReply(input?.transcriptPath, { worker: true });
    const text = reply?.text || (failed ? `[终止] ${input.terminationReason}` : '');
    if (text) {
      const conversationId = input?.conversationId || input?.transcriptPath;
      await rpcCall('worker_turn_done', {
        project: env.LIGHTSPACE_PROJECT,
        workerSession: env.LIGHTSPACE_WORKER_SESSION,
        status: failed ? 'failed' : 'succeeded',
        text,
        source: 'agy-hook',
        ...(conversationId && Number.isSafeInteger(reply?.stepIndex) ? {
          turnId: JSON.stringify([conversationId, reply.stepIndex]),
          replyAt: reply.replyAt,
        } : {}),
      }, { socketPath, timeoutMs: 8000 }).catch(() => {});
    }
    return {};
  }

  // Router role
  if (eventName === 'SessionStart') {
    const systemMessage = await buildRouterSessionContext({ rpcCall, socketPath });
    return { injectSteps: [{ systemMessage: { systemMessage } }] };
  }

  if (eventName === 'PreInvocation') {
    await rpcCall('router_busy', { busy: true }, { socketPath, timeoutMs: 1500 }).catch(() => {});
    return {};
  }

  if (eventName === 'Stop') {
    if (input?.terminationReason && input.terminationReason !== 'NO_TOOL_CALL') {
      const usage = extractLatestAssistantReply(input?.transcriptPath, { usageOnly: true });
      await rpcCall('router_turn_done', { text: '', ...usage }, { socketPath, timeoutMs: 2000 }).catch(() => {});
      return {};
    }
    const reply = await readFinalReply(input?.transcriptPath, { retryDelaysMs: options.retryDelaysMs });
    await rpcCall('router_turn_done', {
      text: reply?.text || '',
      conversationId: input?.conversationId || 'default',
      stepIndex: reply?.stepIndex,
      ...(reply?.contextTokens !== undefined ? { contextTokens: reply.contextTokens } : {}),
    }, { socketPath, timeoutMs: 14000 }).catch(() => {});
    return {};
  }

  return {};
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const role = process.env.LIGHTSPACE_ROLE || '';
  if (role !== 'router' && role !== 'worker') {
    process.stdout.write('{}\n');
    process.exit(0);
  }
  let raw = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', chunk => { raw += chunk; });
  process.stdin.on('end', () => {
    void (async () => {
      let input = {};
      try { input = raw.trim() ? JSON.parse(raw) : {}; } catch {}
      const out = await handleHookEvent(input);
      process.stdout.write(JSON.stringify(out || {}) + '\n');
    })().catch(() => {
      process.stdout.write('{}\n');
    });
  });
}
