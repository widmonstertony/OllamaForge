import { createHash } from 'node:crypto';

export const name = 'ollamaforge-repeat-guard';

function fingerprint(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function shellProbe(exec) {
  const args = exec.arguments;
  if (exec.name !== 'bash' || exec.parent || typeof args?.command !== 'string') return;
  const { command } = args;
  const lineRead = /^sed -n '[0-9]+(,[0-9]+)?p' [A-Za-z0-9_.\/-]+$/.test(command);
  const search = /^grep -n "[A-Za-z0-9_. |\\-]+" [A-Za-z0-9_.\/-]+ \| head -[0-9]+$/.test(command);
  const readOnly = lineRead || search;
  const inlineProbe = /^(?:python3?|node) - <<['"]?[A-Za-z_][A-Za-z_0-9]*['"]?\n/.test(command);
  if (!readOnly && !inlineProbe && (command.length < 512 || !command.includes('\n'))) return;
  const { description, ...execution } = args;
  return { key: fingerprint(Object.entries(execution).sort(([a], [b]) => a.localeCompare(b))), readOnly };
}

export function apply(ctx) {
  const recent = new WeakMap();
  ctx.on('agent/pre-step', ({ agent, messages, step }, next) => {
    if (step === 1 || messages.some(message => message.source?.kind === 'user')) recent.delete(agent);
    if ((recent.get(agent)?.denials ?? 0) >= 2) return { kind: 'reject' };
    return next();
  });
  ctx.on('tools/pre-execute', async (exec, next) => {
    const { agent } = exec;
    if (!agent) return next();
    const probe = shellProbe(exec);
    const history = recent.get(agent);
    if (!probe || history?.readOnly !== probe.readOnly || (!probe.readOnly && !history.results.has(probe.key))) {
      recent.delete(agent);
      return next();
    }
    const previous = history.results.get(probe.key);
    if (previous && previous.count >= (previous.missingFile ? 1 : 2)) {
      history.denials++;
      return {
        kind: 'deny',
        reason: previous.missingFile
          ? '这条只读命令已经确认路径不存在。用 glob 或 grep 定位文件或符号，确认路径后再读取。请勿再次提交原命令。'
          : '这条命令已返回两次相同结果。请使用已有输出，执行下一项不同的操作，或向用户说明具体阻塞。不要再次提交同一命令。',
      };
    }
    return next();
  });
  ctx.on('tools/execute', async (exec, next) => {
    const probe = shellProbe(exec);
    const response = await next();
    if (!probe || !exec.agent || exec.signal.aborted) return response;
    const history = recent.get(exec.agent) ?? { readOnly: probe.readOnly, results: new Map(), denials: 0 };
    const result = fingerprint(response.content);
    const previous = history.results.get(probe.key);
    const count = previous?.result === result ? previous.count + 1 : 1;
    const missingFile = probe.readOnly && response.content?.some(block =>
      block.type === 'text' && /(?:^|\n)(?:sed|grep): [^\n]+: No such file or directory\b/.test(block.text));
    history.results.delete(probe.key);
    history.results.set(probe.key, { result, count, missingFile });
    if (history.results.size > 4) history.results.delete(history.results.keys().next().value);
    history.denials = 0;
    recent.set(exec.agent, history);
    return response;
  });
  ctx.provide('ollamaforgeRepeatGuardReady', {});
}
