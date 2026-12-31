import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { installResume, recoveryPlan, replayGuard, promisesAction } from '../deepseek-turn-resume.mjs';
import { monitoredFetch, STALL_CODE } from '../src/harness/deepseek-stall.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-resume-'));
const id = 'session-1234-abcd';
const route = { provider: 'ollamaforge-local', model: 'local-test' };
const requestId = 'web-request';
const events = [];
function append(type, data) { events.push({ type, data, seq: events.length }); }
append('turn/start', { turn: 1 });
append('step/start', { turn: 1, step: 1 });
append('user/message', { source: { kind: 'user', rpcId: requestId } });
append('request/header', { header: { config: route } });
append('assistant/message', { step: 1, message: { content: [{ type: 'tool-call', id: 'one' }] } });
const call = { name: 'bash', step: 1, callId: 'one', arguments: '{"command":"echo x >> out"}' };
append('tool/call', call);
append('tool/result', { message: { toolCallId: 'one', isError: false } });
append('step/end', { turn: 1, step: 1 });
append('step/start', { turn: 1, step: 2 });
const receipt = { ...route, requestId, id, turn: 1, step: 2, count: events.length };
const completed = recoveryPlan(events, receipt);
assert.deepEqual(completed, [call]);
// DSH 0.3 can prune an older turn between two steps of the current turn.
function withPrune(previousTurn) {
  const log = structuredClone(events);
  const original = { type: 'tool/result', surfaceOp: 'append', data: {
    turn: previousTurn ? 0 : 1, step: 1, message: { id: 'message', role: 'tool', isError: false,
      source: { kind: 'tool', callId: 'one' }, toolCallId: 'one', content: [{ type: 'text', text: 'old output' }] },
  } };
  const seq = previousTurn ? 0 : 6;
  if (previousTurn) log.unshift(original);
  else log[seq] = original;
  const replacement = structuredClone(original);
  replacement.data.message.content[0].text = 'short';
  replacement.sourceEventSeqs = [seq];
  replacement.surfaceOp = { op: 'replace', startSeq: seq, endSeq: seq };
  log.splice(-1, 0, { type: 'compaction/prune', data: { shadowedSeqs: [seq],
    shadowedRange: { start: seq, end: seq }, shadowedTokenCount: 5000 } }, replacement);
  log.forEach((e, i) => { e.seq = i; });
  return log;
}
const planFor = log => recoveryPlan(log, { ...receipt, count: log.length });
assert.deepEqual(planFor(withPrune(true)), completed);
assert.deepEqual(planFor(withPrune(false)), completed);
for (const corrupt of [
  log => { log.at(-2).sourceEventSeqs = [1]; },
  log => { log.at(-2).data.message.toolCallId = 'other'; },
  log => { log.at(-2).data.message.isError = true; },
  log => { log.at(-2).data.step++; },
  log => { log.at(-2).surfaceOp.endSeq++; },
  log => { log.at(-3).data.shadowedSeqs = [1]; },
  log => { log.at(-3).type = 'other'; },
  log => { log.at(-2).type = 'other'; },
  log => { log[6].data.message.isError = true; },
]) {
  const log = withPrune(false);
  corrupt(log);
  assert.equal(planFor(log), undefined);
}
const closed = kind => [...events,
  { type: 'step/end', seq: events.length, data: { turn: 1, step: 2 } },
  { type: 'turn/end', seq: events.length + 1, data: { turn: 1, reason: { kind } } }];
assert.deepEqual(recoveryPlan(closed('interrupted'), receipt), completed);
for (const kind of ['completed', 'error', 'aborted', 'blocked']) assert.equal(recoveryPlan(closed(kind), receipt), undefined);
for (const patch of [{ provider: 'cloud' }, { model: 'other' }, { requestId: 'old' }, { step: 1 }, { turn: 2 }]) {
  assert.equal(recoveryPlan(events, { ...receipt, ...patch }), undefined);
}
for (const [type, data] of [
  ['llm/retry', { failure: { code: 'OLLAMAFORGE_STALL' } }],
  ['llm/retry', { failure: { code: 'OLLAMAFORGE_ROUTER_RECOVERED' } }],
  ['approval/asked', { id: 'waiting' }], ['job/registered', { jobId: 'active' }],
  ['agent/inbox/spliced', { inserted: [{ source: { kind: 'user' } }] }],
  ['tool/call', { callId: 'other', name: 'write', step: 1 }],
  ['tool/result', { message: { toolCallId: 'one', isError: true } }],
  ['user/message', { source: { kind: 'ollamaforge-resume' } }],
]) {
  const changed = events.with(6, { type, data, seq: 6 });
  assert.equal(recoveryPlan(changed, receipt), undefined);
  const added = [...events, { type, data, seq: events.length }];
  assert.equal(recoveryPlan(added, { ...receipt, count: added.length }), undefined);
}
const guard = replayGuard(completed, dir);
assert.match(guard({ name: 'bash', arguments: { description: 'different label', command: 'echo x >> out' } }), /已完成/);
assert.ok(guard({ name: 'bash', arguments: { command: 'echo x >> ./out' } }));
assert.ok(guard({ name: 'write', arguments: { file_path: 'out' } }));
assert.equal(guard({ name: 'read', arguments: { file_path: 'out' } }), undefined);
const edited = replayGuard([{ name: 'write', arguments: { file_path: 'a' } }], dir);
assert.ok(edited({ name: 'edit', arguments: { file_path: './a' } }));
assert.equal(edited({ name: 'write', arguments: { file_path: 'b' } }), undefined);

try {
  await checkPrematureStop();
  const queue = path.join(dir, 'pending-turns');
  const file = path.join(queue, id + '.json');
  const session = { id, header: {}, snapshotEvents: () => events };
  const hooks = {};
  const followups = [];
  const agent = { status: 'running', inbox: {}, session, followup: message => followups.push(message) };
  const ctx = {
    on: (key, listener) => { hooks[key] = listener; },
    tools: { guard() {} }, agents: { get: () => agent }, sessions: { flush: async () => true },
    sessionController: {
      inspect: async () => ({ meta: { id, cwd: dir }, events: closed('interrupted') }),
      resolveAgent: async () => ({ agent }),
    },
    provide() {}, get() {},
  };
  await installResume(ctx, dir, false);
  const abort = new AbortController();
  const request = { sessionId: id, ...route, signal: abort.signal };
  const stream = hooks['llm/stream'](request, async function* () { yield 1; });
  await stream.next();
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), receipt);
  abort.abort();
  assert.equal(fs.existsSync(file), false, 'Stop clears eligibility even before turn/end flushes.');
  await stream.return();
  // Exercise the real stall timer with a silent transport after a previous-turn prune.
  const pruned = withPrune(true);
  session.snapshotEvents = () => pruned;
  session.header.cwd = dir;
  let checkTool;
  ctx.tools.guard = fn => { checkTool = fn; };
  await installResume(ctx, dir, false, () => ({ firstMs: 20, idleMs: 20, graceMs: 10 }));
  const stalled = async () => {
    const signal = new AbortController().signal;
    const attempt = hooks['llm/stream']({ ...request, signal }, async function* () {
      await monitoredFetch((_, options) => new Promise((resolve, reject) => {
        options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
      }), 'fixture', { signal });
    });
    const [end] = await Array.fromAsync(attempt);
    return end.reason.failure.code;
  };
  const hold = setTimeout(() => {}, 2000);
  try {
    assert.equal(await stalled(), STALL_CODE);
    assert.match(checkTool({ agent, ...call }), /已完成/);
    assert.equal(await stalled(), 'OLLAMAFORGE_STALL_STOPPED');
    assert.equal(fs.existsSync(file), false);
  } finally { clearTimeout(hold); }
  console.log('PASS: A verified pruned result permits one stalled inference retry without replaying the completed tool.');
  const seed = () => fs.writeFileSync(file, JSON.stringify(receipt));
  agent.status = 'idle';
  session.snapshotEvents = () => [...closed('interrupted'), { type: 'session/end-seed' }];
  seed();
  await installResume(ctx, dir, false);
  assert.equal(fs.existsSync(file), false);
  seed();
  fs.writeFileSync(path.join(dir, 'web.paused'), '');
  await installResume(ctx, dir, true);
  fs.unlinkSync(path.join(dir, 'web.paused'));
  assert.equal(followups.length, 0);
  seed();
  await installResume(ctx, dir, true);
  await installResume(ctx, dir, true);
  assert.equal(followups.length, 1);
  assert.equal(followups[0].source.kind, 'ollamaforge-resume');
  assert.equal(fs.existsSync(file), false);
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
console.log('PASS: Local Web continuation, single-use receipts, replay protection, uncertain effects and manual stops.');

async function checkPrematureStop() {
  for (const text of [
    '找到了两个文件。接下来我会检查输出文件。', '我继续读取第二份报告。', '让我核对实际结果。',
    'The first file exists. Let me inspect the second file.', 'Next, I’ll verify the output.',
    '黑屏 + Oct 能玩 = 启动早期挂死。查 memnop 钩子与 Oct 版差异：',
    '执行：完整恢复 Oct 可玩配方（c8 原始 main + 原版 magicx + Oct diag）：',
    'main 字节与 Oct 一致仍被踢 → 逐个剥离非 Oct 组件。第一步移除 memnop26（新 shim，可能 v17 钩子干扰游戏启动）：',
    '手表从设备列表里消失了。检查后台安装进程并排查连接：',
    '查 `BQCore.m` 差异：', 'frida-server 在设备上！检查是否运行：',
    'Checking the logs:', 'Fixing the packer:',
    '收到，先检查环境与 Mach-O 布局：',
    '模拟器已能跑到 poison 跳转。现在两件事并行：① 用 fixups 里 qword2 编码的文件偏移直接解码 3 个加密串；② 反汇编 0x2517cc 之后看 LC_SEGMENT_64 命中后比对的字段。',
  ]) assert(promisesAction(text), text);
  for (const text of [
    '全部完成。接下来我会检查其他内容。', '我检查了输出文件。', '我先检查了报告。', '我验证过了。',
    '我会检查文件，可以吗？', '如果你需要，我会检查文件。', '接下来建议检查日志。',
    '需要你确认后我再继续。', '例如：我会检查输出文件。', '“我会检查文件。”', '我会继续。',
    'Done. Let me check the logs.', 'Let me know if you need help.', 'I can check the output.',
    'Would you like me to continue?', 'I will check this later.', 'All tests passed. I will check the logs.',
    'Here is an example.\n> Let me check the file.', 'I checked the file.', 'I will check it if requested.',
    '原因如下：', '状态说明：', '检查结果：', '排查结论：', '排查已完成：', '是否需要我检查输出文件：',
    '检查输出文件。\n补充说明：', '```bash\ncheck logs\n```',
  ]) assert(!promisesAction(text), text);

  const build = (change = () => {}) => {
    const log = structuredClone(events);
    log[2].data.content = [{ type: 'text', text: '检查输出文件。' }];
    log.push({ seq: log.length, type: 'assistant/message', data: {
      turn: 1, step: 2, message: { content: [{ type: 'text', text: '接下来我会检查输出文件。' }],
        source: { kind: 'model', ...route, replayState: { response: { stopReason: 'stop' } } } },
      stream: [{ type: 'chunk', chunk: { type: 'finish', reason: { kind: 'stop' } } }],
    } });
    log.push({ seq: log.length, type: 'step/end', data: { turn: 1, step: 2 } });
    const session = { id, header: { cwd: dir }, snapshotEvents: () => log };
    const notices = [], hooks = {};
    const agent = { session, status: 'running', options: { ...route }, inbox: {}, inject: msg => notices.push(msg) };
    const cancel = new AbortController();
    change(log, agent, cancel);
    let guard;
    installResume({ on: (key, fn) => { hooks[key] = fn; }, provide() {},
      tools: { guard(fn) { guard = fn; } }, agents: { get: () => agent } }, dir, false);
    const stop = () => hooks['agent/turn-stopping']({ agent, turn: 1, signal: cancel.signal });
    stop();
    return { notices, stop, log, emit: (type, data) => hooks['session/event'](session, { type, data }), run: (name, args) => guard({ agent, name, arguments: args }),
      step: step => hooks['agent/pre-step']({ agent, turn: 1, step }, () => ({ kind: 'enter' })) };
  };
  for (const change of [
    (_, agent) => { agent.inbox.hasPending = true; },
    (_, agent) => { agent.session.header.delegationDepth = 1; },
    (_, agent) => { agent.options.provider = 'openai'; },
    (_, agent) => { agent.options.model = 'different'; },
    (_, agent, cancel) => cancel.abort(),
    log => { log[2].data.content[0].text = '只回答，不要执行。'; },
    log => { log[2].data.content[0].text = '先暂停一下。'; },
    log => { log[2].data.content[0].text = '先别执行。'; },
    log => { log[6].data.message.isError = true; },
    log => { log.at(-2).data.message.source.replayState.response.stopReason = 'length'; },
    log => { log.at(-2).data.stream[0].chunk.reason.kind = 'max-tokens'; },
    log => { log.at(-2).data.message.content.push({ type: 'tool-call', id: 'two' }); },
    log => { log.at(-2).data.message.content[0].text = '检查完成。'; },
    log => { log.splice(4, 3); log.forEach((e, i) => { e.seq = i; }); },
    log => { log[7] = { type: 'job/registered', seq: 7, data: { jobId: 'running' } }; },
    log => { log[7] = { type: 'approval/asked', seq: 7, data: { id: 'pending' } }; },
    log => { log[7] = { type: 'user/message', seq: 7, data: { source: { kind: 'ollamaforge-stop-continuation' } } }; },
  ]) assert.equal(build(change).notices.length, 0, String(change));
  const state = build();
  state.stop();
  assert.equal(state.notices.length, 1);
  assert.equal(state.notices[0].source.kind, 'ollamaforge-stop-continuation');
  assert.equal(state.run('read', { file_path: 'out' }), undefined);
  assert.equal(state.run('read', { file_path: 'other' }), undefined);
  assert.equal(state.run('bash', { command: 'echo y >> out' }), undefined);
  assert.match(state.run('bash', { command: 'echo y >> ./out', description: 'retry', timeoutMs: 300 }), /已完成/);
  assert.equal(state.run('write', { file_path: 'copy.txt', content: 'xy' }), undefined);
  assert(state.run('write', { file_path: './copy.txt', content: 'different' }));
  assert.equal(state.run('edit', { file_path: './copy.txt', old_string: 'x', new_string: 'z' }), undefined);
  assert.equal(state.run('pwsh', { command: 'Get-ChildItem' }), undefined);
  assert.equal(state.run('list_pages', { start: 0, limit: 2 }), undefined);
  assert(state.run('list_pages', { limit: 2, start: 0 }));
  assert(state.run('bash', { command: 'long task', run_in_background: true }));
  assert(state.run('bash', { command: 'echo x', sandbox_permissions: 'require_escalated' }));
  assert.equal(state.step(5).kind, 'enter');
  assert.equal(state.step(68).kind, 'reject');
  assert.match(build().run('bash', { command: 'echo x >> out' }), /已完成/);
  assert(build().run('bash', { command: 'echo x >> ./out' }));
  const loop = build();
  for (let step = 3; step <= 5; step++) {
    loop.emit('tool/result', { turn: 1, step, message: { isError: true } });
    loop.emit('step/end', { turn: 1, step });
  }
  assert(loop.run('bash', { command: 'echo unexpected' }));
  assert.equal(loop.step(7).kind, 'reject');
  const budget = build();
  for (let i = 0; i < 128; i++) assert.equal(budget.run('read', { file_path: 'file-' + i }), undefined);
  assert(budget.run('bash', { command: 'echo excess' }));
  const more = build();
  const append = (type, data) => more.log.push({ seq: more.log.length, type, data });
  for (let step = 3; step <= 7; step += 2) {
    append('step/start', { turn: 1, step });
    append('user/message', { source: { kind: 'ollamaforge-stop-continuation' } });
    append('assistant/message', { step, message: { content: [{ type: 'tool-call', id: String(step) }] } });
    append('tool/call', { name: 'read', arguments: { file_path: 'file-' + step }, step, callId: String(step) });
    append('tool/result', { step, message: { toolCallId: String(step), isError: false } });
    append('step/end', { turn: 1, step });
    append('step/start', { turn: 1, step: step + 1 });
    append('assistant/message', { ...more.log[9].data, step: step + 1 });
    append('step/end', { turn: 1, step: step + 1 });
    more.stop();
    assert.equal(more.notices.length, Math.min(3, (step + 1) / 2));
  }
  // A later Web restart cannot consume a live stop notice as a new receipt.
  const prefix = more.log.slice(0, -2);
  assert.equal(recoveryPlan(prefix, { ...receipt, count: prefix.length, step: 8 }), undefined);
  const readFirst = log => {
    Object.assign(log[5].data, { name: 'read', arguments: { file_path: 'input.txt' } });
    log[2].data.content[0].text = '读取 input.txt，创建 output.txt';
  };
  assert(build(readFirst).run('read', { file_path: './input.txt' }));
  assert.equal(build(readFirst).run('write', { file_path: 'output.txt' }), undefined);
  assert.equal(build(readFirst).run('bash', { command: 'echo test' }), undefined);

  // A premature one-sentence stop on step 1 (before any tool has run) still resumes once,
  // refuses to loop on step 2 if no tool ran, and resumes again only after real tool progress.
  const step1Log = [
    { seq: 0, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, type: 'step/start', data: { turn: 1, step: 1 } },
    { seq: 2, type: 'user/message', data: { source: { kind: 'user', rpcId: requestId }, content: [{ type: 'text', text: '黑屏了，查原因' }] } },
    { seq: 3, type: 'request/header', data: { header: { config: route } } },
    { seq: 4, type: 'assistant/message', data: {
      turn: 1, step: 1, message: { content: [{ type: 'text', text: '黑屏 + Oct 能玩 = 启动早期挂死。查 memnop 钩子与 Oct 版差异：' }],
        source: { kind: 'model', ...route, replayState: { response: { stopReason: 'stop' } } } },
      stream: [{ type: 'chunk', chunk: { type: 'finish', reason: { kind: 'stop' } } }],
    } },
    { seq: 5, type: 'step/end', data: { turn: 1, step: 1 } },
  ];
  const step1Session = { id, header: { cwd: dir }, snapshotEvents: () => step1Log };
  const step1Notices = [], step1Hooks = {};
  const step1Agent = { session: step1Session, status: 'running', options: { ...route }, inbox: {}, inject: msg => step1Notices.push(msg) };
  let step1Guard;
  installResume({ on: (key, fn) => { step1Hooks[key] = fn; }, provide() {},
    tools: { guard(fn) { step1Guard = fn; } }, agents: { get: () => step1Agent } }, dir, false);
  const step1Stop = () => step1Hooks['agent/turn-stopping']({ agent: step1Agent, turn: 1, signal: new AbortController().signal });
  step1Stop();
  assert.equal(step1Notices.length, 1);
  // Fruitless step 2 without a tool call must NOT loop.
  const step1NoProgress = structuredClone(step1Log);
  step1NoProgress.push(
    { seq: 6, type: 'step/start', data: { turn: 1, step: 2 } },
    { seq: 7, type: 'user/message', data: { source: { kind: 'ollamaforge-stop-continuation' } } },
    { seq: 8, type: 'assistant/message', data: { ...step1Log[4].data, step: 2 } },
    { seq: 9, type: 'step/end', data: { turn: 1, step: 2 } },
  );
  step1Session.snapshotEvents = () => step1NoProgress;
  step1Stop();
  assert.equal(step1Notices.length, 1);
  // Real tool progress on step 2 permits a second continuation on step 3 and deduplicates step 2's call.
  step1Session.snapshotEvents = () => step1Log;
  assert.equal(step1Guard({ agent: step1Agent, name: 'read', arguments: { file_path: 'memnop.c' } }), undefined);
  step1Log.push(
    { seq: 6, type: 'step/start', data: { turn: 1, step: 2 } },
    { seq: 7, type: 'user/message', data: { source: { kind: 'ollamaforge-stop-continuation' } } },
    { seq: 8, type: 'assistant/message', data: { turn: 1, step: 2, message: { content: [{ type: 'tool-call', id: 's2' }] } } },
    { seq: 9, type: 'tool/call', data: { name: 'read', arguments: { file_path: 'memnop.c' }, step: 2, callId: 's2' } },
    { seq: 10, type: 'tool/result', data: { step: 2, message: { toolCallId: 's2', isError: false } } },
    { seq: 11, type: 'step/end', data: { turn: 1, step: 2 } },
    { seq: 12, type: 'step/start', data: { turn: 1, step: 3 } },
    { seq: 13, type: 'assistant/message', data: {
      turn: 1, step: 3, message: { content: [{ type: 'text', text: '执行：完整恢复 Oct 可玩配方（c8 原始 main + 原版 magicx + Oct diag）：' }],
        source: { kind: 'model', ...route, replayState: { response: { stopReason: 'stop' } } } },
      stream: [{ type: 'chunk', chunk: { type: 'finish', reason: { kind: 'stop' } } }],
    } },
    { seq: 14, type: 'step/end', data: { turn: 1, step: 3 } },
  );
  step1Stop();
  assert.equal(step1Notices.length, 2);
  assert.match(step1Guard({ agent: step1Agent, name: 'read', arguments: { file_path: './memnop.c' } }), /已完成/);

  // Real-world regressions:
  // 1) Consumed mid-turn user steer + technical term "暂停态" still auto-continues when model drops tool call.
  const steered = build(log => {
    const steerId = 'steer-req-2';
    const steerMsg = { source: { kind: 'user', rpcId: steerId }, content: [{ type: 'text', text: '按两步做：先用 Unicorn 打印路径，再在 spawn 暂停态检查映射时机。' }] };
    const insertAt = log.length - 2; // right after step 2 start, before assistant/message
    log.splice(insertAt, 0,
      { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, inserted: [steerMsg] } },
      { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 1, outcome: 'canceled', inserted: [] } },
      { type: 'agent/inbox/spliced', data: { target: 'next-step', start: 0, inserted: [steerMsg] } },
      { type: 'agent/inbox/spliced', data: { target: 'next-step', start: 0, removedCount: 1, inserted: [] } },
      { type: 'user/message', data: steerMsg },
    );
    log.forEach((e, i) => { e.seq = i; });
  });
  assert.equal(steered.notices.length, 1, 'Consumed mid-turn steer + technical "暂停态" must still auto-continue.');
  // An unconsumed user steer sitting in inbox must still block auto-continuation.
  const unconsumedSteer = build(log => {
    const steerMsg = { source: { kind: 'user', rpcId: 'queued-only' }, content: [{ type: 'text', text: '新指令' }] };
    log.splice(log.length - 2, 0, { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, inserted: [steerMsg] } });
    log.forEach((e, i) => { e.seq = i; });
  });
  assert.equal(unconsumedSteer.notices.length, 0, 'Queued unconsumed user steer must not be bypassed.');

  // 2) Resolved historical tool error on an earlier step (< step - 1) + "先别猜..." still auto-continues.
  const historicalErrLog = [
    { seq: 0, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, type: 'step/start', data: { turn: 1, step: 1 } },
    { seq: 2, type: 'user/message', data: { source: { kind: 'user', rpcId: requestId }, content: [{ type: 'text', text: '先别猜黑名单，继续解码字符串。' }] } },
    { seq: 3, type: 'request/header', data: { header: { config: route } } },
    { seq: 4, type: 'assistant/message', data: { turn: 1, step: 1, message: { content: [{ type: 'tool-call', id: 'c1' }] } } },
    { seq: 5, type: 'tool/call', data: { name: 'edit', step: 1, callId: 'c1', arguments: '{"file_path":"a.py"}' } },
    { seq: 6, type: 'tool/result', data: { step: 1, message: { toolCallId: 'c1', isError: true } } },
    { seq: 7, type: 'step/end', data: { turn: 1, step: 1 } },
    { seq: 8, type: 'step/start', data: { turn: 1, step: 2 } },
    { seq: 9, type: 'assistant/message', data: { turn: 1, step: 2, message: { content: [{ type: 'tool-call', id: 'c2' }] } } },
    { seq: 10, type: 'tool/call', data: { name: 'read', step: 2, callId: 'c2', arguments: '{"file_path":"a.py"}' } },
    { seq: 11, type: 'tool/result', data: { step: 2, message: { toolCallId: 'c2', isError: false } } },
    { seq: 12, type: 'step/end', data: { turn: 1, step: 2 } },
    { seq: 13, type: 'step/start', data: { turn: 1, step: 3 } },
    { seq: 14, type: 'assistant/message', data: {
      turn: 1, step: 3, message: { content: [{ type: 'text', text: '模拟器已能跑到 poison 跳转。现在两件事并行：① 用 fixups 直接解码 3 个加密串；② 反汇编 0x2517cc 之后看比对字段。' }],
        source: { kind: 'model', ...route, replayState: { response: { stopReason: 'stop' } } } },
      stream: [{ type: 'chunk', chunk: { type: 'finish', reason: { kind: 'stop' } } }],
    } },
    { seq: 15, type: 'step/end', data: { turn: 1, step: 3 } },
  ];
  const histNotices = [], histHooks = {};
  const histSession = { id, header: { cwd: dir }, snapshotEvents: () => historicalErrLog };
  const histAgent = { session: histSession, status: 'running', options: { ...route }, inbox: {}, inject: msg => histNotices.push(msg) };
  installResume({ on: (k, f) => { histHooks[k] = f; }, provide() {}, tools: { guard() {} }, agents: { get: () => histAgent } }, dir, false);
  histHooks['agent/turn-stopping']({ agent: histAgent, turn: 1, signal: new AbortController().signal });
  assert.equal(histNotices.length, 1, 'Resolved earlier tool error + "先别猜..." must still auto-continue.');
  assert.equal(recoveryPlan(historicalErrLog.slice(0, 14), { ...route, requestId, id, turn: 1, step: 3, count: 14 }), undefined, 'Crash recovery still stays strict on historical tool errors.');

  console.log('PASS: Local stop intent, multi-step tools, cancellation, deduplication, bounded progress and loop limits.');
}
