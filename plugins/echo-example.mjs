// Example inbound message plugin for Light Space (see docs/extending.md).
//
// Enable it in your instance `lightspace.json`:
//   "plugins": { "enabled": ["echo-example"], "config": { "echo-example": { "prefix": "ping" } } }
// then send `ping hello` from Weixin → replies `pong: hello` without touching the Router.
//
// Plugin contract:
//   default export = plugin object, or a factory `(options, helpers) => plugin`
//   plugin = { id, name, description, usage?, priority?, match(ctx), handle(ctx) }
//   ctx    = { text, source: 'weixin', userId, contextToken }
//   handle → { handled: true, reply?: string, forward?: boolean, text?: string } | { handled: false }

export default function createEchoPlugin(options = {}) {
  const prefix = String(options.prefix || 'ping').trim();
  const matches = text => text === prefix || text.startsWith(`${prefix} `);

  return {
    id: 'echo-example',
    name: 'Echo Example',
    description: '示例插件：拦截以指定前缀开头的微信消息并直接回复，不消耗 Router 上下文',
    usage: `${prefix} <内容>`,

    match(ctx) {
      return matches(String(ctx?.text || '').trim());
    },

    async handle(ctx) {
      const body = String(ctx?.text || '').trim().slice(prefix.length).trim();
      return {
        handled: true,
        reply: body ? `pong: ${body}` : 'pong (Light Space is running)',
      };
    },
  };
}
