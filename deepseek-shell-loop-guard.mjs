import { withToolView } from './deepseek-local-tools.mjs';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { agentRoute, localProvider } from './deepseek-inference-fetch.mjs';

export const name = 'ollamaforge-shell-loop-guard';
export const inject = ['agents', 'tools', 'workingDirectory', 'systemPrompt', 'llm'];

const REPEAT_LIMIT = 4;
const FAILURE_LIMIT = 2;
const RECENT_CALLS = 8;
const CODING_GUIDANCE = 'For coding tasks, identify what must work. Use failures to diagnose the cause and change the implementation before retrying. After the last change, verify the requested behavior with a focused check when permitted. Fix remaining failures within scope. Report what passed, failed or was not tested. Never claim success based on an edit alone.';
const RECOVERY_NOTICE = 'The same shell command returned the same result repeatedly. Reuse that evidence. Take a materially different next action to resolve the cause, then verify the fix. The command is blocked until a file change through edit or write. Do not rephrase it to retry. Complete independent work and report any remaining blocker.';
const WRAP_UP_NOTICE = 'End this turn with a concise answer in the user’s language. Summarize what the existing results actually verified, state what is still blocked, and give one concrete next step if known. Finish with a text reply.';
const WRAP_UP_FALLBACK = '重复命令一直返回相同结果，本轮已停止执行工具。任务是否完成尚未验证。';
const wrapUpRequests = new WeakMap();
const turns = new WeakMap();

// Other local guards can request a final text response instead of cutting off
// the turn without telling the user what happened.
export function requestShellLoopWrapUp(agent) {
  const state = turns.get(agent);
  if (!state || state.signal.aborted) return false;
  state.wrapUp = true;
  wrapUpRequests.set(state.signal, agent.session.id);
  return true;
}

export function isShellLoopWrapUp(signal) {
  return wrapUpRequests.has(signal);
}

function fingerprint(parts) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

function shellCall(exec, workingDirectory) {
  const args = exec.arguments;
  if (!['bash', 'pwsh'].includes(exec.name) || typeof args?.command !== 'string' || args.run_in_background) return;
  if (args.workdir !== undefined && typeof args.workdir !== 'string') return;
  const cwd = path.resolve(workingDirectory.get(exec.agent.session), args.workdir ?? '.');
  return fingerprint([exec.name, args.command, cwd, args.sandbox_permissions, args.timeoutMs]);
}

function shellOutcome(result) {
  const value = result.value;
  if (!result.isError && (value?.kind !== 'foreground' || !value.stdout || !value.stderr ||
      value.stdout.truncated || value.stderr.truncated)) return;
  return fingerprint(result.isError ? [result.error.info?.code, result.error.message]
    : [value.cwd, value.exitCode, value.signal, value.timedOut, value.sandbox?.denied, value.stdout.text, value.stderr.text]);
}

async function* wrapUpStream(next, signal) {
  const text = [];
  let attemptedTool = false;
  let usage;
  try {
    for await (const chunk of next()) {
      if (chunk.type === 'block-end' && chunk.block.type === 'text') text.push(chunk.block.text);
      if (chunk.type === 'tool-call-delta' || (chunk.type === 'block-end' && chunk.block.type === 'tool-call')) attemptedTool = true;
      if (chunk.type === 'usage') usage = chunk;
    }
  } catch {
    signal.throwIfAborted();
  }
  signal.throwIfAborted();
  const reply = (attemptedTool ? '' : text.join('\n\n').trim()) || WRAP_UP_FALLBACK;
  yield { type: 'block-start', index: 0, blockType: 'text' };
  yield { type: 'text-delta', index: 0, text: reply };
  yield { type: 'block-end', index: 0, block: { type: 'text', text: reply } };
  if (usage) yield usage;
  yield { type: 'finish', reason: { kind: 'stop' } };
}

export function apply(ctx) {
  const currentTurn = agent => localProvider(agentRoute(agent)?.provider) ? turns.get(agent) : undefined;
  const callKey = exec => shellCall(exec, ctx.workingDirectory);

  ctx.on('agent/inbox/claimed', ({ agent, message }) => {
    const state = currentTurn(agent);
    if (state && message.source.kind === 'user') {
      wrapUpRequests.delete(state.signal);
      turns.delete(agent);
    }
  });
  ctx.on('agent/pre-step', async ({ agent, turn, signal }, next) => {
    if (!localProvider(agentRoute(agent)?.provider)) return next();
    let state = turns.get(agent);
    if (state?.turn !== turn) {
      state = { turn, signal, recent: [] };
      turns.set(agent, state);
    }
    if (state.wrapUp) wrapUpRequests.set(signal, agent.session.id);
    const decision = await next();
    const notice = state.wrapUp ? WRAP_UP_NOTICE : state.notice;
    if (!notice || decision.kind !== 'enter') return decision;
    state.notice = undefined;
    return { ...decision, messages: [...decision.messages, {
      id: randomUUID(), role: 'user', source: { kind: 'ollamaforge-shell-loop' },
      content: [{ type: 'text', text: notice }],
    }] };
  });
  ctx.on('system-prompt/assemble', async (_assembly, { agent, signal, toolStep }, next) => {
    const assembled = await next();
    if (!localProvider(agentRoute(agent)?.provider)) return assembled;
    const state = currentTurn(agent);
    if (state?.wrapUp && state.signal === signal) return { ...assembled, tools: [] };
    if (!(assembled.tools ?? toolStep?.declarations ?? []).some(tool => tool.name === 'edit' || tool.name === 'write')) return assembled;
    return { ...assembled, sections: [...assembled.sections, {
      name: 'ollamaforge-coding-verification', order: 9000, text: CODING_GUIDANCE, interpolate: false,
    }] };
  });
  ctx.on('llm/stream', (options, next) => {
    const sessionId = wrapUpRequests.get(options.signal);
    return sessionId && sessionId === options.sessionId && !options.purpose ? wrapUpStream(() => withToolView(next, () => []), options.signal) : next();
  });

  ctx.tools.guard(exec => {
    const state = currentTurn(exec.agent);
    if (!state || state.signal.aborted) return;
    if (!state.wrapUp && (!state.blocked || state.blocked !== callKey(exec))) return;
    // One denied retry must not prevent a different tool in the same batch from fixing the cause.
    if (!state.wrapUp && !state.denied) {
      state.denied = true;
      return RECOVERY_NOTICE;
    }
    state.wrapUp = true;
    return 'The repeated shell command returned no new information. Finish with a text summary.';
  });

  ctx.on('tools/result', (exec, result) => {
    const state = currentTurn(exec.agent);
    if (!state || state.signal.aborted || state.wrapUp) return;

    // A test after a real edit checks a new version. Failed and no-op writes do not count.
    if ((exec.name === 'edit' || exec.name === 'write') && !result.isError &&
        typeof result.value?.after === 'string' && result.value.before !== result.value.after) {
      state.recent = [];
      state.blocked = state.notice = undefined;
      state.denied = false;
      return;
    }
    const command = callKey(exec);
    if (command && command === state.blocked) return;
    const outcome = command && shellOutcome(result);
    const current = outcome ? { command, outcome } : undefined;
    const recent = state.recent;
    if (current) {
      const previous = recent.findLast(entry => entry?.command === current.command);
      if (previous && previous.outcome !== current.outcome) {
        // A changed result resets the count for this command.
        for (let index = 0; index < recent.length; index++) {
          if (recent[index]?.command === current.command) recent[index] = undefined;
        }
      }
    }
    recent.push(current);
    if (recent.length > RECENT_CALLS) recent.shift();
    const failed = result.isError || result.value?.exitCode !== 0 || result.value?.timedOut || result.value?.sandbox?.denied;
    if (current && recent.filter(entry => entry?.command === current.command).length >= (failed ? FAILURE_LIMIT : REPEAT_LIMIT)) {
      if (state.blocked) state.wrapUp = true;
      else {
        state.blocked = current.command;
        state.notice = RECOVERY_NOTICE;
      }
    }
  });
}
