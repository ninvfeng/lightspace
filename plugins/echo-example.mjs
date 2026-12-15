// Example inbound message plugin for Light Space.
// Copy or place your own *.mjs plugins in `plugins/` (or configure `plugins.dir`),
// then enable them in `lightspace.json`:
//   "plugins": { "enabled": ["echo-example"], "config": { "echo-example": { "prefix": "ping" } } }

export default {
  id: 'echo-example',
  name: 'Echo Example',
  description: '示例插件：拦截以指定前缀开头的微信消息并直接回复，不消耗 Router 上下文',

  match(msg, ctx) {
    const prefix = String(ctx.config?.prefix || 'ping').trim();
    const text = String(msg?.text || '').trim();
    return text === prefix || text.startsWith(`${prefix} `);
  },

  async handle(msg, ctx) {
    const prefix = String(ctx.config?.prefix || 'ping').trim();
    const body = String(msg?.text || '').trim().slice(prefix.length).trim();
    return {
      handled: true,
      reply: body ? `pong: ${body}` : 'pong (Light Space is running)',
    };
  },
};
