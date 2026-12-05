import { createHash } from 'node:crypto';

export const name = 'ollamaforge-repeat-guard';

function fingerprint(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function scriptKey(exec) {
  const args = exec.arguments;
  if (exec.name !== 'bash' || exec.parent || typeof args?.command !== 'string'
    || args.command.length < 512 || !args.command.includes('\n')) return undefined;
  const { description, ...execution } = args;
  return fingerprint(Object.entries(execution).sort(([a], [b]) => a.localeCompare(b)));
}

export function apply(ctx) {
  const recent = new WeakMap();
  ctx.on('agent/pre-step', ({ agent, messages, step }, next) => {
    if (step === 1 || messages.some(message => message.source?.kind === 'user')) recent.delete(agent);
    if ((recent.get(agent)?.denials ?? 0) >= 2) return { kind: 'reject' };
    return next();
  });
  ctx.on('tools/pre-execute', async (exec, next) => {
    const agent = exec.agent;
    const key = scriptKey(exec);
    if (!agent) return next();
    const previous = recent.get(agent);
    if (!key || previous?.key !== key) recent.delete(agent);
    if (key && previous?.key === key && previous.count >= 2) {
      previous.denials = (previous.denials ?? 0) + 1;
      return {
        kind: 'deny',
        reason: 'This same shell script already ran twice with identical results. Use the prior tool output, take a different action, or report the specific blocker. Do not resubmit the same script.',
      };
    }
    return next();
  });
  ctx.on('tools/execute', async (exec, next) => {
    const key = scriptKey(exec);
    const response = await next();
    if (!key || !exec.agent || exec.signal.aborted) return response;
    const result = fingerprint(response.content);
    const previous = recent.get(exec.agent);
    const count = previous?.key === key && previous.result === result ? previous.count + 1 : 1;
    recent.set(exec.agent, { key, result, count });
    return response;
  });
  ctx.provide('ollamaforgeRepeatGuardReady', {});
}
