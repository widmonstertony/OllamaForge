import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { installResume, recoveryPlan, replayGuard } from './deepseek-turn-resume.mjs';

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
