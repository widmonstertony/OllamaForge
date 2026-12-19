import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { mock } from 'node:test';
import {
  localCompactionPolicy,
  compactionFirstTokenMs,
  hardCapacityTokens,
  backoffStepTokens,
  CompactionBackoff,
  createGuardedEngine,
  rewriteCompactionTree,
  isRetryableSummaryError,
  buildTranscriptPrompt,
  buildExtractiveSummary,
  shouldAutoContinueAssistant,
  latestTurnAssistantEvent,
} from './deepseek-compaction.mjs';
import { preserveHarnessWork } from './deepseek-recovery.mjs';
import { apply as verifyMigration, completedSessionSnapshot } from './deepseek-migrate-session.mjs';
import { resolveProjectWorkspace } from './deepseek-harness.mjs';

for (const window of [8192, 32768, 65536, 131072]) {
  const policy = localCompactionPolicy(window), output = Math.min(8192, window / 4);
  const threshold = Math.floor(Math.min(window * policy.thresholdRatio, window - output - policy.headroomTokens));
  const hard = hardCapacityTokens(window, output);
  const step = backoffStepTokens(window, output);
  assert.ok(threshold > (window - output) * policy.retainRatio);
  assert.equal(policy.maxTokens, policy.headroomTokens);
  assert.ok(policy.maxTokens <= 8192);
  assert.equal(policy.compactionRetries, 0);
  if (window >= 32768) {
    assert.ok(threshold + step < hard, `Window ${window} must leave room to retry before hard limit.`);
  }
}
assert.equal(localCompactionPolicy(131072).headroomTokens, 8192);
assert.equal(localCompactionPolicy(131072).maxTokens, 8192);
assert.equal(localCompactionPolicy(65536).maxTokens, 4096);
assert.equal(Math.floor(131072 * localCompactionPolicy(131072).thresholdRatio), 104857);
assert.throws(() => localCompactionPolicy(100));

const migrationLog = zstdCompressSync(Buffer.from([
  { type: 'session', version: 4, id: 'session-fixture', cwd: '/old/project' },
  { type: 'turn/start', seq: 0, data: { turn: 1 } },
  { type: 'turn/end', seq: 1, data: { turn: 1 } },
].map(row => JSON.stringify(row)).join('\n')));
assert.equal(completedSessionSnapshot(migrationLog, 'session-fixture').events.length, 2);
assert.throws(() => completedSessionSnapshot(migrationLog, 'wrong-session'), /identity/);

const nested = { id: 'preset-standard', config: { id: 'standard', plugins: [{ id: 'tool-pwsh', name: 'keep-shell' },
  { id: 'compaction', isolate: { compaction: true }, config: [{ id: 'compaction-basic', name: 'old-engine' }, { id: 'pruner', name: 'keep-pruner' }] }] } };
const fixedPreset = rewriteCompactionTree(nested, { name: 'bounded-engine', config: { maxTokens: 8192 } });
assert.equal(fixedPreset.config.plugins[1].config[0].name, 'bounded-engine');
assert.equal(fixedPreset.config.plugins[1].config[0].config.maxTokens, 8192);
assert.deepEqual(fixedPreset.config.plugins[0], nested.config.plugins[0]);
assert.deepEqual(fixedPreset.config.plugins[1].config[1], nested.config.plugins[1].config[1]);
assert.equal(nested.config.plugins[1].config[0].name, 'old-engine', 'Do not mutate the original preset.');

const cloudPolicy = { provider: 'cloud', model: 'unrelated', maxTokens: 4096 };
const merged = rewriteCompactionTree({ id: 'compaction-basic', config: { retainRatio: 0.25, modelPolicies: [cloudPolicy] } },
  { config: { modelPolicies: [{ provider: 'ollamaforge-local', model: 'local', maxTokens: 8192 }] } });
assert.equal(merged.config.retainRatio, 0.25);
assert.deepEqual(merged.config.modelPolicies[0], cloudPolicy);

// Backoff: suppress 30 tiny-step retries, retry after substantial growth, allow one final
// retry upon reaching hard capacity, stop only after a failure at hard capacity, and clear on idle.
let calls = 0, tokens = 106000;
class FailingSummary {
  async compactIfNeeded() { calls++; throw new Error('summary is not smaller than the shadowed content'); }
  async compactNow() { return { shadowedSeqs: [1] }; }
}
const state = new CompactionBackoff();
const Guarded = createGuardedEngine(FailingSummary, async () => ({ tokens, window: 131072, output: 8192 }), state, () => ({ totalTokens: tokens }));
const guarded = new Guarded(), agent = { session: {} };
await assert.rejects(() => guarded.compactIfNeeded(agent, 'pressure'), /not smaller/);
for (let step = 0; step < 30; step++) { tokens += 32; assert.equal(await guarded.compactIfNeeded(agent, 'pressure'), null); }
assert.equal(calls, 1, 'A failed summary must not become 30 more model requests.');
tokens = 110000;
await assert.rejects(() => guarded.compactIfNeeded(agent, 'pressure'));
assert.equal(calls, 2, 'Retry after substantial new history before hitting hard capacity.');
// Jumping to hard capacity after a pre-hard failure gets one last-chance attempt.
tokens = 121000;
assert.equal(state.decision(agent.session, tokens, 131072, 8192), 'attempt');
await assert.rejects(() => guarded.compactIfNeeded(agent, 'pressure'));
assert.equal(calls, 3, 'Hard capacity gets one last-chance reduction attempt.');
assert.equal(state.decision(agent.session, 121000, 131072, 8192), 'stop', 'Refuse repeated compaction after failing at hard capacity.');
// Overflow recovery remains available and bounded.
await assert.rejects(() => guarded.compactIfNeeded(agent, 'context-overflow'));
assert.equal(calls, 4, 'The separate, bounded upstream overflow recovery is retained.');
// Manual compaction success clears backoff so the session is never permanently bricked.
await guarded.compactNow(agent);
assert.equal(state.decision(agent.session, 121000, 131072, 8192), 'attempt');
assert.equal(state.decision({}, tokens, 131072, 8192), 'attempt', 'No state leaks to another session.');

const selection = { provider: 'ollamaforge-local', model: 'test-local' };
const owner = { session: { requestHeader: () => ({ config: selection }) } };
const input = { messages: [
  { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Keep the existing project' }] },
  { role: 'assistant', content: [{ type: 'reasoning', text: 'hidden reasoning' }, { type: 'tool-call', name: 'write' }] },
  { role: 'tool', content: [{ type: 'image', data: 'image bytes' }, { type: 'text', text: 'Saved file A' }] },
] };
let summaryCalls = 0, failure = Object.assign(new Error('truncated'), { code: 'MAX_TOKENS' });
class TruncatedSummary {
  async summarize() { summaryCalls++; throw failure; }
}
const Summarizer = createGuardedEngine(TruncatedSummary, async () => ({ tokens, window: 131072, output: 8192 }));
const summarizer = new Summarizer();
for (const size of [112000, 126000]) {
  tokens = size;
  const checkpoint = await summarizer.summarize(input, owner);
  assert.match(checkpoint.summary[0].text, /Keep the existing project/);
  assert.match(checkpoint.summary[0].text, /tool call write/);
  assert.match(checkpoint.summary[0].text, /Saved file A/);
  assert.doesNotMatch(checkpoint.summary[0].text, /hidden reasoning|image bytes/);
  assert.equal(checkpoint.llmStreamCall, undefined);
}
assert.equal(summaryCalls, 1, 'At the hard limit no second summary request is made.');
await assert.rejects(() => summarizer.summarize(input, owner, AbortSignal.abort()), { name: 'AbortError' });
tokens = 112000;
failure = new Error('connection refused');
await assert.rejects(() => summarizer.summarize(input, owner), /connection refused/);
selection.provider = 'cloud';
failure = Object.assign(new Error('truncated'), { code: 'MAX_TOKENS' });
await assert.rejects(() => summarizer.summarize(input, owner), /truncated/);
// Three-tier local summarization fallback tests.
assert.equal(isRetryableSummaryError(new Error('summarization produced no text summary content')), true);
assert.equal(isRetryableSummaryError(Object.assign(new Error('truncated'), { code: 'MAX_TOKENS' })), true);
assert.equal(isRetryableSummaryError(Object.assign(new Error('Request timed out'), { code: 'TIMEOUT' })), false);

const largeMessages = [
  { role: 'system', content: [{ type: 'text', text: 'System prompt' }] },
  { role: 'user', source: { kind: 'time-context' }, content: [{ type: 'text', text: 'Time sampled while preparing turn 1, step 1' }] },
  { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Fix WatchOS compaction failure and keep sessions alive.' }] },
  { role: 'assistant', content: [
    { type: 'reasoning', text: 'Secret internal reasoning '.repeat(80) },
    { type: 'tool-call', name: 'edit', arguments: JSON.stringify({ path: '/repo/deepseek-compaction.mjs' }) },
    { type: 'tool-call', name: 'bash', arguments: JSON.stringify({ command: 'node test-deepseek-recovery.mjs' }) },
  ] },
  { role: 'tool', isError: true, content: [{ type: 'text', text: 'Error: summarization produced no text summary content\n' + 'x'.repeat(1200) }] },
  { role: 'assistant', content: [{ type: 'text', text: 'Updated compaction policy and added fallback tiers.' }] },
];
const transcriptPrompt = buildTranscriptPrompt(largeMessages, 20000);
assert.ok(!transcriptPrompt.includes('Secret internal reasoning'), 'Tier 2 strips historical reasoning blocks.');
assert.ok(!transcriptPrompt.includes('Time sampled while preparing'), 'Tier 2 drops synthetic time notices.');
assert.ok(transcriptPrompt.includes('Fix WatchOS compaction failure'), 'Tier 2 preserves real user requests.');
assert.ok(transcriptPrompt.includes('/repo/deepseek-compaction.mjs'), 'Tier 2 preserves tool calls.');

const extractiveText = buildExtractiveSummary(largeMessages);
assert.ok(extractiveText && extractiveText.includes('Fix WatchOS compaction failure'));
assert.ok(extractiveText.includes('/repo/deepseek-compaction.mjs'));
assert.ok(extractiveText.includes('node test-deepseek-recovery.mjs'));
assert.ok(!extractiveText.includes('Time sampled while preparing'));
const noVisibleReply = buildExtractiveSummary(largeMessages.slice(0, -1));
assert.ok(noVisibleReply);
assert.doesNotMatch(noVisibleReply, /Secret internal reasoning/);
assert.equal(buildExtractiveSummary([{ role: 'user', content: [{ type: 'text', text: 'tiny' }] }]), null);

let primaryMode = 'empty-text';
let tier2Calls = 0, tier3Calls = 0;
class StubEngine {
  async compactIfNeeded(agent, trigger, signal) {
    return this.summarize({ messages: largeMessages }, agent, signal);
  }
  async compactNow(agent, signal) {
    return this.summarize({ messages: largeMessages }, agent, signal);
  }
  async summarize(_input, _agent, signal) {
    if (primaryMode === 'empty-text') throw new Error('summarization produced no text summary content');
    if (primaryMode === 'timeout') throw Object.assign(new Error('Request timed out'), { code: 'TIMEOUT' });
    if (primaryMode === 'wait') await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    return { summary: [{ type: 'text', text: 'primary summary' }], provider: 'ollamaforge-local', model: 'local' };
  }
}
let fallbackTokens = 108000;
const fallbackBackoff = new CompactionBackoff();
const FallbackGuarded = createGuardedEngine(
  StubEngine,
  async () => ({ tokens: fallbackTokens, window: 131072, output: 8192 }),
  fallbackBackoff,
  () => ({ totalTokens: fallbackTokens }),
  {
    timeoutMs: 25,
    summarizeTranscript: async (_input, _agent, _signal, _state, route) => {
      tier2Calls++;
      if (tier2Calls === 1) return { summary: [{ type: 'text', text: 'tier2 summary' }], provider: route.provider, model: route.model };
      throw new Error('fallback summarization produced no usable text summary content');
    },
    extractive: (input, route) => {
      tier3Calls++;
      const text = buildExtractiveSummary(input.messages);
      return text ? { summary: [{ type: 'text', text }], provider: route.provider, model: route.model } : null;
    },
  },
);
const fg = new FallbackGuarded();
const localAgent = { options: { provider: 'ollamaforge-local', model: 'huihui-qwen3.8-27b-abliterated-mlx-128k:latest' }, session: {} };
// Empty text on Tier 1 -> Tier 2 succeeds.
const r1 = await fg.compactIfNeeded(localAgent, 'pressure');
assert.equal(r1.summary[0].text, 'tier2 summary');
assert.equal(tier2Calls, 1);
assert.equal(tier3Calls, 0);
// Empty text on Tier 1 AND Tier 2 fails -> Tier 3 extractive checkpoint saves the session.
const r2 = await fg.compactIfNeeded(localAgent, 'pressure');
assert.ok(r2.summary[0].text.includes('## Primary Request and Intent'));
assert.equal(tier2Calls, 2);
assert.equal(tier3Calls, 1);
// Timeout below hard limit -> defers without firing Tier 2 or Tier 3.
primaryMode = 'timeout';
fallbackTokens = 108000;
await assert.rejects(() => fg.compactIfNeeded(localAgent, 'pressure'), /timed out/);
assert.equal(tier2Calls, 2, 'Timeout must not trigger a second slow LLM request.');
assert.equal(tier3Calls, 1, 'Timeout below hard limit defers before extractive fallback.');
// At the hard limit use a checkpoint immediately, without another model request.
fallbackTokens = 121500;
const r3 = await fg.compactIfNeeded(localAgent, 'pressure');
assert.ok(r3.summary[0].text.includes('## Primary Request and Intent'));
assert.equal(tier2Calls, 2);
assert.equal(tier3Calls, 2);
assert.equal(fallbackBackoff.decision(localAgent.session, fallbackTokens, 131072, 8192), 'attempt', 'Successful fallback clears backoff.');
// A manual summary may use the model, but must still honor the stall deadline.
primaryMode = 'wait';
const keepAlive = setTimeout(() => {}, 1000);
let r4;
try { r4 = await fg.compactNow(localAgent); }
finally { clearTimeout(keepAlive); }
assert.ok(r4.summary[0].text.includes('## Primary Request and Intent'));
assert.equal(tier2Calls, 2);
assert.equal(tier3Calls, 3);
// Aborted signal never falls back.
const controller = new AbortController();
controller.abort();
primaryMode = 'timeout';
await assert.rejects(() => fg.compactIfNeeded(localAgent, 'pressure', controller.signal), { name: 'AbortError' });
assert.equal(tier3Calls, 3);
// Cloud provider bypasses local fallback.
const cloudAgent = { options: { provider: 'deepseek', model: 'deepseek-chat' }, session: {} };
primaryMode = 'empty-text';
await assert.rejects(() => fg.summarize({ messages: largeMessages }, cloudAgent), /no text summary content/);

// Replay long prefill, streaming, stalls and cancellation using virtual time.
assert.equal(compactionFirstTokenMs(8192), 180000);
assert.equal(compactionFirstTokenMs(105000), 380000);
assert.equal(compactionFirstTokenMs(262144), 420000);
mock.timers.enable({ apis: ['setTimeout'] });
try {
  const tick = ms => mock.timers.tick(ms);
  const session = {};
  const actor = { options: localAgent.options, session };
  const history = new CompactionBackoff();
  let size = 105000, full = 0, short = 0, scenario;
  class TimedBase extends StubEngine {
    async summarize(_input, _agent, signal) {
      full++;
      const stream = Timed.observeStream({ purpose: 'compaction', signal }, () => scenario(signal));
      for await (const _chunk of stream) signal.throwIfAborted();
      signal.throwIfAborted();
      return { summary: 'complete' };
    }
  }
  const Timed = createGuardedEngine(TimedBase,
    async () => ({ tokens: size, window: 131072, output: 16384 }), history,
    () => ({ totalTokens: size }), {
      summarizeTranscript: async () => { short++; return { summary: 'short' }; },
    });
  const timed = new Timed();
  const attempt = signal => timed.compactIfNeeded(actor, 'pressure', signal);
  const passthrough = {};
  assert.equal(Timed.observeStream({ purpose: 'compaction' }, () => passthrough), passthrough);
  scenario = async function* (signal) {
    tick(240000);
    assert.equal(signal.aborted, false);
    yield { type: 'reasoning-delta' };
    tick(150000);
    yield { type: 'text-delta' };
    tick(140000);
  };
  assert.equal((await attempt()).summary, 'complete', 'A progressing summary can take over three minutes.');
  scenario = async function* () { yield { type: 'usage' }; tick(380001); };
  await assert.rejects(attempt(), { name: 'TimeoutError' });
  assert.equal(short, 0, 'No second request immediately after a stall.');
  size += 100;
  assert.equal(await attempt(), null);
  size += 4000;
  assert.equal((await attempt()).summary, 'short');
  assert.equal(full, 2, 'After backoff the next attempt skips the expensive full prefix.');
  assert.equal(history.preferShortSummary(session, size), false);
  scenario = async function* () { yield { type: 'text-delta' }; tick(180001); };
  await assert.rejects(attempt(), { name: 'TimeoutError' });
  history.clear(session);
  scenario = async function* () {
    for (let i = 0; i < 7; i++) { tick(100000); yield { type: 'text-delta' }; }
  };
  await assert.rejects(attempt(), { name: 'TimeoutError' }, 'Progress cannot extend the overall deadline.');
  history.clear(session);
  const stop = new AbortController();
  scenario = async function* () { yield { type: 'text-delta' }; stop.abort(); };
  await assert.rejects(attempt(stop.signal), { name: 'AbortError' });
  assert.equal(history.decision(session, size, 131072, 16384), 'attempt');
  assert.equal(short, 1);
} finally { mock.timers.reset(); }

// Auto-continue detection for truncated / reasoning-only local turns.
assert.equal(shouldAutoContinueAssistant({
  type: 'assistant/message',
  data: { usage: { outputTokens: 8192 }, message: { content: [{ type: 'reasoning', text: 'cut off mid thought' }] } },
}, 8192), 'reasoning-only');
assert.equal(shouldAutoContinueAssistant({
  type: 'assistant/message',
  data: { usage: { outputTokens: 8192 }, message: { content: [{ type: 'reasoning', text: 'thought' }, { type: 'text', text: 'partial' }] } },
}, 8192), 'max-tokens');
assert.equal(shouldAutoContinueAssistant({
  type: 'assistant/message',
  data: { usage: { outputTokens: 1200 }, message: { content: [{ type: 'reasoning', text: 'thought' }, { type: 'text', text: 'all done' }] } },
}, 8192), null);
assert.equal(shouldAutoContinueAssistant({
  type: 'assistant/message',
  data: { usage: { outputTokens: 8192 }, message: { content: [{ type: 'reasoning', text: 'thought' }, { type: 'tool-call', name: 'bash', arguments: '{}' }] } },
}, 8192), null);
const mockLog = [
  { type: 'turn/start', data: { turn: 3 } },
  { type: 'assistant/message', data: { turn: 3, message: { content: [{ type: 'reasoning', text: 'old' }] } } },
  { type: 'turn/start', data: { turn: 4 } },
  { type: 'assistant/message', data: { turn: 4, message: { content: [{ type: 'reasoning', text: 'latest' }] } } },
  { type: 'step/end', data: { turn: 4 } },
];
const mockSession = { seq: mockLog.length, eventAt: idx => mockLog[idx] };
assert.equal(latestTurnAssistantEvent(mockSession, 4)?.data.message.content[0].text, 'latest');
assert.equal(latestTurnAssistantEvent(mockSession, 5), null);

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'of-recovery-'));
try {
  const requestFile = path.join(root, 'migration.json'), receiptFile = path.join(root, 'receipt.json');
  const directory = fs.realpathSync(root);
  const request = { sourceId: 'session-aa', targetId: 'session-bb', directory, receiptFile };
  fs.writeFileSync(requestFile, JSON.stringify(request));
  const header = { id: request.targetId, cwd: directory, parentSession: request.sourceId, isSeeded: true };
  let revision = '1', reads = 0, ready = 0;
  const ctx = { sessionPersistence: { stat: async () => ({ header, revision }) },
    sessionController: { inspect: async () => { reads++; return { meta: header, inheritedEventCount: 440 }; } },
    provide: () => { ready++; } };
  await verifyMigration(ctx, { requestFile });
  await verifyMigration(ctx, { requestFile });
  assert.equal(reads, 1, 'An unchanged migrated chat must not replay its history at every launch.');
  revision = '2';
  await verifyMigration(ctx, { requestFile });
  assert.equal(reads, 2, 'A changed session needs a fresh inspection.');
  header.parentSession = 'session-cc';
  await assert.rejects(() => verifyMigration(ctx, { requestFile }), /another operation/);
  assert.equal(ready, 3);
  const source = path.join(root, '旧项目'), target = path.join(root, 'new project');
  fs.mkdirSync(source); fs.mkdirSync(path.join(source, '__pycache__'));
  const runtime = path.join(root, 'runtime'); fs.mkdirSync(runtime); fs.mkdirSync(path.join(runtime, 'live-test'));
  assert.equal(resolveProjectWorkspace(source, runtime), fs.realpathSync(source));
  assert.throws(() => resolveProjectWorkspace(runtime, runtime), /real project/);
  assert.throws(() => resolveProjectWorkspace(path.join(runtime, 'live-test'), runtime), /real project/);
  fs.writeFileSync(path.join(source, 'progress.txt'), 'Retained progress 用户数据');
  const sessionFile = path.join(root, 'session.zstd');
  const log = zstdCompressSync(Buffer.from(JSON.stringify({ type: 'session', data: { id: 'same-session' } }) + '\n'));
  fs.writeFileSync(sessionFile, log);
  const receipt = preserveHarnessWork({ sessionFile, sourceDirectory: source, targetDirectory: target, backupDirectory: path.join(root, 'backup') });
  assert.equal(receipt.files.length, 1);
  assert.deepEqual(fs.readFileSync(path.join(target, 'progress.txt')), fs.readFileSync(path.join(source, 'progress.txt')));
  assert.deepEqual(fs.readFileSync(path.join(root, 'backup', 'session.v4.jsonl.zstd')), log);
  fs.writeFileSync(path.join(target, 'progress.txt'), 'Existing unrelated changes');
  assert.throws(() => preserveHarnessWork({ sessionFile, sourceDirectory: source, targetDirectory: target, backupDirectory: path.join(root, 'rejected') }), /overwrite/);
  assert.ok(!fs.existsSync(path.join(root, 'rejected')), 'Conflict is rejected before any writes.');
  assert.equal(fs.readFileSync(path.join(target, 'progress.txt'), 'utf8'), 'Existing unrelated changes');
} finally {
  if (!path.resolve(root).startsWith(path.resolve(os.tmpdir()) + path.sep) || !path.basename(root).startsWith('of-recovery-')) throw new Error('Invalid test cleanup target.');
  fs.rmSync(root, { recursive: true, force: true });
}
console.log('PASS: 128K/64K/32K compaction budgets; backoff retry & hard-limit recovery; 3-tier local summarization fallback; session/files preserved.');
