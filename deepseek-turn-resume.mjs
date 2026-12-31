import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { isShellLoopWrapUp, requestShellLoopWrapUp } from './deepseek-shell-loop-guard.mjs';
import { atomicWrite } from './src/codex/ollama-chatgpt-hybrid.mjs';
import { monitoredStream, stallPolicy, STALL_CODE, ROUTER_CODE } from './src/harness/deepseek-stall.mjs';
import { agentRoute, localProvider, MLX_KV4_MODEL } from './deepseek-inference-fetch.mjs';

export const name = 'ollamaforge-turn-resume';
export const inject = ['sessionController', 'sessions', 'tools', 'llm', 'agents'];
const validId = /^session-[a-f0-9-]+$/;
const resumeKind = 'ollamaforge-resume';
const stopKind = 'ollamaforge-stop-continuation';
const harmless = new Set(['session/title', 'session/title-llm-request']);
const readOnly = new Set(['read', 'glob', 'grep']);
const fileChanges = new Set(['write', 'edit']);

function argsOf(args) {
  return typeof args === 'string' ? JSON.parse(args) : args;
}

// Compare arguments independent of presentation labels and object key order.
function signature(name, args) {
  const { description, ...input } = argsOf(args);
  return JSON.stringify([name, input], (_, item) =>
    item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item);
}

function fileTarget(args, cwd) {
  const file = argsOf(args)?.file_path;
  if (!file || typeof file !== 'string') return;
  const absolute = path.resolve(cwd, file);
  try { return fs.realpathSync(absolute); } catch { return absolute; }
}

// Fail closed on partial logs, queued input, failed/unknown effects, outstanding
// approvals, background work and any newer decision by the user.
function hasInterruptedTail(events, receipt, allowOpen) {
  // Some Web builds already balance an interrupted log during inspection.
  // The same two closing events must be present after resolving the agent.
  const tail = events.slice(receipt.count).filter(e => !harmless.has(e.type) && e.type !== 'session/end-seed');
  if (!tail.length) return allowOpen;
  return tail.length === 2 && tail[0].type === 'step/end' && tail[0].data.step === receipt.step &&
    tail[0].data.turn === receipt.turn && tail[1].type === 'turn/end' &&
    tail[1].data.turn === receipt.turn && tail[1].data.reason.kind === 'interrupted';
}

export function recoveryPlan(events, receipt) {
  return auditTurn(events, receipt, 0);
}

// The DSH pruner appends a price marker followed by a replacement result.
// Only its content may differ. The original tool call still counts exactly once.
function verifiedPrune(events, marker, replacement) {
  const { shadowedRange, shadowedSeqs } = marker.data;
  const seq = shadowedRange?.start;
  if (!Number.isSafeInteger(seq) || seq < 0 || seq >= marker.seq || shadowedRange.end !== seq ||
      !isDeepStrictEqual(shadowedSeqs, [seq]) || replacement?.type !== 'tool/result' ||
      !isDeepStrictEqual(replacement.sourceEventSeqs, [seq]) ||
      !isDeepStrictEqual(replacement.surfaceOp, { op: 'replace', startSeq: seq, endSeq: seq })) return false;
  const original = events[seq];
  if (original?.type !== 'tool/result' || original.seq !== seq) return false;
  const message = original.data.message;
  if (message?.role !== 'tool' || !message.id || !message.toolCallId || message.source?.kind !== 'tool' ||
      message.source.callId !== message.toolCallId || !Array.isArray(message.content) ||
      !Array.isArray(replacement.data?.message?.content)) return false;
  return isDeepStrictEqual(replacement.data, { ...original.data,
    message: { ...message, content: replacement.data.message.content } });
}

function auditTurn(events, receipt, priorNotices, { allowEarlierToolErrors = false } = {}) {
  if (!receipt || !localProvider(receipt.provider) || !receipt.model ||
      !Number.isSafeInteger(receipt.count) || receipt.count < 1 || events.length < receipt.count) return;
  const prefix = events.length === receipt.count ? events : events.slice(0, receipt.count);
  const start = prefix.findLastIndex(e => e.type === 'turn/start');
  if (start < 0 || prefix[start].data.turn !== receipt.turn) return;
  const turn = prefix.slice(start);
  if (!turn.every((e, i) => e.seq === start + i)) return;
  const latest = turn.findLast(e => e.type === 'step/start');
  if (!latest || latest.data.turn !== receipt.turn || latest.data.step !== receipt.step) return;
  const request = turn.findLast(e => e.type === 'user/message' && e.data.source?.kind === 'user');
  if (!request?.data.source.rpcId || request.data.source.rpcId !== receipt.requestId) return;
  const config = prefix.findLast(e => e.type === 'request/header')?.data.header.config;
  if (config?.provider !== receipt.provider || config.model !== receipt.model) return;
  if (!hasInterruptedTail(events, receipt, true)) return;
  const pending = new Map(), completed = [], jobs = new Set(), approvals = new Set();
  const requested = new Set(), inbox = new Map(), awaitingDelivery = new Set();
  for (let i = 0; i < turn.length; i++) {
    const { type, data, surfaceOp } = turn[i];
    if (type === 'compaction/prune') {
      if (!verifiedPrune(prefix, turn[i], turn[i + 1])) return;
      i++;
      continue;
    }
    if (type === 'llm/retry' && [STALL_CODE, ROUTER_CODE].includes(data.failure?.code)) {
      if (!allowEarlierToolErrors || data.step == null || data.step >= receipt.step - 1) return;
    }
    if (type === 'turn/end' || type === 'model/selection' || type === 'agent-preset/selected') return;
    if (type === 'agent/inbox/spliced') {
      if (typeof data.target === 'string' && Number.isInteger(data.start)) {
        const removedCount = Number.isInteger(data.removedCount) ? data.removedCount : 0;
        const queue = inbox.get(data.target) ?? [];
        const removed = queue.splice(data.start, removedCount, ...(data.inserted ?? []));
        inbox.set(data.target, queue);
        if (data.target === 'next-step' && data.outcome !== 'canceled') {
          for (const msg of removed) {
            if (msg?.source?.kind !== 'user') continue;
            if (!msg.source.rpcId) return;
            awaitingDelivery.add(msg.source.rpcId);
          }
        }
      } else if (data.inserted?.some(m => m.source?.kind === 'user')) {
        return;
      }
    }
    if (type === 'tool/call') {
      if (data.name === 'ask_user_question' || !data.callId || pending.has(data.callId)) return;
      requested.delete(data.callId);
      pending.set(data.callId, data);
    }
    if (type === 'tool/result') {
      const id = data.message.toolCallId;
      if (surfaceOp?.op === 'replace' || !pending.has(id)) return;
      const call = pending.get(id);
      pending.delete(id);
      if (data.message.isError || data.error) {
        if (!allowEarlierToolErrors || call.step >= receipt.step - 1) return;
      } else {
        completed.push(call);
      }
    }
    if (type === 'job/registered') jobs.add(data.jobId);
    if (type === 'job/settled') jobs.delete(data.jobId);
    if (type === 'approval/asked') approvals.add(data.id);
    if (type === 'approval/decided') {
      if (data.outcome !== 'allowed-once' || !approvals.has(data.id)) return;
      approvals.delete(data.id);
    }
    if (type === 'user/message' && data.source?.kind === 'user' && data.source.rpcId) {
      awaitingDelivery.delete(data.source.rpcId);
    }
    if (type === 'user/message' && data.source?.kind === resumeKind) return;
    if (type === 'user/message' && data.source?.kind === stopKind && --priorNotices < 0) return;
    if (data.step === latest.data.step && ['assistant/message', 'tool/call', 'step/end'].includes(type)) return;
    if (type === 'assistant/message') {
      for (const block of data.message.content) if (block.type === 'tool-call') requested.add(block.id);
    }
  }
  const hasQueuedUser = [...inbox.values()].some(queue => queue.some(m => m?.source?.kind === 'user'));
  if (priorNotices || requested.size || pending.size || jobs.size || approvals.size || awaitingDelivery.size || hasQueuedUser) return;
  return completed;
}

// An arbitrary shell/remote action cannot be proved equivalent from its text.
// Once such an effect is recorded, only native file inspection is safe during
// automatic continuation. File edits can continue on different targets.
export function replayGuard(completed, cwd) {
  const seen = new Set(), changed = new Set();
  let opaque = false;
  for (const call of completed) {
    seen.add(signature(call.name, call.arguments));
    if (readOnly.has(call.name)) continue;
    const target = fileChanges.has(call.name) && fileTarget(call.arguments, cwd);
    if (target) changed.add(target);
    else opaque = true;
  }
  return exec => {
    if (seen.has(signature(exec.name, exec.arguments))) return '此操作已完成，请复用原会话中的结果，不要重复执行。';
    if (readOnly.has(exec.name)) return;
    if (opaque) return '中断前已有外部操作完成。仅可检查现有结果，其他操作须等用户确认。';
    if (changed.size) {
      const target = fileChanges.has(exec.name) && fileTarget(exec.arguments, cwd);
      if (!target || changed.has(target)) return '请保留中断前已完成的修改，仅继续处理其他文件。';
    }
  };
}

// A normal stop is usually the right outcome. Require a short, affirmative
// last sentence naming an immediate action, not just a future tense verb.
export function promisesAction(text) {
  const reply = typeof text === 'string' && text.trim();
  if (!reply || reply.length > 420 || /[?？“”"「」『』]|```|(?:^|\n)\s*(?:>|[-*#]|\d+[.)])/.test(reply)) return false;
  if (/如果|如需|若|可以|建议|是否(?:需要|继续|要|同意|确认|允许|执行)|确认后|等你|需要你|请你|授权|批准|稍后|下次|以后|完成|结束|无需|不用|不再|已解决|已修复|已通过|阻塞|无法|示例|例如|总结|全部通过|搞定|已验证|之后再|所有测试通过|明天|将来|另行|可选/.test(reply)) return false;
  if (/\b(?:if|unless|once|after you|when|could|should|would|can|may|might|later|tomorrow|optional|recommend|suggest|example|summary|done|completed?|finished|fixed|passed|resolved|blocked|unable|need your|permission|approval|confirm|waiting|please|all set|successfully|as needed|in the future)\b/i.test(reply)) return false;
  const colon = !reply.includes('\n') && /[：:]$/.test(reply);
  const last = reply.replace(/[.!。！：:]+$/, '').split(/(?:[。！\n]|[.!]\s+)/).at(-1).trim();
  const zhVerbs = '检查|查看|查|看|读取|读|查找|搜索|搜|核对|验证|测试|测|运行|跑|执行|对比|比较|分析|排查|定位|诊断|修复|修|修改|更新|编辑|写入|写|创建|补充|整理|确认|移除|删除|删|恢复|还原|复刻|重装|部署|构建|编译|安装|卸载|启动|重启|拉取|拉|抓取|抓|收集|获取|取|剥离|清理|替换|重签|打包|重试|打补丁|切换|注入|杀掉|轮询|触发|尝试|截图|截屏|刷新|重建|重注册|补上|换成|解码|解密|反汇编|模拟|打印|追踪|跟踪|拦截|监听|导出|提取|解析';
  const zhAction = new RegExp(`^(?:${zhVerbs})(?!了|过|完|好|的|不|到|结果|结论|报告|方案|计划|说明|摘要|汇总|清单|原因|进展|如下).{1,160}$`, 'u');
  const zhDone = /(?:了|过|完毕|如下)$/;
  const zh = /^(?:(?:接下来|下一步|现在|然后|下面)[，, ]*)?(?:让我|我(?:会|将|要|来|接下来|现在|马上|先|再|继续|还要|直接))(?:接下来|现在|马上|立刻|先|再|继续|来|直接|进一步|将继续|帮你|去){0,3}/;
  const zhImmediate = /^(?:(?:接下来|下一步|现在|下面|先|立刻|马上|直接)[，, ]*){1,3}(?:(?:两件事|多件事|几件事|同时|并行|按两步|分两步|开始|去|继续)[，, ：:]*){0,2}(?:[①②③④⑤]\s*)?/;
  const zhPrepositionAction = new RegExp(`^(?:用|把|将|从|在|对|给).{1,80}(?:${zhVerbs})`, 'u');
  const en = /^(?:(?:next|now|then)[, ]+)?(?:let me|i['’]ll|i will|i am going to|i['’]m going to) (?:(?:now|first|also|then|continue to|go ahead and) )?/i;
  if (zh.test(last)) {
    const action = last.replace(zh, '');
    return zhAction.test(action) && !zhDone.test(action);
  }
  if (!reply.includes('\n') && /^(?:接下来|下一步|现在|下面|先|立刻|马上|直接)/.test(last) && !zhDone.test(last)) {
    const action = last.replace(zhImmediate, '');
    if (action && action !== last && (zhAction.test(action) || zhPrepositionAction.test(action))) return true;
  }
  if (en.test(last)) {
    return /^(?:check|inspect|read|look at|search|find|verify|test|run|compare|review|capture|analyze|trace|fix|edit|update|write|create|add|open|examine|remove|restore|deploy|build|install|launch|restart|execute|retry|re-?test|pull|fetch|grab|collect|strip|clean|replace|resign|pack|patch|switch|kill|poll) .{1,180}$/i.test(last.replace(en, ''));
  }
  if (!colon) return false;
  // A single-line reply ending in a dangling colon is a truncated tool-call preamble
  // when its trailing clause names an immediate action rather than a static heading.
  const zhLead = /^(?:(?:第[一二三四五六七八九十\d]+步|下一步|接下来|现在|然后|下面|先|再|继续|立刻|马上|直接|同时|重新|完整|逐个|精确|先试|尝试)[，, ]*){0,3}/;
  const stripped = reply.replace(/（[^）]*）|\([^)]*\)/g, '').replace(/[.!。！：:]+$/, '').split(/(?:[。！\n]|[.!]\s+)/).at(-1).trim();
  const candidates = [last, last.split(/(?:→|——|—)\s*/).at(-1).trim(), stripped, stripped.split(/(?:→|——|—|[，,])\s*/).at(-1).trim()];
  return candidates.some(clause => {
    if (!clause || zhDone.test(clause)) return false;
    const tail = clause.replace(zhLead, '');
    if (zhAction.test(tail) && !zhDone.test(tail)) return true;
    if (zhPrepositionAction.test(tail)) return true;
    return /^(?:(?:re-?)?(?:check|inspect|read|search|find|verify|test|run|compare|review|capture|analyze|trace|fix|edit|update|write|create|add|open|examine|remove|restore|deploy|build|install|launch|restart|execute|retry|pull|fetch|grab|collect|clean|replace|patch|kill|poll)(?:ing)?)\b.{0,180}$/i.test(clause);
  });
}

// A live stop still has the original agent, permissions, tools and cancellation
// signal. Crash recovery has less evidence and keeps its stricter replayGuard.
const limits = { nudges: 3, steps: 64, calls: 128, stalled: 3 };
const shells = new Set(['bash', 'pwsh', 'shell']);

function operationKey(call, cwd) {
  const { name } = call;
  const args = { ...argsOf(call.arguments) };
  if (shells.has(name)) {
    if (typeof args.command !== 'string' || !args.command.trim()) throw Error('Missing command');
    // A different timeout, approval label or spelling of ./out is not
    // permission to append again. Never execute the normalized string.
    const workdir = path.resolve(cwd, args.workdir ?? '.');
    const command = args.command.trim().replace(/\r\n/g, '\n')
      .replace(/(>>?)\s*(?:\.\/)?([^\s;&|<>]+)/g, '$1$2').replace(/;\s*$/, '');
    return signature('shell', { command, workdir });
  }
  if (typeof args.file_path === 'string') args.file_path = fileTarget(args, cwd);
  return signature(name, args);
}

function continuation(receipt, completed, cwd) {
  const seen = new Set(completed.map(call => operationKey(call, cwd)));
  const written = new Set(completed.filter(call => fileChanges.has(call.name)).map(call => fileTarget(call.arguments, cwd)));
  const state = {
    ...receipt, premature: true, nudges: 0, calls: 0, stalled: 0, progress: false,
    guard(exec) {
      if (state.closing || state.calls >= limits.calls) return '续跑已到上限，请直接汇报结果。';
      const args = argsOf(exec.arguments);
      if (exec.signal?.aborted || args?.run_in_background || args?.sandbox_permissions === 'require_escalated') {
        return '自动续跑不启动后台任务或申请额外权限。请说明阻塞原因。';
      }
      const key = operationKey(exec, cwd);
      if (seen.has(key)) return '此操作已完成或已提交，请复用结果，不要重复执行。';
      if (fileChanges.has(exec.name)) {
        const target = fileTarget(args, cwd);
        if (!target) return '缺少可核对的文件路径。';
        if (exec.name === 'write' && written.has(target)) return '此文件已写入，请检查现有内容后按需局部编辑。';
        written.add(target);
      }
      // Reserve synchronously after the normal Harness policy check,
      // before parallel execution. Never retry an ambiguous failed effect.
      seen.add(key);
      state.calls++;
    },
  };
  return state;
}

function prematureStop(events, turn, cwd, current) {
  const end = events.at(-1);
  if (end?.type !== 'step/end' || end.data.turn !== turn) return;
  const step = end.data.step;
  if (current && (current.turn !== turn || current.closing || current.nudges >= limits.nudges ||
      step <= current.lastNotice + 1)) return;
  const index = events.length - 2;
  const event = events[index];
  if (event?.type !== 'assistant/message' || event.data.turn !== turn || event.data.step !== step) return;
  const { message, stream } = event.data;
  const finish = stream?.at(-1)?.chunk;
  if (finish?.type !== 'finish' || finish.reason?.kind !== 'stop' ||
      message.source?.kind !== 'model' || message.source.replayState?.response?.stopReason !== 'stop' ||
      message.content.some(b => !['text', 'reasoning', 'thinking'].includes(b.type))) return;
  const text = message.content.filter(b => b.type === 'text').map(b => b.text).join('\n');
  if (!promisesAction(text)) return;
  const { provider, model } = message.source;
  const history = events.slice(events.findLastIndex(e => e.type === 'turn/start'), index);
  const input = history.findLast(e => e.type === 'user/message' && e.data.source?.kind === 'user')?.data;
  if (history.some(e => e.type === 'job/settled' && e.data.status !== 'completed')) return;
  if (!input?.source.rpcId || history.some(e => e.type === 'user/message' &&
      ['ollamaforge-shell-loop', 'ollamaforge-repeat-guard'].includes(e.data.source?.kind))) return;
  const prompt = input.content?.filter(b => b.type === 'text').map(b => b.text).join('\n');
  if (!prompt || /仅回答|只回答|先别(?:执行|继续|操作|动手|开始|动|改|修改)(?=$|[，,。！；\s])|别执行|不要执行|不要继续|只给|暂停(?!态|状态|点|时|后|的|机制|模式|键|按钮|信号|进程)|等我确认|停止执行|不要操作|只解释|不要动|只读模式|不要修改|\b(?:stop here|do not execute|only explain|wait for me|do not continue|do not modify)\b/i.test(prompt)) return;
  const receipt = { turn, step, count: index, provider, model, requestId: input.source.rpcId };
  if (current && (current.requestId !== receipt.requestId || current.provider !== provider || current.model !== model)) return;
  const completed = auditTurn(events.slice(0, index), receipt, current?.nudges ?? 0, { allowEarlierToolErrors: true });
  if (!completed) return;
  if (step > 1 && (!completed.length || completed.at(-1).step !== step - 1)) return;
  const state = current ?? continuation(receipt, completed, cwd);
  state.nudges++;
  state.lastNotice = step;
  return state;
}

export function apply(ctx) {
  const runtime = fileURLToPath(new URL('./.runtime/deepseek-harness', import.meta.url));
  installResume(ctx, runtime, process.env.OLLAMAFORGE_WEB_RECOVER === '1');
}

export function installResume(ctx, runtime, fromRecovery, policyFor = stallPolicy) {
  const dir = path.join(runtime, 'pending-turns');
  const paused = () => fs.existsSync(path.join(runtime, 'web.paused'));
  const active = new Map(), recovering = new WeakMap();
  const file = id => path.join(dir, id + '.json');
  const clear = id => {
    if (active.delete(id)) fs.rmSync(file(id), { force: true });
  };
  ctx.on('session/event', (session, event) => {
    if (active.has(session.id) && !harmless.has(event.type)) clear(session.id);
    if (event.type === 'turn/end') recovering.delete(session);
    const state = recovering.get(session);
    if (!state?.premature || event.data?.turn !== state.turn || state.closing) return;
    if (event.type === 'tool/result' && !event.data.message?.isError && !event.data.error) state.progress = true;
    if (event.type !== 'step/end') return;
    state.stalled = state.progress ? 0 : state.stalled + 1;
    state.progress = false;
    if (state.stalled >= limits.stalled || state.calls >= limits.calls || event.data.step - state.step >= limits.steps) {
      state.closing = event.data.step;
      requestShellLoopWrapUp(ctx.agents.get(session.id));
    }
  });

  // Native stop boundary, still inside the original turn. No timer,
  // background follow-up, or reopening of previously completed sessions.
  ctx.on('agent/turn-stopping', ({ agent, turn, signal }) => {
    const { session } = agent;
    const route = agentRoute(agent);
    const current = recovering.get(session);
    if (!validId.test(session.id) || !localProvider(route?.provider) || !session.header.cwd ||
        session.header.delegationDepth || session.header.isSeeded || (current && !current.premature) ||
        agent.status !== 'running' || signal.aborted || isShellLoopWrapUp(signal) ||
        agent.inbox.hasPending || paused()) return;
    try {
      const state = prematureStop(session.snapshotEvents(), turn, session.header.cwd, current);
      if (!state || state.model !== route.model || state.provider !== route.provider) return;
      recovering.set(session, state);
      agent.inject({ id: randomUUID(), role: 'user', source: { kind: stopKind, form: 'notice', summary: '检测到模型提前结束，继续原任务' },
        content: [{ type: 'text', text: '上条回复提到了下一步却没有执行。先核对原请求和已有工具结果。若确有未完成的工作，请在原授权范围内调用所需工具，连续完成剩余步骤并验证结果。不要重复已提交的操作，不扩大权限。若已完成、需要用户决定或无法继续，请直接汇报。' }] });
    } catch {
      if (!current) recovering.delete(session);
      ctx.logger?.warn?.('Could not verify early stop. Leaving the turn closed.');
    }
  });

  ctx.on('agent/pre-step', ({ agent, step, turn }, next) => {
    const state = recovering.get(agent.session);
    if (state?.premature && state.turn === turn &&
        (step > state.step + limits.steps + 1 || (state.closing && step > state.closing + 1))) return { kind: 'reject' };
    return next();
  });

  ctx.on('llm/stream', (options, next) => {
    if (options.purpose || !validId.test(options.sessionId)) return next();
    const agent = ctx.agents.get(options.sessionId);
    if (!agent || agent.status !== 'running') return next();
    const session = agent.session;
    const policy = () => {
      let tokens;
      try { tokens = ctx.get('tokenMeter')?.measure(session)?.totalTokens; }
      catch { /* Unknown input sizes get the longer prefill budget. */ }
      return policyFor(tokens, options.model === MLX_KV4_MODEL);
    };
    const recovery = recovering.get(session);
    if (recovery) {
      if (options.provider !== recovery.provider || options.model !== recovery.model) throw Error('Recovery model changed.');
      return monitoredStream(next, options.signal, policy(), () => false);
    }
    if (!localProvider(options.provider) || session.header.delegationDepth || session.header.isSeeded) return next();
    return (async function* () {
      // Only a model request with its complete input and previous results
      // durably stored may survive an unexpected Web process exit.
      await ctx.sessions.flush(session);
      const signal = options.signal;
      signal.throwIfAborted();
      const events = session.snapshotEvents();
      const step = events.findLast(e => e.type === 'step/start')?.data;
      const requestId = events.findLast(e => e.type === 'user/message' && e.data.source?.kind === 'user')?.data.source.rpcId;
      const receipt = { id: session.id, turn: step?.turn, step: step?.step, count: events.length,
        provider: options.provider, model: options.model, requestId };
      const completed = recoveryPlan(events, receipt);
      if (paused() || agent.inbox.hasPending || !completed) {
        yield* monitoredStream(next, signal, policy(), () => false);
        return;
      }
      const disarm = () => { if (active.get(session.id) === receipt) clear(session.id); };
      try { atomicWrite(file(session.id), JSON.stringify(receipt)); }
      catch {
        ctx.logger?.warn?.('Could not save a continuation receipt. Leaving this request unarmed.');
        yield* monitoredStream(next, signal, policy(), () => false);
        return;
      }
      active.set(session.id, receipt);
      signal.addEventListener('abort', disarm, { once: true });
      try {
        yield* monitoredStream(next, signal, policy(), () => {
          if (paused() || agent.inbox.hasPending || active.get(session.id) !== receipt || signal.aborted) return false;
          const guard = replayGuard(completed, session.header.cwd);
          recovering.set(session, { ...receipt, guard });
          return true;
        });
      }
      finally {
        signal.removeEventListener('abort', disarm);
        disarm();
      }
    })();
  });

  ctx.tools.guard(exec => {
    const recovery = recovering.get(exec.agent?.session);
    if (!recovery) return;
    try { return recovery.guard(exec); }
    catch { return '无法确认操作是否重复，自动续跑已阻止此操作。'; }
  });

  async function resume(receipt) {
    if (paused()) return;
    const { id } = receipt;
    const { meta, events } = await ctx.sessionController.inspect(id);
    if (meta.id !== id || meta.isSeeded || meta.delegationDepth || !meta.cwd) return;
    const completed = recoveryPlan(events, receipt);
    if (!completed) return;
    const guard = replayGuard(completed, meta.cwd);
    const { agent } = await ctx.sessionController.resolveAgent(id);
    if (!agent || agent.status !== 'idle' || agent.inbox.hasPending || paused()) return;
    if (!hasInterruptedTail(agent.session.snapshotEvents(), receipt, false)) return;
    recovering.set(agent.session, { ...receipt, guard });
    agent.followup({ id: randomUUID(), role: 'user', source: { kind: resumeKind, form: 'notice', summary: '服务异常恢复，接续未完成的任务' },
      content: [{ type: 'text', text: '服务异常退出后已恢复。请在原任务范围内从最后一个已保存的步骤继续，复用已有工具结果，不得重做已完成的操作。若已完成请直接汇报。若有不确定的外部操作，请停止并说明需要用户确认的部分。' }] });
    await ctx.sessions.flush(agent.session);
    ctx.logger?.info?.('Resumed one interrupted local Web turn.');
  }

  // Consume before dispatch. A second crash cannot submit this continuation again.
  const candidates = [];
  if (fs.existsSync(dir)) for (const entry of fs.readdirSync(dir)) {
    if (!/^session-[a-f0-9-]+\.json$/.test(entry)) continue;
    const target = path.join(dir, entry);
    try {
      const bytes = fs.readFileSync(target, 'utf8');
      fs.unlinkSync(target);
      if (!fromRecovery || paused()) continue;
      const receipt = JSON.parse(bytes);
      if (entry === receipt.id + '.json') candidates.push(receipt);
    } catch { ctx.logger?.warn?.('Discarded invalid recovery receipt.'); }
  }
  ctx.provide('ollamaforgeTurnResumeReady', true);
  if (candidates.length) {
    const ready = ctx.get('loader')?.await();
    return Promise.resolve(ready).then(async () => {
      for (const receipt of candidates) {
        try { await resume(receipt); }
        catch (error) { ctx.logger?.warn?.('Skipped local turn recovery: ' + error.name); }
      }
    }).catch(() => ctx.logger?.warn?.('Web startup failed; no automatic continuation.'));
  }
}
