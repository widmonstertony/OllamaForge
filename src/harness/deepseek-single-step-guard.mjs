import { createHash, randomUUID } from 'node:crypto';

export const name = 'ollamaforge-single-step-guard';
const watched = new Set(['bash', 'read', 'grep', 'glob']);

// Match the full invocation, including its working directory. Never inspect
// tool output or cache arguments, paths or prompt text in this observer.
function argsFor(exec) {
  if (!watched.has(exec.name)) return null;
  let args = exec.arguments;
  if (typeof args === 'string') {
    try { args = JSON.parse(args); } catch { return null; }
  }
  if (!args || typeof args !== 'object' || Array.isArray(args)) return null;
  return args;
}

function keyFor(exec) {
  const args = argsFor(exec);
  if (!args) return null;
  const fields = Object.keys(args).filter(k => k !== 'description').sort().map(k => [k, args[k]]);
  if (!fields.length) return null;
  return createHash('sha256').update(JSON.stringify([exec.name, fields])).digest('hex');
}

// Default policy only skips a fixed search pipeline ending in a bounded head.
function boundedSearch(exec) {
  if (exec.name !== 'bash') return false;
  const cmd = argsFor(exec)?.command;
  if (typeof cmd !== 'string' || /[\r\n`$]/.test(cmd)) return false;
  const masked = cmd.replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, 'arg');
  if (/['"\\;<>#]/.test(masked)) return false;
  const pipeline = masked.replace(/^\s*cd\s+[^\s&|]+\s*&&\s*/, '').split('|').map(s => s.trim());
  if (!/^head\s+(?:-n\s*|-)\d+$/.test(pipeline.pop())) return false;
  if (/^sort(?:\s+-u)?$/.test(pipeline.at(-1))) pipeline.pop();
  if (/^strings\s+[^\s&]+$/.test(pipeline[0])) pipeline.shift();
  return pipeline.length > 0 && pipeline.every(part =>
    /^(?:grep|rg)\s+[^&]+$/.test(part) && !/--pre\b/.test(part));
}

export function apply(ctx, config = {}) {
  const sessions = new WeakMap();
  const strict = Boolean(config.sessionId && config.limitRepeatedCommands === true);
  const limited = strict || Boolean(config.sessionId && config.limitRepeatedNetwork === true);
  const enabled = agent => agent && (!config.sessionId || agent.session.id === config.sessionId);
  // The loop seeds future calls from the previous header. Undo our own
  // recovery setting on the next ordinary request, including a new turn.
  const sampling = new WeakSet();
  const recoveryModel = 'huihui-qwen3.8-27b-abliterated-mlx-kv4-128k';
  ctx.on('agent/request', async ({agent,turn,step},next) => {
    const proposed = await next();
    if (!strict || !enabled(agent)) return proposed;
    const inherited = sampling.delete(agent);
    if (proposed.model !== recoveryModel) return proposed;
    const state = sessions.get(agent);
    const warm = state?.vary && state.turn === turn && state.step === step;
    if (warm && (proposed.temperature === undefined || (inherited && proposed.temperature === 0.55))) {
      sampling.add(agent);
      return {...proposed,temperature:0.55};
    }
    if (inherited && proposed.temperature === 0.55) {
      const {temperature,...original} = proposed;
      return original;
    }
    return proposed;
  });
  // This extra limit is opt-in for a specific session. Ignore explicit waits
  // and polling commands. Other invocations still only receive reminders.
  const repeatedCommand = exec => {
    if (strict && ['read','glob','grep'].includes(exec.name)) return true;
    if (!limited || exec.name !== 'bash') return false;
    const command = argsFor(exec)?.command;
    if (typeof command !== 'string' || !command.trim()) return false;
    if (/\b(?:sleep|until|while|watch|wait)\b|\/(?:health|status|ready)\b|\b(?:tail|log)\s+-[Ff]\b/.test(command)) return false;
    return strict || /(?:^|[\s;&|])(?:\/usr\/bin\/)?(?:curl|wget)\s/.test(command);
  };
  ctx.on('tools/pre-execute', async (exec, next) => {
    const state = sessions.get(exec.agent);
    if (!state || exec.parent || state.count || state.streak < 3 || !(boundedSearch(exec) || repeatedCommand(exec))
        || keyFor(exec) !== state.previous) return next();
    const decision = await next();
    if (decision.kind !== 'allow') {
      if (strict && decision.kind === 'deny') state.skipped = state.previous;
      return decision;
    }
    state.skipped = state.previous;
    return {kind: 'deny', reason: '本轮已执行过三次相同操作，跳过本次重复调用。请复用已有结果，执行不同的操作，或向用户报告具体阻塞。'};
  });
  ctx.on('tools/result', exec => {
    const agent = exec.agent;
    if (!enabled(agent) || exec.parent) return;
    const state = sessions.get(agent) ?? { count: 0, streak: 0 };
    state.count++;
    state.key = state.count === 1 && !exec.signal?.aborted ? keyFor(exec) : null;
    state.candidate = strict && repeatedCommand(exec);
    state.denials = state.skipped && state.key === state.skipped ? (state.denials ?? 0) + 1 : 0;
    state.skipped = null;
    sessions.set(agent, state);
  });
  // DSH may snapshot tools before pre-step. Limiting the presentation is
  // best effort. The turn boundary below must also work with a copied list.
  ctx.on('system-prompt/assemble', async (_, {agent,signal}, next) => {
    const surface = await next();
    const state = sessions.get(agent);
    if (!limited || !signal || !state || state.denials < 2 || state.count !== 1) return surface;
    const tools = [...surface.tools];
    state.report = {tools,signal};
    return {...surface,tools};
  });
  ctx.on('agent/status', ({agent, status}) => {
    if (status === 'idle') sessions.delete(agent);
  });
  ctx.on('agent/pre-step', async ({agent, step, turn, messages, signal}, next) => {
    const state = sessions.get(agent);
    if (!state) return next();
    const redirected = messages.some(m => !['repeat-tool-reminder', 'time-context', name].includes(m.source?.kind));
    if (step === 1 || redirected || (state.turn !== undefined && state.turn !== turn)
        || state.count !== 1 || !state.key) {
      sessions.delete(agent);
      return next();
    }
    state.streak = state.key === state.previous && state.step + 1 === step ? state.streak + 1 : 1;
    state.previous = state.key;
    state.turn = turn;
    state.step = step;
    state.count = 0;
    const n = state.streak;
    state.vary = state.candidate && n >= 3;
    // A model can emit its report AND another tool call. Never feed that
    // same denial back to the model indefinitely. Leave new input alone.
    if (limited && state.denials >= 3 && n >= 6) {
      sessions.delete(agent);
      return {kind:'reject'};
    }
    const decision = await next();
    const report = state.report;
    delete state.report;
    if (limited && decision.kind === 'enter' && state.denials === 2 && n >= 5) {
      if (report && report.signal === signal && !signal.aborted) report.tools.length = 0;
      const notice = {id:randomUUID(),role:'user',source:{kind:name,form:'notice',summary:'重复已拦截，请汇报阻塞'},
        content:[{type:'text',text:'已连续两次跳过相同调用。本步仅作文字汇报。用中文告诉用户已完成哪些操作，具体卡在哪里，还有哪些没有验证。不要把工具成功当作任务完成。'}]};
      return {...decision,messages:[...decision.messages,notice]};
    }
    // Preserve upstream rejections and never wake a stopped turn.
    if (decision.kind !== 'enter' || (n !== 3 && n !== 5 && (n < 9 || (n - 9) % 8 !== 0))) return decision;
    const text = n === 3
      ? '已连续三步提交完全相同的单条工具调用。请先向用户报告进度，复用已有结果并执行下一项不同的可验证操作。若在等待异步任务，请明确等待条件和截止时间。'
      : '同一工具调用已连续重复 ' + n + ' 次。现在请先用中文说明已完成项和具体阻塞。不要再执行相同调用或仅改变描述。请采用不同途径推进；确需用户决定或无法前进时，明确说明原因后结束本轮。';
    const notice = { id: randomUUID(), role: 'user', source: {kind: name, form: 'notice', summary: '重复工具调用提醒'},
      content: [{type:'text', text}] };
    return {...decision, messages:[...decision.messages, notice]};
  });
}
