import { createInbox, inboxPath } from './wechat-inbox.mjs';

export const name = 'ollamaforge-harness-progress';
export const inject = ['webServer'];

export function apply(ctx) {
  ctx.effect(() => {
    const inbox = createInbox({ enabled: process.env.OLLAMAFORGE_WECHAT_INBOX === '1' });
    const unregister = ctx.webServer.register({
      kind: 'exact', path: inboxPath, auth: 'required', handler: inbox.handler,
    });
    return () => { inbox.close(); unregister(); };
  });
}
