import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runInNewContext } from 'node:vm';
import { zstdCompressSync } from 'node:zlib';
import { localCompactionPolicy, CompactionBackoff, createGuardedEngine, rewriteCompactionTree } from './deepseek-compaction.mjs';
import { preserveHarnessWork } from './deepseek-recovery.mjs';
import { completedSessionSnapshot } from './deepseek-migrate-session.mjs';
import { resolveProjectWorkspace } from './deepseek-harness.mjs';
import { INFERENCE_TIMEOUT_MS, MLX_KV4_MODEL, localInferenceFetch } from './deepseek-inference-fetch.mjs';

let progress;
runInNewContext(fs.readFileSync(new URL('./deepseek-progress/client.js', import.meta.url), 'utf8'), {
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
const buildFailure = 'PhoneT66y.swift:145:108: error: cannot find CinemaTheme in scope\n** BUILD FAILED **';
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
assert.match(staleView, /等待模型输出.*第 245 步/);
assert.match(staleView, /没收到新的进度/);
assert.match(staleView, /编辑文件 · BadNewsView\.swift/);
assert.match(staleView, /iPhone 编译失败 · cannot find CinemaTheme in scope/);
assert.match(staleView, /已完成 2 次工具调用/);
assert.doesNotMatch(staleView, /\/private\/project/);
assert.match(progressView([...events, makeEntry('assistant/live-chunk', {turn, step: 245}, at + 109_000)]), /正在接收模型输出/);
assert.match(progressView([...events, makeEntry('compaction/start', {turn}, at + 109_000)]), /正在整理对话上下文/);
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
  assert.ok(threshold > (window - output) * policy.retainRatio);
  assert.ok(policy.maxTokens <= 2048);
  assert.equal(policy.compactionRetries, 0);
}
assert.equal(localCompactionPolicy(131072).headroomTokens, 8192);
assert.equal(Math.floor(131072 * localCompactionPolicy(131072).thresholdRatio), 111411);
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
const fixedPreset = rewriteCompactionTree(nested, { name: 'bounded-engine', config: { maxTokens: 2048 } });
assert.equal(fixedPreset.config.plugins[1].config[0].name, 'bounded-engine');
assert.equal(fixedPreset.config.plugins[1].config[0].config.maxTokens, 2048);
assert.deepEqual(fixedPreset.config.plugins[0], nested.config.plugins[0]);
assert.deepEqual(fixedPreset.config.plugins[1].config[1], nested.config.plugins[1].config[1]);
assert.equal(nested.config.plugins[1].config[0].name, 'old-engine', 'Do not mutate the original preset.');
const cloudPolicy = { provider: 'cloud', model: 'unrelated', maxTokens: 4096 };
const merged = rewriteCompactionTree({ id: 'compaction-basic', config: { retainRatio: 0.25, modelPolicies: [cloudPolicy] } },
  { config: { modelPolicies: [{ provider: 'ollamaforge-local', model: 'local', maxTokens: 2048 }] } });
assert.equal(merged.config.retainRatio, 0.25);
assert.deepEqual(merged.config.modelPolicies[0], cloudPolicy);
let calls = 0, tokens = 112000;
class FailingSummary {
  async compactIfNeeded() { calls++; throw new Error('summary is not smaller than the shadowed content'); }
}
const state = new CompactionBackoff();
const Guarded = createGuardedEngine(FailingSummary, async () => ({ tokens, window: 131072, output: 8192 }), state, () => ({ totalTokens: tokens }));
const guarded = new Guarded(), agent = { session: {} };
await assert.rejects(() => guarded.compactIfNeeded(agent, 'pressure'), /not smaller/);
for (let step = 0; step < 30; step++) { tokens += 32; assert.equal(await guarded.compactIfNeeded(agent, 'pressure'), null); }
assert.equal(calls, 1, 'A failed summary must not become 30 more model requests.');
tokens = 120200;
await assert.rejects(() => guarded.compactIfNeeded(agent, 'pressure'));
assert.equal(calls, 2, 'Retry only after substantial new history.');
assert.equal(state.decision(agent.session, 121000, 131072, 8192), 'attempt');
await assert.rejects(() => guarded.compactIfNeeded(agent, 'context-overflow'));
assert.equal(calls, 3, 'The separate, bounded upstream overflow recovery is retained.');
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
console.log('PASS: 128K compaction budget; 30 no-progress retries suppressed; hard limit and overflow preserved; session/files copied with conflict refusal and Unicode paths.');

const { apply: applyRepeatGuard } = await import('./deepseek-repeat-guard.mjs');
const hooks = new Map();
applyRepeatGuard({ on: (event, fn) => hooks.set(event, fn), provide: () => {} });
const pre = hooks.get('tools/pre-execute');
const execute = hooks.get('tools/execute');
const step = hooks.get('agent/pre-step');
const shell = {
  agent: {}, name: 'bash', signal: new AbortController().signal,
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
const grep = { ...shell, agent: {}, arguments: { command: 'grep -n "class CatalogModel\\|func catalog\\|func options" TonTonTV/App/APIClient.swift | head -20' } };
const sed = { ...grep, arguments: { command: "sed -n '1,120p' TonTonTV/App/APIClient.swift" } };
for (const probe of [grep, sed, grep, sed]) {
  assert.equal((await pre(probe, allow)).kind, 'allow');
  await execute(probe, priorOutput);
}
assert.equal((await pre(grep, allow)).kind, 'deny');
assert.equal((await pre(sed, allow)).kind, 'deny');
assert.equal((await step({ agent: grep.agent, step: 5, messages: [] }, allow)).kind, 'reject');
const edit = { ...grep, arguments: { command: "sed -i '' 's/old/new/' TonTonTV/App/APIClient.swift" } };
assert.equal((await pre(edit, allow)).kind, 'allow');
assert.equal((await pre(grep, allow)).kind, 'allow');
const missing = { ...sed, agent: {}, arguments: { command: "sed -n '1,220p' App/MissingView.swift" } };
await execute(missing, async () => ({ content: [{ type: 'text', text: 'sed: App/MissingView.swift: No such file or directory' }] }));
assert.match((await pre(missing, allow)).reason, /glob 或 grep/);
const inventory = { ...shell, agent: {}, arguments: { command: 'find /fixture -name "*.swift" -o -name "*.js" | head -50' } };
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
const gitCheck = { ...shell, agent: {}, arguments: {
  command: 'cd /fixture && git diff --stat -- App/ Tests/; echo "exit=$?"; echo "=== check App dir clean ==="; git status --short App/ Tests/',
} };
await execute(gitCheck, priorOutput);
await execute(gitCheck, priorOutput);
assert.match((await pre(gitCheck, allow)).reason, /两次相同结果/);
const gitWrite = { ...gitCheck, arguments: { command: 'cd /fixture && git add -- App/; git status --short App/' } };
await execute(gitWrite, priorOutput);
await execute(gitWrite, priorOutput);
assert.equal((await pre(gitWrite, allow)).kind, 'allow');
const inline = { ...shell, agent: {}, arguments: { command: "python3 - <<'PY'\nprint('same probe')\nPY" } };
for (let i = 0; i < 2; i++) {
  assert.equal((await pre(inline, allow)).kind, 'allow');
  await execute(inline, priorOutput);
}
assert.equal((await pre(inline, allow)).kind, 'deny');
const nativeRead = { ...shell, name: 'read', agent: {}, arguments: { file_path: '/fixture/A.swift' } };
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

const observer = {};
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
