import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { installResume, recoveryPlan, replayGuard, promisesAction } from './deepseek-turn-resume.mjs';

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
  ]) assert(promisesAction(text), text);
  for (const text of [
    '全部完成。接下来我会检查其他内容。', '我检查了输出文件。', '我先检查了报告。', '我验证过了。',
    '我会检查文件，可以吗？', '如果你需要，我会检查文件。', '接下来建议检查日志。',
    '需要你确认后我再继续。', '例如：我会检查输出文件。', '“我会检查文件。”', '我会继续。',
    'Done. Let me check the logs.', 'Let me know if you need help.', 'I can check the output.',
    'Would you like me to continue?', 'I will check this later.', 'All tests passed. I will check the logs.',
    'Here is an example.\n> Let me check the file.', 'I checked the file.', 'I will check it if requested.',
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
  console.log('PASS: Local stop intent, multi-step tools, cancellation, deduplication, bounded progress and loop limits.');
}
