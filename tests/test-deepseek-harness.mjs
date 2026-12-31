import { withToolView, projectLocalTools } from '../deepseek-local-tools.mjs';
import assert from 'node:assert/strict';
import { parseHarnessArgs, resolveHarnessOptions, validateLocalURL, discoverConnection, buildHarnessPatch, auditControlEvents, withDefaultHarnessLocale, withoutTurnOverlay, rewriteTimeContextTree, LOCAL_TIME_CONTEXT_REFRESH_MS } from '../deepseek-harness.mjs';
import { projectNativeResult, compactNativeDescription, compactNativeToolSchema } from '../deepseek-native-provider.mjs';
import { selectTools, toolPresentation } from '../deepseek-strata-tools.mjs';
import { createRestartHandler } from '../deepseek-restart-guard.mjs';
import { INFERENCE_TIMEOUT_MS, MLX_KV4_MODEL, MLX_KV4_OUTPUT_TIMEOUT_MS } from '../deepseek-inference-fetch.mjs';
import { decodeWriteArguments, encodeWriteSchema, QWEN4_MODEL } from '../deepseek-qwen4-tools.mjs';
import { selectMacHarnessModel } from '../macos/ollama-harness.mjs';
import { apply as applyShellLoopGuard, isShellLoopWrapUp } from '../deepseek-shell-loop-guard.mjs';

const hooks = {};
let shellGuard;
let cwd = '/project';
applyShellLoopGuard({
  on: (event, listener) => { hooks[event] = listener; },
  tools: { guard: callback => { shellGuard = callback; } },
  workingDirectory: { get: () => cwd },
});
const localAgent = { options: { provider: 'ollamaforge-local' }, session: { id: 'local-test' } };
const cloudAgent = { options: { provider: 'cloud' } };
let signal = new AbortController().signal;
const enter = (turn, agent = localAgent) =>
  hooks['agent/pre-step']({ agent, turn, signal }, () => ({ kind: 'enter', messages: [] }));
const commandExec = (command = 'cat status', agent = localAgent, options = {}) =>
  ({ agent, name: 'bash', arguments: { command, ...options } });
const schemas = () => hooks['system-prompt/assemble']({}, { agent: localAgent, signal }, () => ({ tools: [{ name: 'bash' }] }));
function observe(command = 'cat status', text = 'ready', agent = localAgent, options = {}) {
  hooks['tools/result'](commandExec(command, agent, options), {
    isError: false,
    value: { kind: 'foreground', cwd, exitCode: 0, stdout: { text }, stderr: { text: '' } },
  });
}
assert.equal((await enter(1)).kind, 'enter');
for (let index = 0; index < 3; index++) {
  observe('cat status', 'ready', localAgent, { description: String(index) });
  observe('ls');
  assert.deepEqual((await enter(1)).messages, []);
}
observe();
assert.match((await enter(1)).messages[0].content[0].text, /different next action/);
assert.equal((await schemas()).tools.length, 1);
assert.equal(shellGuard(commandExec('ls')), undefined, 'A different approach can run in the same turn.');
assert.equal(shellGuard(commandExec('cat status', localAgent, { workdir: 4 })), undefined, 'Invalid arguments reach the normal tool validation.');
cwd = '/other-project';
assert.equal(shellGuard(commandExec()), undefined, 'A different working directory is a different command target.');
cwd = '/project';
assert.match(shellGuard(commandExec()), /different next action/);
assert.equal((await schemas()).tools.length, 1, 'One denied retry still allows recovery.');
assert.match(shellGuard(commandExec()), /Finish with a text summary/);
assert.equal((await schemas()).tools.length, 0);
assert.match((await enter(1)).messages[0].content[0].text, /Finish with a text reply/);
assert.ok(isShellLoopWrapUp(signal));
async function* modelStream() {
  yield { type: 'block-end', index: 0, block: { type: 'text', text: 'I will run the command now.' } };
  yield { type: 'block-end', index: 0, block: { type: 'tool-call', name: 'bash' } };
  yield { type: 'finish', reason: { kind: 'tool-calls' } };
}
const wrapped = await Array.fromAsync(hooks['llm/stream']({ sessionId: localAgent.session.id, signal }, modelStream));
assert.match(wrapped.find(chunk => chunk.type === 'text-delta').text, /本轮已停止执行工具/);
assert.deepEqual(wrapped.at(-1), { type: 'finish', reason: { kind: 'stop' } });
assert.ok(wrapped.every(chunk => chunk.block?.type !== 'tool-call'));
hooks['agent/inbox/claimed']({ agent: localAgent, message: { source: { kind: 'user' } } });
assert.equal(isShellLoopWrapUp(signal), false);
assert.equal((await schemas()).tools.length, 1);
assert.deepEqual((await enter(1)).messages, []);
for (let index = 0; index < 3; index++) observe();
observe('cat status', 'changed');
observe();
assert.deepEqual((await enter(1)).messages, [], 'A changed outcome resets the count for that command.');
signal = new AbortController().signal;
assert.deepEqual((await enter(2)).messages, []);
for (let index = 0; index < 8; index++) observe('cat status', 'ready', localAgent, { run_in_background: true });
assert.deepEqual((await enter(2)).messages, [], 'Background launches are outside the foreground loop check.');
for (let index = 0; index < 3; index++) observe();
assert.deepEqual((await enter(2)).messages, [], 'A new turn starts with an empty repeat history.');
assert.deepEqual((await enter(1, cloudAgent)).messages, []);
for (let index = 0; index < 5; index++) observe('cat status', 'ready', cloudAgent);
assert.deepEqual((await enter(1, cloudAgent)).messages, [], 'The guard is limited to the local provider.');

const codingPrompt = agent => hooks['system-prompt/assemble']({}, { agent, signal },
  () => ({ tools: [{ name: 'edit' }], sections: [] }));
assert.match((await codingPrompt(localAgent)).sections[0].text, /verify the requested behavior/);
assert.deepEqual((await codingPrompt(cloudAgent)).sections, []);
const check = commandExec('npm test');
const failedCheck = (text = 'failed') => hooks['tools/result'](check, { isError: false,
  value: { kind: 'foreground', cwd, exitCode: 1, stdout: { text: '' }, stderr: { text } } });
const mutation = (name, before, after) => hooks['tools/result']({ name, agent: localAgent },
  { isError: false, value: { before, after } });
for (const [turn, tool] of [[3, 'edit'], [4, 'write']]) {
  await enter(turn);
  failedCheck('first failure');
  failedCheck();
  assert.deepEqual((await enter(turn)).messages, [], 'A changed failure is new evidence.');
  failedCheck();
  assert.match((await enter(turn)).messages[0].content[0].text, /verify the fix/);
  mutation('write', 'same', 'same');
  hooks['tools/result']({ name: 'edit', agent: localAgent }, { isError: true, error: { message: 'not found' } });
  const denial = shellGuard(check);
  assert.match(denial, /different next action/, 'No-op and failed writes do not unlock retries.');
  hooks['tools/result'](check, { isError: true, error: { message: denial } });
  assert.equal(shellGuard({ name: tool, agent: localAgent }), undefined);
  mutation(tool, tool === 'write' ? null : 'before', 'after');
  assert.equal(shellGuard(check), undefined, 'A real change permits the same verification again.');
  failedCheck();
  assert.deepEqual((await enter(turn)).messages, [], 'A retry on new code starts a fresh count.');
  observe('npm test', 'passed');
  assert.deepEqual((await enter(turn)).messages, []);
}

// Repeated probes should still finish with a text response when the two
// local guards are installed together.
const repeatHooks = {};
const { apply: applyRepeatGuard } = await import('../deepseek-repeat-guard.mjs');
applyRepeatGuard({ on: (event, handler) => { repeatHooks[event] = handler; },
  provide: () => {}, workingDirectory: { get: () => cwd } });
const alternateAgent = { options: { provider: 'ollamaforge-local-alt' }, session: { id: 'alternate' } };
signal = new AbortController().signal;
await enter(1, alternateAgent);
const probe = { ...commandExec('git status', alternateAgent), signal };
for (let i = 0; i < 2; i++) {
  await repeatHooks['tools/execute'](probe, async () => ({ content: [{ type: 'text', text: 'clean' }] }));
}
for (let i = 0; i < 2; i++) {
  assert.equal((await repeatHooks['tools/pre-execute'](probe, () => ({ kind: 'allow' }))).kind, 'deny');
}
const finalStep = await repeatHooks['agent/pre-step']({ agent: alternateAgent, step: 4, messages: [] },
  () => enter(1, alternateAgent));
assert.equal(finalStep.kind, 'enter');
assert.match(finalStep.messages.at(-1).content[0].text, /Finish with a text reply/);
assert.ok(isShellLoopWrapUp(signal));

let closedInitiators = 0;
let busy = true;
const restartHandler = createRestartHandler({
  list: () => [{ status: busy ? 'running' : 'idle' }],
  closeInitiators: () => { closedInitiators++; },
}, 'test-key');
function restartRequest(headers) {
  const response = { status: 0, body: '',
    writeHead(status) { this.status = status; return this; },
    end(body = '') { this.body = body; },
  };
  restartHandler({ method: 'POST', headers }, response);
  return response;
}
assert.equal(restartRequest({}).status, 401);
assert.equal(restartRequest({ authorization: 'Bearer test-key', 'x-ollamaforge-parent-pid': '-1' }).status, 412);
assert.equal(restartRequest({ authorization: 'Bearer test-key' }).status, 409);
assert.equal(closedInitiators, 0, 'Busy and unauthorized checks must not change admission.');
busy = false;
assert.equal(restartRequest({ authorization: 'Bearer test-key' }).status, 200);
assert.equal(closedInitiators, 1, 'Reserve the idle runtime before signaling it.');

assert.equal(withDefaultHarnessLocale()[0].config.preference, 'zh', 'Fresh deployments default to Chinese.');
const englishPreference = [{ id: 'locale', config: { preference: 'en' } }, { id: 'other', config: { untouched: true } }];
assert.equal(withDefaultHarnessLocale(englishPreference), englishPreference, 'An explicit later language choice is preserved without rewriting its file.');
const unrelatedPreference = [{ id: 'other', config: { untouched: true } }, { id: 'locale', config: { custom: true } }];
const seededPreference = withDefaultHarnessLocale(unrelatedPreference);
assert.deepEqual(seededPreference[0], unrelatedPreference[0]);
assert.deepEqual(seededPreference[1].config, { custom: true, preference: 'zh' });
assert.equal(withDefaultHarnessLocale(seededPreference), seededPreference, 'Redeployment keeps the saved locale.');
assert.throws(() => withDefaultHarnessLocale({ locale: 'en' }), /patch list/);
const names = ['load_tools','read','pwsh','cua_driver_native__click','mcp__chrome-devtools-mcp__fill'];
const catalog = names.map(name => ({ name, parameters: { type: 'object' } }));
const session = tools => ({ session: { requestHeader: () => ({ tools }) } });
assert.deepEqual(toolPresentation(session(catalog.slice(1)), catalog, new Set()), catalog.slice(0, 2));
assert.deepEqual(toolPresentation(session(catalog), catalog.slice(0, 4), new Set()), catalog.slice(0, 4));
assert.deepEqual(toolPresentation(session([]), catalog, new Set([names[4]])), [...catalog.slice(0, 2), catalog[4]]);
assert.deepEqual(toolPresentation(session([]), catalog.slice(3), new Set()), catalog.slice(3), 'A preset that restricts discovery retains its own tools.');
assert.deepEqual(selectTools(['cua_driver_native', 'chrome', 'github', 'unavailable'], names), [names[3], names[4], 'pwsh']);
assert.deepEqual(selectTools(['chrome'], ['cua_driver_native__browser_click']), ['cua_driver_native__browser_click']);
const temporaryChecks = { id: 'ollamaforge-turn-checks', name: new URL('../.runtime/turn-guard/turn-checks.mjs', import.meta.url).href };
const temporaryCompaction = { id: 'ollamaforge-turn-compaction', name: new URL('../.runtime/turn-guard/turn-compaction.mjs', import.meta.url).href };
const temporaryProgress = { id: 'ollamaforge-turn-progress', name: new URL('../.runtime/turn-guard/turn-progress.mjs', import.meta.url).href };
const otherChecks = { insert: [{ ...temporaryChecks, name: 'another-plugin' }] };
assert.equal(withoutTurnOverlay(englishPreference), englishPreference);
assert.deepEqual(withoutTurnOverlay([...englishPreference, otherChecks, { insert: [temporaryChecks] }]), [...englishPreference, otherChecks]);
assert.deepEqual(withoutTurnOverlay([...englishPreference, { insert: [temporaryChecks] }, { insert: [temporaryCompaction] }]), englishPreference);
const otherProgress = { insert: [{ ...temporaryProgress, name: 'another-plugin' }] };
assert.deepEqual(withoutTurnOverlay([otherProgress, { insert: [temporaryProgress] }]), [otherProgress]);

assert.equal(parseHarnessArgs(['launch', '--port', '3081', '--no-open']).port, 3081);
assert.equal(parseHarnessArgs(['launch', '--no-open']).noOpen, true);
assert.throws(() => parseHarnessArgs(['launch', '--tool-profile', 'unknown']), /tool profile/);
const savedConnection = {
  baseURL: 'http://127.0.0.1:11434/v1', model: 'local-128k', contextWindow: 131072,
  api: 'openai-responses', port: 3081, workspace: '/example/project', toolProfile: 'local-controls',
  additionalModels: [{ model: 'local-64k', contextWindow: 65536 }],
};
const remembered = resolveHarnessOptions(parseHarnessArgs(['launch']), savedConnection);
assert.equal(remembered.model, 'local-128k');
assert.equal(remembered.context, 131072);
assert.equal(remembered.port, 3081);
assert.equal(remembered['extra-model'], 'local-64k');
assert.equal(remembered['tool-profile'], 'local-controls');
const savedWithFallbacks = { ...savedConnection, additionalModels: [
  ...savedConnection.additionalModels,
  { model: 'previous-backend', contextWindow: 131072 },
] };
const rememberedFallbacks = resolveHarnessOptions(parseHarnessArgs(['launch']), savedWithFallbacks);
assert.deepEqual(rememberedFallbacks.additionalModels, [{ model: 'previous-backend', contextWindow: 131072 }]);
const restoredFallbacks = await discoverConnection(rememberedFallbacks,
  async () => ({ data: [{ id: 'local-128k' }, { id: 'local-64k' }, { id: 'previous-backend' }] }));
assert.deepEqual(restoredFallbacks.additionalModels, savedWithFallbacks.additionalModels,
  'Ordinary launches must retain previous backend models for existing chats.');
await assert.rejects(() => discoverConnection({ ...rememberedFallbacks,
  additionalModels: [{ model: 'local-64k', contextWindow: 65536 }] },
async () => ({ data: [{ id: 'local-128k' }, { id: 'local-64k' }] })), /differ/);
assert.equal(resolveHarnessOptions(parseHarnessArgs(['launch', '--port', '3080']), savedConnection, true).port, 3080);
assert.equal(resolveHarnessOptions(parseHarnessArgs(['connect', '--model', 'another', '--context', '8192']), savedConnection)['extra-model'], undefined);
assert.equal(parseHarnessArgs(['launch', '--workspace', 'project with spaces']).workspace, 'project with spaces');
assert.equal(parseHarnessArgs(['repair-workspace', '--apply']).apply, true);
assert.throws(() => parseHarnessArgs(['launch', '--apply']));
for (const args of [['launch', '--port', 'abc'], ['connect', '--model'], ['connect', '--context', 'x'], ['connect', '--api', 'bad'], ['bad']]) assert.throws(() => parseHarnessArgs(args));
for (const url of ['https://example.com/v1', 'http://127.0.0.1.evil.test/v1', 'http://user:secret@localhost/v1', 'http://localhost/v1?token=secret']) assert.throws(() => validateLocalURL(url));
assert.equal(validateLocalURL('http://127.0.0.1:8080/v1/'), 'http://127.0.0.1:8080/v1');
const strata = await discoverConnection({}, async () => ({ service: 'strata', model: 'installed-iq3', max_context: 131072 }));
assert.equal(strata.contextWindow, 131072);
const reconnect = { 'base-url': 'http://127.0.0.1:8080/v1', model: 'installed-iq3', context: 131072 };
const readSavedStrata = async url => url.endsWith('/models') ? { data: [{ id: 'installed-iq3' }] }
  : { service: 'strata', model: 'installed-iq3', max_context: 131072, images: true };
assert.equal((await discoverConnection(reconnect, readSavedStrata)).images, true, 'Saved launch retains verified screenshot support.');
const standbyStrata = async url => url.endsWith('/models') ? { data: [] } : { ...(await readSavedStrata(url)), loaded: false };
assert.equal((await discoverConnection(reconnect, standbyStrata)).model, reconnect.model);
await assert.rejects(() => discoverConnection({ ...reconnect, context: 262144 }, readSavedStrata), /no longer matches/);
const patch = buildHarnessPatch(strata);
assert.equal(patch[3].config.modelPolicies[0].maxTokens, 2048);
assert.equal(patch[3].config.modelPolicies[0].headroomTokens, 8192);
assert.equal(patch[3].config.modelPolicies[0].thresholdRatio, 0.85);
assert.equal(patch[3].config.modelPolicies[0].provider, 'ollamaforge-local');
assert.equal(patch[2].insert.length, 5);
assert.ok(patch[2].insert.some(plugin => plugin.id === 'ollamaforge-shell-loop-guard'));
const controls = buildHarnessPatch({ ...strata, toolProfile: 'local-controls' });
const iq3 = { ...strata, model: 'qwen3.8-flash-next-iq3_s' };
const detected = await discoverConnection({}, async () => ({ service: 'strata', model: iq3.model, max_context: 131072 }));
assert.equal(detected.api, 'openai-completions');
assert.deepEqual(buildHarnessPatch(detected)[0].config.providers['ollamaforge-local'].compat.chatTemplateKwargs,
  { enable_thinking: { $var: 'thinking.enabled' }, preserve_thinking: false });
assert.equal(buildHarnessPatch({ ...detected, api: 'openai-responses' })[0].config.providers['ollamaforge-local'].compat, undefined);
const fast = buildHarnessPatch(iq3);
const compactModel = 'qwen4-35b-a3b-compact';
const compact = await discoverConnection({ 'base-url': 'http://127.0.0.1:8084/v1', model: compactModel, context: 131072 },
  async url => url.endsWith('/models') ? { data: [] } : {
    service: 'strata', model: compactModel, max_context: 131072, images: false, loaded: false,
  });
assert.equal(compact.api, 'openai-completions');
assert.equal(compact.images, false);
const compactPatch = buildHarnessPatch(compact);
assert.equal(compactPatch[1].config.reasoningEffort, 'off');
assert.ok(compactPatch[2].insert.some(row => row.id === 'ollamaforge-strata-tools'));
const compactProvider = compactPatch[0].config.providers['ollamaforge-local'];
assert.equal(compactProvider.models[0].maxTokens, 16384);
const compactPolicy = compactPatch.find(row => row.id === 'compaction-basic').config.modelPolicies[0];
assert.equal(compactPolicy.maxTokens, 2048, 'The conversation budget must not increase the summary budget.');
assert.equal(compact.contextWindow - compactProvider.models[0].maxTokens - compactPolicy.headroomTokens, 110592);
assert.equal(buildHarnessPatch({ ...compact, contextWindow: 16384 })[0].config.providers['ollamaforge-local'].models[0].maxTokens, 4096);
assert.equal(fast[0].config.providers['ollamaforge-local'].models[0].maxTokens, 8192);
assert.ok(fast[2].insert.some(row => row.id === 'ollamaforge-strata-tools'));
assert.ok(fast.some(row => row.id === 'session-title-llm' && row.disabled));
assert.ok(!buildHarnessPatch({ ...iq3, toolProfile: 'local-controls' })[2].insert.some(row => row.id === 'ollamaforge-strata-tools'));
assert.ok(controls[2].insert.some(plugin => plugin.name?.endsWith('/deepseek-local-tools.mjs')));
assert.equal(patch[2].insert[3].config.mode, 'launch');
assert.equal(patch[2].insert[3].config.headless, false);
const nativeBrowser = buildHarnessPatch({ ...strata, browserMode: 'native' });
assert.equal(nativeBrowser[2].insert.find(plugin => plugin.id === 'ollamaforge-computer-driver').config.nativeBrowser, true);
assert.ok(!nativeBrowser[2].insert.some(plugin => plugin.id === 'ollamaforge-chrome'));
assert.equal(resolveHarnessOptions(parseHarnessArgs(['launch']), { browserMode: 'native' })['browser-mode'], 'native');
const vision = await discoverConnection({}, async () => ({ service: 'strata', model: 'vision-iq3', max_context: 131072, images: true }));
assert.deepEqual(buildHarnessPatch(vision)[0].config.providers['ollamaforge-local'].models[0].input, ['text', 'image']);
assert.equal(patch[0].config.providers['ollamaforge-local'].models[0].input[0], 'text');
assert.equal(patch[0].config.providers['ollamaforge-local'].models[0].maxTokens, 8192);
assert.deepEqual(patch[0].config.providers['ollamaforge-local'].models[0].reasoningEfforts, { off: 'none', high: 'high' });
assert.deepEqual(patch[1].config, { provider: 'ollamaforge-local', model: 'installed-iq3', reasoningEffort: 'off' });
const stockWrite = { name: 'write', parameters: { type: 'object', required: ['file_path', 'content'],
  properties: { file_path: { type: 'string' }, content: { type: 'string' }, sandbox_permissions: { type: 'string' } } } };
const qwen4Write = encodeWriteSchema(stockWrite);
assert.deepEqual(qwen4Write.parameters.required, ['file_path', 'content', 'ending']);
assert.equal(qwen4Write.parameters.properties.sandbox_permissions, stockWrite.parameters.properties.sandbox_permissions);
assert.equal(stockWrite.parameters.properties.content.type, 'string');
for (const [text, ending, expected] of [[' hello\n', ['LF'], ' hello\n'], ['世界', ['CRLF'], '世界\r\n'],
  ['no newline\n', [], 'no newline'], ['', [], ''], ['', ['LF'], '\n'],
  ['one\ntwo', ['LF', 'CRLF'], 'one\ntwo\n\r\n'], ['old model form\n', 'LF', 'old model form\n']]) {
  const base = { file_path: 'result.txt', sandbox_permissions: 'workspace-write' };
  assert.deepEqual(JSON.parse(decodeWriteArguments(JSON.stringify({ ...base, content: text, ending }))),
    { ...base, content: expected });
}
const originalWriteArguments = JSON.stringify({ file_path: 'result.txt', content: 'no newline' });
assert.equal(decodeWriteArguments(originalWriteArguments), originalWriteArguments);
const qwen4Patch = buildHarnessPatch({ ...savedConnection, model: QWEN4_MODEL,
  modelDetails: { runner: 'mlx', quantization_level: 'int4' } });
assert.equal(qwen4Patch[1].config.model, QWEN4_MODEL);
const localQwen = qwen4Patch[0].config.providers['ollamaforge-local'].models[0];
assert.equal(localQwen.maxTokens, 16384);
assert.equal(localQwen.reasoningEfforts.medium, 'medium');
assert.equal(qwen4Patch[3].config.modelPolicies[0].maxTokens, 8192);
assert.match(qwen4Patch[0].config.providers['ollamaforge-local'].models[0].name, /MLX \+ MTP.*128K/);
assert.ok(qwen4Patch[2].insert.some(plugin => plugin.id === 'ollamaforge-qwen4-tools'));
const macModels = new Set([QWEN4_MODEL, 'qwen3.8:27b-dflash2-nvfp4']);
assert.equal(selectMacHarnessModel(macModels), QWEN4_MODEL, 'A fresh Apple Silicon setup prefers installed Qwen4.');
assert.equal(selectMacHarnessModel(macModels, QWEN4_MODEL), QWEN4_MODEL, 'The desktop shortcut retains Qwen4.');
assert.equal(selectMacHarnessModel(macModels, 'qwen3.8-codex-dflash2-128k:latest'), 'qwen3.8:27b-dflash2-nvfp4');
assert.equal(selectMacHarnessModel(macModels, QWEN4_MODEL, 'qwen3.8:27b-mlx'), 'qwen3.8:27b-mlx');
assert.equal(selectMacHarnessModel(new Set()), 'qwen3.8:27b');
assert.ok(!compactPatch[2].insert.some(plugin => plugin.id === 'ollamaforge-qwen4-tools'));
const rawState = { content: [{ type: 'text', text: 'window tree' }, { type: 'image', data: 'keep-image' }], structuredContent: {
  snapshot_id: 's00000012', pid: 12, window_id: 42, elements_complete: true,
  elements: [{ element_index: 3, element_token: 's00000012:3', label: 'Editor', frame: { x: 1, y: 2 }, actions: ['text'] }],
} };
const projected = projectNativeResult(rawState);
assert.deepEqual(projected.structuredContent, rawState.structuredContent);
assert.deepEqual(projected.content.slice(0, 2), rawState.content);
assert.match(projected.content[2].text, /s00000012:3/);
assert.equal(rawState.content.length, 2);
assert.deepEqual(projectNativeResult({ content: [] }), { content: [] });
const windowResult = projectNativeResult({
  content: [{ type: 'text', text: 'Found 1 window(s).' }],
  structuredContent: { windows: [
    { app_name: 'Chrome', title: 'Local fixture', pid: 43, window_id: 7, is_on_screen: true, layer: 0 },
  ] },
});
assert.deepEqual(JSON.parse(windowResult.content[1].text.split('\n')[1]), {
  total: 1,
  windows: [{ app_name: 'Chrome', title: 'Local fixture', pid: 43, window_id: 7, is_on_screen: true }],
});
const uiEvents = [{ type: 'tool_call', tool: 'cua_driver_native__click', input: {} },
  { type: 'tool_call', tool: 'cua_driver_native__type_text', input: { text: 'NATIVE_fixture' } },
  { type: 'tool_call', tool: 'mcp__chrome-devtools-mcp__click', input: {} },
  { type: 'final', text: 'NATIVE_AND_CHROME_PASS' }];
const uiReceipts = { native: { passed: true }, chrome: { passed: true } };
assert.equal(auditControlEvents(uiEvents, 'fixture', uiReceipts).allPassed, true);
assert.equal(auditControlEvents(uiEvents, 'fixture', {}).allPassed, false);
assert.equal(auditControlEvents(uiEvents.slice(2), 'fixture', uiReceipts).allPassed, false);
assert.equal(auditControlEvents([...uiEvents, { type: 'tool_call', tool: 'mcp__chrome-devtools-mcp__fill', input: { value: 'NATIVE_fixture' } }], 'fixture', uiReceipts).allPassed, false);
assert.equal(auditControlEvents([...uiEvents, { type: 'tool_call', tool: 'pwsh', input: {} }], 'fixture', uiReceipts).allPassed, false);
const readOllama = async url => {
  if (url.includes('/health')) throw new Error('No Strata here');
  return { models: [{ name: 'cloud:cloud' }, { name: 'tiny:latest' }, { name: 'qwen:27b' }] };
};
const ollama = await discoverConnection({}, readOllama);
assert.equal(ollama.model, 'qwen:27b');
assert.equal(ollama.api, 'openai-completions');
assert.equal((await discoverConnection({ model: 'tiny:latest', context: '8192' }, readOllama)).contextWindow, 8192);
await assert.rejects(() => discoverConnection({ model: 'missing' }, readOllama), /No matching/);
await assert.rejects(() => discoverConnection({}, async () => ({ models: [] })), /No matching/);
await assert.rejects(() => discoverConnection({ 'base-url': 'http://localhost:9999/v1' }), /require/);
await assert.rejects(() => discoverConnection({ 'base-url': 'http://localhost:9999/v1', model: 'missing', context: 8192 }, async () => ({ data: [] })), /not listed/);
const custom = await discoverConnection({ 'base-url': 'http://localhost:9999/v1', model: 'custom', context: 8192 }, async () => ({ data: [{ id: 'custom' }] }));
assert.equal(custom.model, 'custom');
assert.throws(() => parseHarnessArgs(['launch', '--extra-model', 'long']), /extra model/);
assert.throws(() => parseHarnessArgs(['launch', '--base-url', 'http://localhost:9999/v1', '--extra-model', 'long', '--extra-context', '0']), /Context/);
const selectable = await discoverConnection({
  'base-url': 'http://localhost:9999/v1', model: 'short', context: 65536,
  'extra-model': 'long', 'extra-context': 131072,
}, async () => ({ data: [{ id: 'short' }, { id: 'long' }] }));
const selectablePatch = buildHarnessPatch(selectable);
assert.deepEqual(selectablePatch[0].config.providers['ollamaforge-local'].models.map(model => [model.id, model.contextWindow]),
  [['short', 65536], ['long', 131072]]);
assert.equal(selectablePatch[1].config.model, 'short');
assert.deepEqual(selectablePatch[3].config.modelPolicies.map(policy => policy.model), ['short', 'long']);
const alternateArgs = parseHarnessArgs(['launch', '--base-url', 'http://127.0.0.1:3081/v1', '--model', 'main',
  '--context', '131072', '--extra-model', 'comparison', '--extra-context', '131072', '--extra-base-url', 'http://127.0.0.1:3091/v1']);
const alternate = await discoverConnection(alternateArgs, async url => ({ data: url.includes(':3091')
  ? [{ id: 'comparison', input_modalities: ['text'] }] : [{ id: 'main', input_modalities: ['text', 'image'] }] }));
const alternatePatch = buildHarnessPatch(alternate);
assert.equal(alternatePatch[1].config.model, 'main');
assert.deepEqual(Object.values(alternatePatch[0].config.providers).map(({ baseURL, models }) => [baseURL, models[0].id, models[0].input]), [
  ['http://127.0.0.1:3081/v1', 'main', ['text', 'image']],
  ['http://127.0.0.1:3091/v1', 'comparison', ['text']],
]);
assert.equal(alternatePatch[3].config.modelPolicies[1].provider, 'ollamaforge-local-alt');
assert.equal(resolveHarnessOptions({ command: 'launch' }, alternate)['extra-base-url'], 'http://127.0.0.1:3091/v1');
const kv4Patch = buildHarnessPatch({ ...alternate, additionalModels: [{ ...alternate.additionalModels[0], model: MLX_KV4_MODEL }] });
const kv4Providers = kv4Patch[0].config.providers;
assert.equal(kv4Providers['ollamaforge-local'].api, 'openai-responses');
assert.equal(kv4Providers['ollamaforge-local-alt'].api, 'openai-completions');
assert.equal(kv4Providers['ollamaforge-local-alt'].timeoutMs, MLX_KV4_OUTPUT_TIMEOUT_MS);
assert.throws(() => parseHarnessArgs(['launch', '--base-url', 'http://localhost:3081/v1',
  '--extra-model', 'other', '--extra-context', '131072', '--extra-base-url', 'https://example.org/v1']), /loopback/);
assert.equal(kv4Providers['ollamaforge-local'].streamIdleTimeoutMs, INFERENCE_TIMEOUT_MS);
assert.equal(kv4Providers['ollamaforge-local-alt'].streamIdleTimeoutMs, MLX_KV4_OUTPUT_TIMEOUT_MS);
assert.deepEqual(kv4Providers['ollamaforge-local-alt'].retryPolicy.retryableCodes, ['RATE_LIMIT', 'EMPTY_RESPONSE']);
const preferred = { ...alternate, defaultModel: MLX_KV4_MODEL,
  additionalModels: [{ ...alternate.additionalModels[0], model: MLX_KV4_MODEL }] };
const preferredPatch = buildHarnessPatch(preferred);
assert.deepEqual(preferredPatch[1].config, { provider: 'ollamaforge-local-alt', model: MLX_KV4_MODEL });
assert.deepEqual(preferredPatch[0], kv4Patch[0]);
assert.deepEqual(preferredPatch[3], kv4Patch[3]);
assert.equal(resolveHarnessOptions(parseHarnessArgs(['launch']), preferred)['default-model'], MLX_KV4_MODEL);
assert.equal(resolveHarnessOptions(parseHarnessArgs(['launch', '--default-model', 'main']), preferred)['default-model'], 'main');
assert.equal(resolveHarnessOptions({ command: 'connect', model: 'new-provider-model' }, preferred)['default-model'], undefined);
assert.throws(() => buildHarnessPatch({ ...preferred, defaultModel: 'missing' }), /Default model/);
assert.deepEqual(buildHarnessPatch({ ...selectable, defaultModel: 'long' })[1].config,
  { provider: 'ollamaforge-local', model: 'long' });
const mixedInputs = await discoverConnection({
  'base-url': 'http://localhost:9999/v1', model: 'long', context: 131072,
  'extra-model': 'short', 'extra-context': 65536,
}, async () => ({ data: [
  { id: 'long', input_modalities: ['text'] },
  { id: 'short', input_modalities: ['text', 'image'] },
] }));
assert.deepEqual(buildHarnessPatch(mixedInputs)[0].config.providers['ollamaforge-local'].models.map(model => model.input),
  [['text'], ['text', 'image']], 'A vision fallback does not send screenshots to the text-only default.');
const dflashBase = 'huihui-qwen3.8-27b-abliterated-mlx-dflash2-128k';
const dflashPair = buildHarnessPatch({ ...savedConnection, model: dflashBase + ':latest', contextWindow: 131072,
  additionalModels: [{ model: dflashBase + '-t02:latest', contextWindow: 131072 }] });
const [regular, colder] = dflashPair[0].config.providers['ollamaforge-local'].models;
assert.doesNotMatch(regular.name, /低温/);
assert.match(colder.name, /低温 0\.2.*DFlash2.*128K/);
assert.equal(dflashPair[1].config.model, regular.id);
const [originalPolicy, colderPolicy] = dflashPair[3].config.modelPolicies;
assert.deepEqual(colderPolicy, { ...originalPolicy, model: colder.id });
assert.equal(originalPolicy.thresholdRatio, 0.8);
await assert.rejects(() => discoverConnection({
  'base-url': 'http://localhost:9999/v1', model: 'short', context: 65536,
  'extra-model': 'missing', 'extra-context': 131072,
}, async () => ({ data: [{ id: 'short' }] })), /Extra model/);
console.log('PASS: DeepSeek Harness local endpoint validation, installed-model discovery, 128K capacity, non-vision declaration and isolated profile patch. No runtime download or inference in unit tests.');

async function outgoingTools(request, project) {
  const [body] = await Array.fromAsync(withToolView(async function* () {
    await Promise.resolve();
    yield projectLocalTools(JSON.stringify(request));
  }, project));
  return JSON.parse(body);
}

const writeSchema = { name: 'write', parameters: { properties: { content: { type: 'string' } } } };
const chat = { messages: [], tools: [{ type: 'function', function: writeSchema }] };
const responses = { input: [], tools: [{ type: 'function', ...writeSchema }], tool_choice: 'auto', parallel_tool_calls: true };
const [encodedChat, wrapUp, filtered] = await Promise.all([
  outgoingTools(chat, tools => tools.map(encodeWriteSchema)),
  outgoingTools(responses, () => []),
  outgoingTools(responses, tools => tools.filter(tool => tool.name === 'write')),
]);
assert.deepEqual(encodedChat.tools[0].function.parameters.required, ['ending']);
assert.deepEqual(wrapUp, { input: [] });
assert.deepEqual(filtered, responses);
assert.equal(projectLocalTools(JSON.stringify(chat)), JSON.stringify(chat));
assert.equal(writeSchema.parameters.required, undefined);
const presetWithTime = {
  id: 'preset-standard',
  config: {
    plugins: [
      { id: 'time-context', name: '@deepseek-ai/dsh-time-context' },
      { id: 'other', name: '@deepseek-ai/dsh-other' },
    ],
  },
};
const tunedPreset = rewriteTimeContextTree(presetWithTime);
assert.equal(tunedPreset.config.plugins[0].config.refreshIntervalMs, LOCAL_TIME_CONTEXT_REFRESH_MS);
assert.equal(tunedPreset.config.plugins[1].config, undefined);
assert.equal(compactNativeDescription('Click against a target pid. ' + 'x'.repeat(300)), 'Click against a target pid.');
const compactedCua = compactNativeToolSchema({
  type: 'object',
  properties: {
    capture_mode: { type: 'string', description: 'DEPRECATED and ignored.' },
    pid: { type: 'integer', description: 'Target process id. ' + 'y'.repeat(200) },
  },
  required: ['pid'],
});
assert.equal('capture_mode' in compactedCua.properties, false);
assert.equal(compactedCua.properties.pid.description, 'Target process id.');
assert.deepEqual(compactedCua.required, ['pid']);
console.log('PASS: Concurrent local tool schemas and text-only wrap-up stay isolated across adapter requests.');
