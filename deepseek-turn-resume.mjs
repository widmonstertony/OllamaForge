import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { atomicWrite } from './ollama-chatgpt-hybrid.mjs';
import { monitoredStream, stallPolicy, STALL_CODE, ROUTER_CODE } from './deepseek-stall.mjs';
import { localProvider, MLX_KV4_MODEL } from './deepseek-inference-fetch.mjs';

export const name = 'ollamaforge-turn-resume';
export const inject = ['sessionController', 'sessions', 'tools', 'llm', 'agents'];
const validId = /^session-[a-f0-9-]+$/;
const resumeKind = 'ollamaforge-resume';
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
  const requested = new Set();
  for (const { type, data } of turn) {
    if (type === 'llm/retry' && [STALL_CODE, ROUTER_CODE].includes(data.failure?.code)) return;
    if (type === 'turn/end' || type === 'model/selection' || type === 'agent-preset/selected') return;
    if (type === 'agent/inbox/spliced' && data.inserted?.some(m => m.source?.kind === 'user')) return;
    if (type === 'tool/call') {
      if (data.name === 'ask_user_question' || !data.callId || pending.has(data.callId)) return;
      requested.delete(data.callId);
      pending.set(data.callId, data);
    }
    if (type === 'tool/result') {
      const id = data.message.toolCallId;
      if (!pending.has(id) || data.message.isError || data.error) return;
      completed.push(pending.get(id));
      pending.delete(id);
    }
    if (type === 'job/registered') jobs.add(data.jobId);
    if (type === 'job/settled') jobs.delete(data.jobId);
    if (type === 'approval/asked') approvals.add(data.id);
    if (type === 'approval/decided') {
      if (data.outcome !== 'allowed-once' || !approvals.has(data.id)) return;
      approvals.delete(data.id);
    }
    if (type === 'user/message' && data.source?.kind === resumeKind) return;
    if (data.step === latest.data.step && ['assistant/message', 'tool/call', 'step/end'].includes(type)) return;
    if (type === 'assistant/message') {
      for (const block of data.message.content) if (block.type === 'tool-call') requested.add(block.id);
    }
  }
  if (requested.size || pending.size || jobs.size || approvals.size) return;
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

export function apply(ctx) {
  const runtime = fileURLToPath(new URL('./.runtime/deepseek-harness/', import.meta.url));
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
