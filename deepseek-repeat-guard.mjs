import {loopBreaker} from './src/harness/deepseek-loop-breaker.mjs';
import { createHash, randomUUID } from 'node:crypto';

import { requestShellLoopWrapUp } from './deepseek-shell-loop-guard.mjs';
import { agentRoute, localProvider } from './deepseek-inference-fetch.mjs';

export const inject = ['workingDirectory'];
export const name = 'ollamaforge-repeat-guard';
const BATCH_TOOLS = new Set(['bash', 'read', 'grep', 'glob']);

function fingerprint(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function gitInspection(command) {
  const statusOrDiff = /^git (?:status|diff)(?: [A-Za-z0-9_.,/=-]+)*$/;
  const segments = command.split(/\s*(?:&&|;)\s*/);
  return segments.some(segment => statusOrDiff.test(segment)) && segments.every(segment =>
    statusOrDiff.test(segment) || /^cd [A-Za-z0-9_.\/-]+$/.test(segment) || /^echo "[ A-Za-z0-9_=\-?$.]+"$/.test(segment));
}

function shellProbe(exec, cwd) {
  const args = exec.arguments;
  if (exec.name !== 'bash' || exec.parent || args?.run_in_background || typeof args?.command !== 'string') return;
  const { command } = args;
  const lineRead = /^sed -n '[0-9]+(,[0-9]+)?p' [A-Za-z0-9_.\/-]+$/.test(command);
  const search = /^grep -n "[A-Za-z0-9_. |\\-]+" [A-Za-z0-9_.\/-]+ \| head -[0-9]+$/.test(command);
  const inventory = /^find [A-Za-z0-9_.\/-]+ -name "[A-Za-z0-9_.*?-]+"(?: -o -name "[A-Za-z0-9_.*?-]+")* \| head -[0-9]+$/.test(command);
  const readOnly = lineRead || search || inventory || gitInspection(command);
  const inlineProbe = /^(?:python3?|node) - <<['"]?[A-Za-z_][A-Za-z_0-9]*['"]?\n/.test(command);
  if (!readOnly && !inlineProbe && (command.length < 512 || !command.includes('\n'))) return;
  const { description, ...execution } = args;
  return { key: fingerprint([cwd, Object.entries(execution).sort(([a], [b]) => a.localeCompare(b))]), readOnly };
}

export function apply(ctx) {
  const breaker = loopBreaker(ctx);
  const local = agent => localProvider(agentRoute(agent)?.provider);
  const cwd = agent => ctx.workingDirectory.get(agent.session);
  const finish = (agent, next) => requestShellLoopWrapUp(agent) ? next() : { kind: 'reject' };
  const recent = new WeakMap();
  const fileReads = new WeakMap();
  const batches = new WeakMap();
  ctx.on('agent/pre-step', (input, next) => breaker.step(input, async () => {
    const { agent, messages, step } = input;
    if (!local(agent)) return next();
    if (step === 1 || messages.some(message => ['user', 'compact-checkpoint'].includes(message.source?.kind))) {
      recent.delete(agent);
      fileReads.delete(agent);
      batches.delete(agent);
    }
    if ((recent.get(agent)?.denials ?? 0) >= 2) return finish(agent, next);
    const batch = batches.get(agent);
    if (!batch) return next();
    const completed = batch.otherTool || batch.calls.length < 2 ? [] : batch.calls.sort();
    const previous = batch.previous;
    // Compare a complete tool batch, allowing for volatile pages alongside
    // unchanged results. A different action or substantive new batch resets it.
    const repeated = completed.length > 0 && completed.length === previous.length
      && completed.every(([call], slot) => call === previous[slot][0])
      && completed.some(([, output], slot) => output === previous[slot][1]);
    batch.runs = repeated ? batch.runs + 1 : 1;
    batch.previous = completed;
    batch.calls = [];
    batch.otherTool = false;
    if (batch.runs >= 5) return finish(agent, next);
    const decision = await next();
    if (batch.runs !== 3 || decision.kind !== 'enter') return decision;
    const notice = {
      id: randomUUID(), role: 'user', source: {
        kind: name, form: 'notice', summary: '同一组探测已执行三次',
      },
      content: [{
        type: 'text',
        text: '同一组工具调用已执行三次，部分结果始终相同。复用这些结果，执行下一项不同的工作，或说明具体阻塞。请勿再提交这一组调用。',
      }],
    };
    return { ...decision, messages: [...decision.messages, notice] };
  }));
  ctx.on('tools/pre-execute', async (exec, next) => {
    const stop = breaker.before(exec);
    if (stop) return stop;
    const { agent } = exec;
    if (!local(agent)) return next();
    const probe = shellProbe(exec, cwd(agent));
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
    if (!local(exec.agent)) return next();
    const probe = shellProbe(exec, cwd(exec.agent));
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
  ctx.on('tools/post-execute', async (exec, result, next) => {
    if (!local(exec.agent)) return next();
    const decision = await next();
    if (exec.agent && !exec.parent && !exec.signal.aborted) {
      const batch = batches.get(exec.agent) ?? { calls: [], previous: [], runs: 0, otherTool: false };
      if (BATCH_TOOLS.has(exec.name)) {
        const { description, ...args } = exec.arguments ?? {};
        const call = fingerprint([cwd(exec.agent), exec.name, Object.entries(args).sort(([a], [b]) => a.localeCompare(b))]);
        batch.calls.push([call, fingerprint(result.content ?? [])]);
      } else {
        batch.otherTool = true;
      }
      batches.set(exec.agent, batch);
    }
    if (exec.name !== 'read' || !exec.agent || exec.parent || exec.signal.aborted
      || result.isError || decision.kind !== 'accept' || 'value' in decision || decision.content) return decision;
    // Evaluate the actual read first so changes made by any tool are visible.
    // An identical result is already in the conversation, even across batches.
    const key = fingerprint([cwd(exec.agent), exec.arguments?.file_path, result.value]);
    const reads = fileReads.get(exec.agent) ?? new Set();
    if (reads.has(key)) return { ...decision, content: [{
      type: 'text',
      text: '这次读取与本轮先前的内容完全一致。请复用会话里已有的文件内容，继续下一项操作。',
    }] };
    reads.add(key);
    if (reads.size > 32) reads.delete(reads.values().next().value);
    fileReads.set(exec.agent, reads);
    return decision;
  });
  ctx.provide('ollamaforgeRepeatGuardReady', {});
}
