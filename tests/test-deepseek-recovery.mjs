import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runInNewContext } from 'node:vm';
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
  normalizeRecoverableMaxTokens,
} from '../deepseek-compaction.mjs';
import { preserveHarnessWork } from '../src/harness/deepseek-recovery.mjs';
import { apply as verifyMigration, completedSessionSnapshot } from '../src/harness/deepseek-migrate-session.mjs';
import { resolveProjectWorkspace } from '../deepseek-harness.mjs';
import { INFERENCE_TIMEOUT_MS, MLX_KV4_MODEL, localInferenceFetch } from '../deepseek-inference-fetch.mjs';

let progress;
runInNewContext(fs.readFileSync(new URL('../deepseek-progress/client.js', import.meta.url), 'utf8'), {
  window: { __ModuleLoader__: { load(bundle) { progress = bundle.factory(() => ({})); } } },
});
const progressEventSource = {};
const composerSession = { running: true };
progress.apply({
  sessions: { binding: () => ({ eventSource: progressEventSource, session: {} }) },
  slots: {
    inject: (_slot, register) => register(),
    register(entry) {
      const injected = entry.inject('session-progress-test');
      assert.equal(injected.progressFeed, progressEventSource);
      assert.equal({ session: composerSession, ...injected }.session, composerSession);
    },
  },
});
const makeEntry = (type, data, time) => ({ event: { type, data, time } });
const at = 100_000;
const turn = 19;
const buildFailure = 'Example.swift:145:108: error: cannot find CinemaTheme in scope\n** BUILD FAILED **';
const events = [
  makeEntry('turn/start', { turn }, at),
  makeEntry('step/start', { turn, step: 243 }, at + 1000),
  makeEntry('tool/call', { turn, callId: 'build', name: 'bash', arguments: JSON.stringify({ command: 'xcodebuild -destination generic/platform=iOS' }) }, at + 2000),
  makeEntry('tool/result', { turn, message: { toolCallId: 'build', isError: false, content: [{ type: 'text', text: buildFailure }] } }, at + 3000),
  makeEntry('tool/call', { turn, callId: 'edit', name: 'edit', arguments: JSON.stringify({ file_path: '/private/project/BadNewsView.swift' }) }, at + 4000),
  makeEntry('tool/result', { turn, message: { toolCallId: 'edit', isError: false, content: [] } }, at + 5000),
  makeEntry('tool/result', { turn, message: { toolCallId: 'build', isError: false, content: [] } }, at + 6000),
  makeEntry('step/start', { turn, step: 245 }, at + 7000),
];
const progressView = (items, running = true, now = at + 110_000) => progress.progressLines(progress.summarizeProgress(items), running, now).join('\n');
const staleView = progressView(events);
assert.match(progressView([...events, makeEntry('user/message', {source:{kind:'ollamaforge-resume'}}, at + 9000)]), /异常恢复后自动续跑/);
assert.doesNotMatch(staleView, /自动续跑|推理停滞/);
const retryEvent = code => makeEntry('llm/retry', {turn, failure: {code}}, at + 109_000);
assert.match(progressView([...events, retryEvent('OLLAMAFORGE_STALL')]), /推理停滞.*原步骤/);
assert.match(progressView([...events, retryEvent('OLLAMAFORGE_ROUTER_RECOVERED')]), /本地路由已恢复.*原步骤/);
assert.doesNotMatch(progressView([...events, retryEvent('TIMEOUT')]), /推理停滞|路由已恢复/);
assert.match(staleView, /等待模型输出.*第 245 步/);
assert.match(staleView, /没收到新的进度/);
assert.match(staleView, /编辑文件 · BadNewsView\.swift/);
assert.match(staleView, /iPhone 编译失败 · cannot find CinemaTheme in scope/);
assert.match(staleView, /已完成 2 次工具调用/);
assert.doesNotMatch(staleView, /\/private\/project/);
assert.match(progressView([...events, makeEntry('assistant/live-chunk', {turn, step: 245}, at + 109_000)]), /正在接收模型输出/);
assert.match(progressView([...events, makeEntry('compaction/start', {turn}, at + 109_000)]), /正在整理对话上下文/);
const compacting = [...events, makeEntry('compaction/start', { turn, compactionId: 'a' }, at + 10_000)];
assert.match(progressView(compacting), /不逐条显示摘要输出/);
assert.doesNotMatch(progressView(compacting), /没收到新的进度|已完成上下文/);
assert.match(progressView(compacting, true, at + 611_000), /超过 10 分钟/);
const saved = [...compacting, makeEntry('compaction/summary', {
  compactionId: 'a', usage: { outputTokens: 4773 }, summary: [{ text: 'private' }],
}, at + 258_000)];
const nextStep = [...saved, makeEntry('compaction/end', { turn, compactionId: 'a' }, at + 258_000),
  makeEntry('step/start', { turn, step: 246 }, at + 258_000)];
const afterSummary = progressView(nextStep, true, at + 259_000);
assert.match(afterSummary, /第 246 步/);
assert.match(afterSummary, /整理已完成，耗时 4 分 8 秒，输出 4773 token/);
assert.doesNotMatch(afterSummary, /private|没收到新的进度|正在整理/);
assert.match(progressView(nextStep, true, at + 350_000), /没收到新的进度/);
const failed = progressView([...saved, makeEntry('compaction/end', {
  turn, compactionId: 'a', error: { message: 'private' },
}, at + 258_000)], true, at + 259_000);
assert.match(failed, /整理未成功/);
assert.doesNotMatch(failed, /4773|private/);
assert.doesNotMatch(progressView([...compacting, makeEntry('turn/end', {
  turn, reason: { kind: 'aborted' },
}, at + 110_000)], false), /无需重复|整理已完成/);
assert.match(progressView([...events, makeEntry('turn/end', {turn, reason:{kind:'error', error:{message:'Request timed out'}}}, at + 109_000)], false), /本轮失败\nRequest timed out/);
assert.match(progressView([...events, makeEntry('turn/end', {turn, reason:{kind:'completed'}}, at + 109_000)], false), /本轮尚无文字结论/);
assert.doesNotMatch(progressView([...events, makeEntry('turn/start', {turn:20}, at + 109_000)]), /编译失败|BadNewsView/);
console.log('PASS: Harness progress distinguishes a quiet model step from editing, compiling, failed builds, and a finished turn without a reply.');

const fetchCalls = [];
class RecordedAgent {
  constructor(options) { this.options = options; }
}
const nativeFetch = (...args) => fetchCalls.push(['default', ...args]);
const transport = { Agent: RecordedAgent, fetch: (...args) => fetchCalls.push(['undici', ...args]) };
const inferenceFetch = localInferenceFetch({ baseURL: 'http://127.0.0.1:3081/v1', model: 'other' }, transport, nativeFetch);
const init = { method: 'POST', signal: new AbortController().signal, body: '{"stream":true}' };
for (const route of ['chat/completions', 'responses']) {
  inferenceFetch(new URL(`http://127.0.0.1:3081/v1/${route}`), init);
  const [transport, , request] = fetchCalls.at(-1);
  assert.equal(transport, 'undici');
  assert.equal(request.signal, init.signal);
  assert.equal(request.body, init.body);
  assert.ok(request.dispatcher.options.headersTimeout >= INFERENCE_TIMEOUT_MS);
  assert.ok(request.dispatcher.options.bodyTimeout >= INFERENCE_TIMEOUT_MS);
}
for (const url of ['http://127.0.0.1:3080/v1/chat/completions', 'https://api.openai.com/v1/chat/completions', 'http://127.0.0.1:3081/health']) {
  inferenceFetch(url, init);
  assert.deepEqual(fetchCalls.at(-1), ['default', url, init]);
}
const mlx = { baseURL: 'http://127.0.0.1:3081/v1', model: 'qwen4-35b-a3b-4bit-abliterated', contextWindow: 131072 };
const mlxFetch = localInferenceFetch(mlx, transport, nativeFetch);
const mlxURL = `${mlx.baseURL}/chat/completions`;
const mlxBody = { model: mlx.model, stream: true, messages: [{ role: 'user', content: 'fixture' }] };
mlxFetch(mlxURL, { ...init, body: JSON.stringify(mlxBody) });
assert.deepEqual(JSON.parse(fetchCalls.at(-1)[2].body), {
  ...mlxBody, context_management: [{ type: 'compaction', compact_threshold: 131072 }],
});
const explicit = JSON.stringify({ ...mlxBody, context_management: [] });
mlxFetch(mlxURL, { ...init, body: explicit });
assert.equal(fetchCalls.at(-1)[2].body, explicit);
const alternateFetch = localInferenceFetch({ ...mlx, additionalModels: [{ baseURL: 'http://127.0.0.1:3091/v1' }] }, transport, nativeFetch);
alternateFetch('http://127.0.0.1:3091/v1/chat/completions', init);
assert.equal(fetchCalls.at(-1)[0], 'undici');
assert.equal(fetchCalls.at(-1)[2].body, init.body);
const kv4Fetch = localInferenceFetch({ ...mlx, additionalModels: [{ model: MLX_KV4_MODEL, baseURL: 'http://127.0.0.1:3091/v1' }] }, transport, nativeFetch);
kv4Fetch('http://127.0.0.1:3091/v1/chat/completions', init);
assert.equal(fetchCalls.at(-1)[2].dispatcher.options.bodyTimeout, 90_000);
assert.ok(fetchCalls.at(-1)[2].dispatcher.options.headersTimeout >= INFERENCE_TIMEOUT_MS);
kv4Fetch(mlxURL, { ...init, body: explicit });
assert.ok(fetchCalls.at(-1)[2].dispatcher.options.bodyTimeout >= INFERENCE_TIMEOUT_MS);
console.log('PASS: only local model requests use the matching Undici transport and extended deadlines.');

for (const window of [8192, 32768, 65536, 131072]) {
  const policy = localCompactionPolicy(window), output = Math.min(8192, window / 4);
  const threshold = Math.floor(Math.min(window * policy.thresholdRatio, window - output - policy.headroomTokens));
  const hard = hardCapacityTokens(window, output);
  const step = backoffStepTokens(window, output);
  assert.ok(threshold > (window - output) * policy.retainRatio);
  assert.equal(policy.maxTokens, policy.headroomTokens);
  assert.ok(policy.maxTokens <= 8192);
  assert.equal(policy.maxOverflowRetries, 1);
  assert.equal('compactionRetries' in policy, false);
  if (window >= 32768) {
    assert.ok(threshold + step < hard, `Window ${window} must leave room to retry before hard limit.`);
  }
}
assert.equal(localCompactionPolicy(131072).headroomTokens, 8192);
assert.equal(localCompactionPolicy(131072).maxTokens, 8192);
assert.equal(localCompactionPolicy(65536).maxTokens, 4096);
assert.equal(Math.floor(131072 * localCompactionPolicy(131072).thresholdRatio), 104857);
assert.equal(hardCapacityTokens(131072, 24576), 120832, 'High turn maxTokens must not push compaction hard limit below the 80% trigger.');
assert.ok(Math.floor(131072 * localCompactionPolicy(131072).thresholdRatio) + backoffStepTokens(131072, 24576) < hardCapacityTokens(131072, 24576));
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
for (const [size, code] of [[112000, 'MAX_TOKENS'], [126000, 'MAX_TOKENS'], [112000, 'TIMEOUT']]) {
  failure.code = code;
  tokens = size;
  const checkpoint = await summarizer.summarize(input, owner);
  assert.match(checkpoint.summary[0].text, /Keep the existing project/);
  assert.match(checkpoint.summary[0].text, /tool call write/);
  assert.match(checkpoint.summary[0].text, /Saved file A/);
  assert.doesNotMatch(checkpoint.summary[0].text, /hidden reasoning|image bytes/);
  assert.equal(checkpoint.llmStreamCall, undefined);
}
assert.equal(summaryCalls, 2, 'At the hard limit no model request is made, and transport timeouts fall back to a checkpoint.');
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
    { type: 'tool-call', name: 'bash', arguments: JSON.stringify({ command: 'node tests/test-deepseek-recovery.mjs' }) },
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
assert.ok(extractiveText.includes('node tests/test-deepseek-recovery.mjs'));
assert.ok(!extractiveText.includes('Time sampled while preparing'));
const noVisibleReply = buildExtractiveSummary(largeMessages.slice(0, -1));
assert.ok(noVisibleReply);
assert.doesNotMatch(noVisibleReply, /Secret internal reasoning/);
assert.equal(buildExtractiveSummary([{ role: 'user', content: [{ type: 'text', text: 'tiny' }] }]), null);

const chainedCheckpointMessages = [
  {
    role: 'user',
    source: { kind: 'compact-checkpoint' },
    content: [
      {
        type: 'text',
        text: 'Preamble explaining <compacted-summary> and <recent-messages> tags.\n<compacted-summary>\n## Primary Request and Intent\n- Fix crash in NianticLabsPlugin\n\n## Current Work\n- Confirmed Choicy control test already completed.\n</compacted-summary>',
      },
      {
        type: 'text',
        text: 'Latest user request before this checkpoint (quoted):\nLocate the anti-tamper check in /tmp/NLP.bin and verify the fix.',
      },
    ],
  },
  { role: 'tool', content: [{ type: 'text', text: 'objdump output line\n'.repeat(200) }] },
  { role: 'assistant', content: [{ type: 'text', text: 'Inspecting __ATAT__/__ATAD__ sections and init jump target 0x2524b8.' }] },
];
const chainedExtractive = buildExtractiveSummary(chainedCheckpointMessages);
assert.ok(chainedExtractive);
assert.match(chainedExtractive, /## Primary Request and Intent\n- Locate the anti-tamper check in \/tmp\/NLP\.bin/);
assert.doesNotMatch(chainedExtractive, /## Primary Request and Intent\n- \(none\)/);
assert.match(chainedExtractive, /Confirmed Choicy control test already completed/);
assert.doesNotMatch(chainedExtractive, /Preamble explaining/);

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
// At the hard limit after a prior failure, use a checkpoint immediately without another model request.
fallbackTokens = 121500;
const r3 = await fg.compactIfNeeded(localAgent, 'pressure');
assert.ok(r3.summary[0].text.includes('## Primary Request and Intent'));
assert.equal(tier2Calls, 2);
assert.equal(tier3Calls, 2);
assert.equal(fallbackBackoff.decision(localAgent.session, fallbackTokens, 131072, 8192), 'attempt', 'Successful fallback clears backoff.');
// A fresh jump past hard capacity (e.g. a large tool output) uses Tier 2 short LLM summary instead of jumping straight to extractive regex.
let freshHardTier1 = 0, freshHardTier2 = 0;
class FreshHardBase extends StubEngine {
  async summarize() { freshHardTier1++; return { summary: [{ type: 'text', text: 'full' }] }; }
}
const FreshHardGuarded = createGuardedEngine(
  FreshHardBase,
  async () => ({ tokens: 121500, window: 131072, output: 24576 }),
  new CompactionBackoff(),
  () => ({ totalTokens: 121500 }),
  {
    summarizeTranscript: async (_input, _agent, _signal, _state, route) => {
      freshHardTier2++;
      return { summary: [{ type: 'text', text: 'bounded llm summary' }], provider: route.provider, model: route.model };
    },
    extractive: (input, route) => ({ summary: [{ type: 'text', text: buildExtractiveSummary(input.messages) }], provider: route.provider, model: route.model }),
  },
);
const freshHardResult = await new FreshHardGuarded().compactIfNeeded({ options: localAgent.options, session: {} }, 'pressure');
assert.equal(freshHardTier1, 0, 'Skip full-context LLM request past hard capacity.');
assert.equal(freshHardTier2, 1, 'Try bounded transcript LLM summarizer before falling back to extractive regex.');
assert.equal(freshHardResult.summary[0].text, 'bounded llm summary');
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

// Prevent DSH's sticky turnEnds='max-tokens' from killing a turn after auto-continue.
{
  let marked = 0;
  const rewritten = await Array.fromAsync(normalizeRecoverableMaxTokens(async function* () {
    yield { type: 'reasoning-delta', index: 0, text: 'deep thought' };
    yield { type: 'finish', reason: { kind: 'max-tokens' } };
  }(), () => true, () => { marked++; }));
  assert.equal(marked, 1);
  assert.deepEqual(rewritten.at(-1), { type: 'finish', reason: { kind: 'stop' } });

  let toolMarked = 0;
  const withTool = await Array.fromAsync(normalizeRecoverableMaxTokens(async function* () {
    yield { type: 'tool-call-delta', index: 0, name: 'bash', argumentsDelta: '{' };
    yield { type: 'finish', reason: { kind: 'max-tokens' } };
  }(), () => true, () => { toolMarked++; }));
  assert.equal(toolMarked, 0);
  assert.deepEqual(withTool.at(-1), { type: 'finish', reason: { kind: 'max-tokens' } });

  const exhausted = await Array.fromAsync(normalizeRecoverableMaxTokens(async function* () {
    yield { type: 'finish', reason: { kind: 'max-tokens' } };
  }(), () => false));
  assert.deepEqual(exhausted.at(-1), { type: 'finish', reason: { kind: 'max-tokens' } });
}

selection.provider = 'ollamaforge-local';
class OmittingSummary {
  async summarize() { return { summary: [{ type: 'text', text: 'Reviewed some files' }], llmStreamCall: true }; }
}
const RetainingSummary = createGuardedEngine(OmittingSummary, async () => ({ tokens: 90000, window: 131072, output: 8192 }));
const retaining = new RetainingSummary();
const first = await retaining.summarize(input, owner);
assert.match(first.summary.at(-1).text, /Keep the existing project$/);
assert.equal(first.llmStreamCall, true);
const previousCheckpoint = { role: 'user', source: { kind: 'compact-checkpoint' }, content: first.summary };
const second = await retaining.summarize({ messages: [previousCheckpoint] }, owner);
assert.deepEqual(second.summary, first.summary);
const newer = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'New verification criteria' }] };
assert.match((await retaining.summarize({ messages: [previousCheckpoint, newer] }, owner)).summary.at(-1).text, /New verification criteria$/);

class ManualSummary extends OmittingSummary {
  compactNow(agent, signal) { return this.summarize(input, agent, signal); }
}
const alternateOwner = { options: { provider: 'ollamaforge-local-alt', model: MLX_KV4_MODEL }, session: { requestHeader: () => undefined } };
const CheckpointSummary = createGuardedEngine(ManualSummary, async () => ({ tokens: 90000, window: 131072, output: 8192 }));
const checkpointSummary = new CheckpointSummary();
const manualResult = await checkpointSummary.compactNow(alternateOwner, new AbortController().signal);
assert.match(manualResult.summary.at(-1).text, /Keep the existing project$/);
assert.equal(manualResult.llmStreamCall, undefined);
const automaticResult = await checkpointSummary.summarize(input, alternateOwner);
assert.deepEqual(automaticResult, manualResult, 'Automatic KV4 compaction must not issue a second long prefill.');
await assert.rejects(() => checkpointSummary.summarize(input, alternateOwner, AbortSignal.abort()), { name: 'AbortError' });
alternateOwner.options.model = 'another-local-model';
assert.equal((await checkpointSummary.summarize(input, alternateOwner)).llmStreamCall, true);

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

const { apply: applyRepeatGuard } = await import('../deepseek-repeat-guard.mjs');
const hooks = new Map();
let probeDir = '/repo';
const probeAgent = () => ({ options: { provider: 'ollamaforge-local' } });
applyRepeatGuard({ workingDirectory: { get: () => probeDir }, on: (event, fn) => hooks.set(event, fn), provide: () => {} });
const pre = hooks.get('tools/pre-execute');
const execute = hooks.get('tools/execute');
const step = hooks.get('agent/pre-step');
const shell = {
  agent: probeAgent(), name: 'bash', signal: new AbortController().signal,
  arguments: { command: '# a long inline fixture\n' + 'echo fixture\n'.repeat(50), description: 'first attempt' },
};
const allow = async () => ({ kind: 'allow' });
const priorOutput = async () => ({ isError: false, content: [{ type: 'text', text: 'same output' }] });
await execute(shell, priorOutput);
shell.arguments.description = 'different label, same command';
assert.equal((await pre(shell, allow)).kind, 'allow');
await execute(shell, priorOutput);
assert.equal((await pre(shell, allow)).kind, 'deny');
assert.equal((await pre(shell, allow)).kind, 'deny');
assert.equal((await step({ agent: shell.agent, step: 4, messages: [] }, allow)).kind, 'reject');
assert.equal((await step({
  agent: shell.agent, step: 4, messages: [{ source: { kind: 'user' } }],
}, allow)).kind, 'allow');
assert.equal((await pre(shell, allow)).kind, 'allow');
await execute(shell, priorOutput);
await execute(shell, async () => ({ content: [{ type: 'text', text: 'new output' }] }));
assert.equal((await pre(shell, allow)).kind, 'allow');
const grep = { ...shell, agent: probeAgent(), arguments: { command: 'grep -n "class CatalogModel\\|func catalog\\|func options" Fixture/App/APIClient.swift | head -20' } };
const sed = { ...grep, arguments: { command: "sed -n '1,120p' Fixture/App/APIClient.swift" } };
for (const probe of [grep, sed, grep, sed]) {
  assert.equal((await pre(probe, allow)).kind, 'allow');
  await execute(probe, priorOutput);
}
assert.equal((await pre(grep, allow)).kind, 'deny');
assert.equal((await pre(sed, allow)).kind, 'deny');
assert.equal((await step({ agent: grep.agent, step: 5, messages: [] }, allow)).kind, 'reject');
const edit = { ...grep, arguments: { command: "sed -i '' 's/old/new/' Fixture/App/APIClient.swift" } };
assert.equal((await pre(edit, allow)).kind, 'allow');
assert.equal((await pre(grep, allow)).kind, 'allow');
const missing = { ...sed, agent: probeAgent(), arguments: { command: "sed -n '1,220p' App/MissingView.swift" } };
await execute(missing, async () => ({ content: [{ type: 'text', text: 'sed: App/MissingView.swift: No such file or directory' }] }));
assert.match((await pre(missing, allow)).reason, /glob 或 grep/);
const inventory = { ...shell, agent: probeAgent(), arguments: { command: 'find /fixture -name "*.swift" -o -name "*.js" | head -50' } };
for (let i = 0; i < 2; i++) {
  inventory.arguments.description = `Scan ${i + 1}`;
  assert.equal((await pre(inventory, allow)).kind, 'allow');
  await execute(inventory, priorOutput);
}
assert.equal((await pre(inventory, allow)).kind, 'deny');
const mutation = { ...inventory, arguments: { command: 'find /fixture -name "*.swift" -delete' } };
await execute(mutation, priorOutput);
await execute(mutation, priorOutput);
assert.equal((await pre(mutation, allow)).kind, 'allow');
const gitCheck = { ...shell, agent: probeAgent(), arguments: {
  command: 'cd /fixture && git diff --stat -- App/ Tests/; echo "exit=$?"; echo "=== check App dir clean ==="; git status --short App/ Tests/',
} };
await execute(gitCheck, priorOutput);
await execute(gitCheck, priorOutput);
assert.match((await pre(gitCheck, allow)).reason, /两次相同结果/);
probeDir = '/another-repo';
assert.equal((await pre(gitCheck, allow)).kind, 'allow');
probeDir = '/repo';
const cloudProbe = { ...gitCheck, agent: { options: { provider: 'cloud' } } };
for (let i = 0; i < 4; i++) {
  await execute(cloudProbe, priorOutput);
  assert.equal((await pre(cloudProbe, allow)).kind, 'allow');
}
const gitWrite = { ...gitCheck, arguments: { command: 'cd /fixture && git add -- App/; git status --short App/' } };
await execute(gitWrite, priorOutput);
await execute(gitWrite, priorOutput);
assert.equal((await pre(gitWrite, allow)).kind, 'allow');
const inline = { ...shell, agent: probeAgent(), arguments: { command: "python3 - <<'PY'\nprint('same probe')\nPY" } };
for (let i = 0; i < 2; i++) {
  assert.equal((await pre(inline, allow)).kind, 'allow');
  await execute(inline, priorOutput);
}
assert.equal((await pre(inline, allow)).kind, 'deny');
const nativeRead = { ...shell, name: 'read', agent: probeAgent(), arguments: { file_path: '/fixture/A.swift' } };
const secondRead = { ...nativeRead, arguments: { file_path: '/fixture/B.swift' } };
const post = hooks.get('tools/post-execute');
const accepted = () => ({ kind: 'accept' });
const file = (exec, text = 'fixture') => ({ isError: false, value: { path: exec.arguments.file_path, text } });
assert.deepEqual(await post(nativeRead, file(nativeRead), accepted), accepted());
assert.deepEqual(await post(secondRead, file(secondRead), accepted), accepted());
assert.match((await post(nativeRead, file(nativeRead), accepted)).content[0].text, /内容完全一致/);
assert.deepEqual(await post(nativeRead, file(nativeRead, 'changed'), accepted), accepted());
await step({ agent: nativeRead.agent, step: 1, messages: [] }, allow);
assert.deepEqual(await post(nativeRead, file(nativeRead), accepted), accepted());

const observer = probeAgent();
const enter = async () => ({ kind: 'enter', messages: [] });
const outcome = text => ({ isError: false, content: [{ type: 'text', text }] });
const reportBatch = async (index, stableOutput = 'same page', secondCommand = 'curl second') => {
  for (const [command, result] of [['curl first', stableOutput], [secondCommand, `page revision ${index}`]]) {
    await post({ ...shell, agent: observer, arguments: { command, description: `revision ${index}` } }, outcome(result), accepted);
  }
  return step({ agent: observer, step: index + 1, messages: [] }, enter);
};
assert.equal((await reportBatch(1)).messages.length, 0);
assert.equal((await reportBatch(2)).messages.length, 0);
assert.match((await reportBatch(3)).messages[0].content[0].text, /同一组工具调用已执行三次/);
assert.equal((await reportBatch(4)).kind, 'enter');
assert.equal((await reportBatch(5)).kind, 'reject');
assert.equal((await reportBatch(6, 'same page', 'curl third')).messages.length, 0);
for (let index = 7; index < 13; index++) {
  assert.equal((await reportBatch(index, `new stable result ${index}`, 'curl third')).messages.length, 0);
}
console.log('PASS: short probes and repeated reads are bounded; missing paths receive immediate lookup guidance.');

// Rehydrate a pre-fix loop. Do not present an old validation error as the
// reason the model eventually returned an empty final answer.
const prior=[makeEntry('turn/start',{turn},at)];
for(let i=1;i<=163;i++){
  const args={command:'pwd',description:'fixture '+i};
  if(i===16)delete args.description;
  if(i<42)args.command+=' '+i;
  prior.push(makeEntry('tool/call',{turn,step:i,name:'bash',callId:String(i),arguments:JSON.stringify(args)},at+i*10),
    makeEntry('tool/result',{turn,step:i,message:{toolCallId:String(i),isError:i===16,
      content:i===16?[{type:'text',text:'INVALID_ARGS'}]:[]}},at+i*10+1));
}
prior.push(makeEntry('assistant/message',{turn,step:164,message:{content:[]}},at+2000),
  makeEntry('turn/end',{turn,reason:{kind:'completed'}},at+2100));
const priorProgress=progressView(prior,false);
assert.match(priorProgress,/模型空回复，本轮未确认完成/);
assert.match(priorProgress,/连续请求 122 次/);
assert.match(priorProgress,/第 16 步曾失败，后续命令已能执行.*缺少 description/);
console.log('PASS: earlier schema errors, 122 repeated requests and an empty ending are distinguished.');
