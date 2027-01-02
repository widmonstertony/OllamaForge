import { isDualStrata } from './deepseek-dual-strata.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { spawn, spawnSync, execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { installHarness } from './src/harness/deepseek-install.mjs';
import { localCompactionPolicy, rewriteCompactionTree } from './deepseek-compaction.mjs';
import { FLASH48_PROVIDER, FLASH48_MODEL, FLASH48_URL, ALTERNATE_LOCAL_PROVIDER, PRIMARY_LOCAL_PROVIDER, INFERENCE_TIMEOUT_MS, MLX_KV4_MODEL, MLX_KV4_OUTPUT_TIMEOUT_MS } from './deepseek-inference-fetch.mjs';
import { webTimeoutPatch } from './src/harness/deepseek-stall.mjs';
import { QWEN4_ABLITERATED, QWEN4_MODEL } from './deepseek-qwen4-tools.mjs';
import { wechatEntries } from './src/harness/deepseek-wechat-mcp.mjs';

export const DSH_VERSION = '0.4.0-rc.2';
export const DSH_PACKAGES = ['@deepseek-ai/dsh', '@deepseek-ai/dsh-computer-use', '@deepseek-ai/dsh-experimental-computer-use-cua-driver-native', '@deepseek-ai/dsh-browser-use', '@deepseek-ai/dsh-experimental-browser-use-chrome-devtools-mcp'];
export const ROOT = path.dirname(fileURLToPath(import.meta.url));
export const RUNTIME = path.join(ROOT, '.runtime', 'deepseek-harness');
const BIN = path.join(RUNTIME, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js');
const HOME = path.join(RUNTIME, 'home');
const PATCH = path.join(RUNTIME, 'ollamaforge.patch.yml');
const SETTINGS = path.join(RUNTIME, 'connection.json');
const LOCAL_KEY = 'OLLAMAFORGE_LOCAL_DSH_KEY';
const UNDICI_VERSION = '8.14.1';
const WEB_LOG = path.join(RUNTIME, 'web.stdout.log');
const WEB_PAUSED = path.join(RUNTIME, 'web.paused');

export function parseHarnessArgs(args) {
  const options = { command: args[0] ?? 'connect', port: 3080 };
  if (!['connect', 'launch', 'serve', 'recover', 'test', 'stop', 'shortcut', 'repair-workspace'].includes(options.command)) throw new Error('Use connect, launch, recover, test, stop, shortcut or repair-workspace.');
  for (let i = 1; i < args.length; i++) {
    const key = args[i];
    if (key === '--no-open') { options.noOpen = true; continue; }
    if (key === '--apply' && options.command === 'repair-workspace') { options.apply = true; continue; }
    if (!['--base-url', '--model', '--default-model', '--context', '--extra-model', '--extra-context', '--extra-base-url', '--tool-profile', '--browser-mode', '--api', '--port', '--workspace'].includes(key) || !args[i + 1]) throw new Error(`Invalid option: ${key}`);
    options[key.slice(2)] = args[++i];
  }
  options.port = Number(options.port);
  if (!Number.isInteger(options.port) || options.port < 1024 || options.port > 65535) throw new Error('Port must be 1024..65535.');
  for (const key of ['context', 'extra-context']) {
    if (options[key] != null && (!Number.isInteger(Number(options[key])) || Number(options[key]) < 4096)) throw new Error('Context must be an integer >=4096.');
  }
  if ((options['extra-model'] != null || options['extra-context'] != null || options['extra-base-url'] != null) &&
      (!options['base-url'] || !options['extra-model'] || !options['extra-context'])) {
    throw new Error('An extra model requires --base-url, --extra-model and --extra-context.');
  }
  if (options['tool-profile'] && options['tool-profile'] !== 'local-controls') throw new Error('Unsupported tool profile.');
  if (options['browser-mode'] && !['isolated', 'native'].includes(options['browser-mode'])) throw new Error('Browser mode must be isolated or native.');
  if (options.api && !['openai-responses', 'openai-completions'].includes(options.api)) throw new Error('Unsupported API protocol.');
  if (options['base-url']) validateLocalURL(options['base-url']);
  if (options['extra-base-url']) validateLocalURL(options['extra-base-url']);
  return options;
}

/** Preserve a configured connection on ordinary launch/test invocations. */
export function resolveHarnessOptions(options, saved = {}, explicitPort = false) {
  const changingConnection = ['base-url', 'model', 'context', 'api', 'extra-model', 'extra-context', 'extra-base-url', 'additionalModels']
    .some(key => options[key] != null);
  const previous = {};
  if (!changingConnection && saved.baseURL) {
    Object.assign(previous, {
      'base-url': saved.baseURL, model: saved.model, context: saved.contextWindow, api: saved.api,
    });
    if (saved.defaultModel) previous['default-model'] = saved.defaultModel;
    const extra = saved.additionalModels?.[0];
    if (extra) Object.assign(previous, { 'extra-model': extra.model, 'extra-context': extra.contextWindow });
    if (extra?.baseURL) previous['extra-base-url'] = extra.baseURL;
    if (saved.additionalModels?.length > 1) previous.additionalModels = saved.additionalModels.slice(1);
  }
  if (saved.toolProfile) previous['tool-profile'] = saved.toolProfile;
  if (saved.browserMode) previous['browser-mode'] = saved.browserMode;
  if (saved.workspace) previous.workspace = saved.workspace;
  const resolved = { ...previous, ...options };
  if (!explicitPort && saved.port != null) resolved.port = saved.port;
  return resolved;
}

export function savedHarnessOptions(options, explicitPort = false) {
  const saved = fs.existsSync(SETTINGS) ? JSON.parse(fs.readFileSync(SETTINGS, 'utf8')) : {};
  return resolveHarnessOptions(options, saved, explicitPort);
}

export function validateLocalURL(value) {
  const url = new URL(value);
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || url.username || url.password || url.search || url.hash) {
    throw new Error('Use an HTTP loopback model endpoint without credentials, query or fragment.');
  }
  return url.href.replace(/\/$/, '');
}

function isCompact(baseURL, model) {
  return baseURL === 'http://127.0.0.1:8084/v1' && model === 'qwen4-35b-a3b-compact';
}

function preferredAPI(baseURL, model) {
  return isCompact(baseURL, model) || (baseURL === 'http://127.0.0.1:8080/v1' && model === 'qwen3.8-flash-next-iq3_s')
    ? 'openai-completions' : 'openai-responses';
}

export function resolveProjectWorkspace(value, runtime = RUNTIME) {
  const directory = fs.realpathSync(value);
  if (!fs.statSync(directory).isDirectory()) throw new Error('Workspace must be an existing directory.');
  const reserved = fs.existsSync(runtime) ? fs.realpathSync(runtime) : path.resolve(runtime);
  const normalize = value => process.platform === 'win32' ? value.toLowerCase() : value;
  if (normalize(directory) === normalize(reserved) || normalize(directory).startsWith(normalize(reserved + path.sep))) {
    throw new Error('Select a real project outside the Harness runtime/test directory.');
  }
  return directory;
}

async function json(url, body) {
  const response = await fetch(url, { signal: AbortSignal.timeout(5000),
    ...(body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}) });
  if (!response.ok) throw new Error(`Local endpoint returned HTTP ${response.status}.`);
  return response.json();
}

export async function discoverConnection(options, read = json) {
  if (options['base-url']) {
    if (!options.model || !options.context) throw new Error('Custom endpoints require --model and --context.');
    const baseURL = validateLocalURL(options['base-url']);
    const listed = await read(`${baseURL}/models`);
    const byId = new Map((listed.data ?? []).map(item => [item.id, item]));
    const inputCapability = item => {
      const modalities = item?.input_modalities;
      return Array.isArray(modalities) ? { images: modalities.includes('image') } : {};
    };
    const additionalModels = [
      ...(options['extra-model'] ? [{ model: options['extra-model'], contextWindow: Number(options['extra-context']),
        ...(options['extra-base-url'] ? { baseURL: options['extra-base-url'] } : {}) }] : []),
      ...(options.additionalModels ?? []),
    ];
    const seen = new Set([options.model]);
    let alternateURL;
    let alternateModels;
    const validatedModels = [];
    for (const extra of additionalModels) {
      const endpoint = extra.baseURL ? validateLocalURL(extra.baseURL) : baseURL;
      if (endpoint !== baseURL) {
        if (alternateURL && alternateURL !== endpoint) throw new Error('Use one alternate local endpoint.');
        if (!alternateModels) {
          alternateURL = endpoint;
          const models = await read(`${endpoint}/models`);
          alternateModels = new Map((models.data ?? []).map(item => [item.id, item]));
        }
      }
      const model = (endpoint === baseURL ? byId : alternateModels).get(extra.model);
      if (isCompact(endpoint, extra.model)) {
        const health = await read(new URL('/health', endpoint).href);
        if (health.service !== 'strata' || health.model !== extra.model || health.max_context !== extra.contextWindow
            || (!model && health.loaded !== false)) throw new Error('Unexpected Compact model or context on port 8084.');
      } else if (!model) throw new Error('Extra model is not listed by this endpoint.');
      if (seen.has(extra.model)) throw new Error('Extra model must differ from the default model and other extra models.');
      if (!Number.isInteger(extra.contextWindow) || extra.contextWindow < 4096) throw new Error('Context must be an integer >=4096.');
      seen.add(extra.model);
      validatedModels.push({ model: extra.model, contextWindow: extra.contextWindow, ...(isCompact(endpoint, extra.model) ? { images: false } : inputCapability(model)),
        ...(endpoint !== baseURL ? { baseURL: endpoint } : {}) });
    }
    // Ordinary reconnects resolve to an explicit saved endpoint. Revalidate the
    // Strata capability rather than silently dropping screenshot support.
    let images, standby = false;
    if (baseURL === 'http://127.0.0.1:8080/v1' || isCompact(baseURL, options.model)) {
      const health = await read(new URL('/health', baseURL).href);
      if (health.service !== 'strata' || health.model !== options.model || !(Number(options.context) <= Number(health.max_context))) throw new Error('Saved Strata model or context no longer matches its health response.');
      images = health.images === true;
      standby = health.loaded === false;
    }
    if (!byId.has(options.model) && !standby) throw new Error('Selected model is not listed by this endpoint.');
    return { baseURL, model: options.model, contextWindow: Number(options.context), api: options.api ?? preferredAPI(baseURL, options.model),
      ...(images == null ? inputCapability(byId.get(options.model)) : { images }),
      ...(validatedModels.length ? { additionalModels: validatedModels } : {}) };
  }
  let strata;
  try { strata = await read('http://127.0.0.1:8080/health'); } catch { }
  if (strata?.service === 'strata' && strata.model && strata.max_context && (!options.model || options.model === strata.model)) {
    const baseURL = 'http://127.0.0.1:8080/v1';
    return { baseURL, model: strata.model, contextWindow: Number(strata.max_context), api: options.api ?? preferredAPI(baseURL, strata.model), images: strata.images === true };
  }
  const installed = (await read('http://127.0.0.1:11434/api/tags')).models?.map(item => item.name).filter(name => !name.endsWith(':cloud')) ?? [];
  const model = options.model ?? installed.find(name => /qwen.*(?:codex|27b)/i.test(name)) ?? installed[0];
  if (!model || !installed.includes(model)) throw new Error('No matching installed local model. Start Strata/Ollama or supply a custom loopback endpoint. No model was downloaded.');
  return { baseURL: 'http://127.0.0.1:11434/v1', model, contextWindow: Number(options.context ?? 32768), api: options.api ?? 'openai-completions' };
}

function harnessModelName(model) {
  if (isCompact(model.baseURL, model.model)) return '千问 4 Compact Abliterated · 128K · 高速';
  if (model.model === 'qwen3.8-flash-next-iq3_s' && model.baseURL === 'http://127.0.0.1:8080/v1')
    return '千问 3.8 Flash Next IQ3_S · 128K';
  const id = model.model.replace(/:latest$/, '');
  const details = model.modelDetails ?? {};
  let title = id;
  if (/^huihui-qwen3\.8-27b-abliterated(?:-|$)/i.test(id)) {
    title = 'Huihui Qwen 3.8 27B Abliterated';
    if (id.endsWith('-dflash2-128k-t02')) title += ' · 低温 0.2';
  } else if (QWEN4_ABLITERATED.test(id)) title = 'Qwen4 35B A3B Abliterated';
  else if (/^qwen3\.8(?:-codex(?:-|$)|:27b(?:-|$))/i.test(id)) title = 'Qwen 3.8 27B';
  else if (/^qwen3\.5(?:-codex-fast(?:-|$)|:9b(?:-|$))/i.test(id)) title = 'Qwen 3.5 9B';
  if (title === id && !model.modelDetails) return `${id} (local)`;
  const quantization = details.quantization_level?.toUpperCase();
  const quant = ['NVFP4', 'INT4'].includes(quantization) ? `${quantization}（4-bit）` : quantization ?? '量化未报告';
  const backend = model.model === QWEN4_MODEL && details.runner === 'mlx' ? 'MLX + MTP'
    : /dflash2/i.test(id) ? `${details.format === 'gguf' ? 'GGUF' : 'MLX'} + DFlash2`
      : /mlx/i.test(id) ? 'MLX' : details.format === 'gguf' ? 'GGUF' : details.runner ?? details.format;
  const context = model.contextWindow % 1024 === 0 ? `${model.contextWindow / 1024}K` : `${model.contextWindow} tokens`;
  return [title, quant, backend, context, model.images ? '截图视觉' : null, '本地'].filter(Boolean).join(' · ');
}

export function buildHarnessPatch(connection) {
  validateLocalURL(connection.baseURL);
  const models = [connection, ...(connection.additionalModels ?? [])];
  const alternate = models.filter(model => model.baseURL && model.baseURL !== connection.baseURL);
  const primary = models.filter(model => !alternate.includes(model));
  const alternateURL = alternate[0]?.baseURL;
  if (alternate.some(model => model.baseURL !== alternateURL)) throw new Error('Use one alternate local endpoint.');
  // Stored sessions and per-provider compaction policies refer to these IDs.
  // A new default changes the selection only, never the provider-to-URL mapping.
  const selected = models.find(entry => entry.model === (connection.defaultModel ?? connection.model));
  if (!selected) throw new Error('Default model must be one of the configured local models.');
  const selectedProvider = alternate.includes(selected) ? ALTERNATE_LOCAL_PROVIDER : PRIMARY_LOCAL_PROVIDER;
  const hasKV4Alternate = alternate.some(model => model.model === MLX_KV4_MODEL);
  const controls = connection.toolProfile === 'local-controls' ? [{ id: 'ollamaforge-local-controls', name: pathToFileURL(path.join(ROOT, 'deepseek-local-tools.mjs')).href }] : [];
  const ollamaResponses = connection.baseURL === 'http://127.0.0.1:11434/v1' && connection.api === 'openai-responses';
  const qwen4Tools = ollamaResponses && primary.some(model => QWEN4_ABLITERATED.test(model.model));
  const nativeBrowser = connection.browserMode === 'native';
  const endpointOf = model => model.baseURL ?? connection.baseURL;
  const usesCompactBudget = model => isCompact(endpointOf(model), model.model);
  const isStrata = model => usesCompactBudget(model) || endpointOf(model) === 'http://127.0.0.1:8080/v1';
  const strata = isStrata(connection);
  const strataTools = (usesCompactBudget(connection) || (strata && connection.model === 'qwen3.8-flash-next-iq3_s')) && !controls.length;
  const provider = (endpoint, available, displayName, images) => {
    const slow = endpoint === alternateURL && hasKV4Alternate;
    const timeoutMs = slow ? MLX_KV4_OUTPUT_TIMEOUT_MS : INFERENCE_TIMEOUT_MS;
    // The KV4 bridge accepts /chat/completions only, even when the
    // primary Ollama or Flash Next endpoint uses /responses.
    const api = slow ? 'openai-completions' : connection.api;
    const ollama = endpoint === 'http://127.0.0.1:11434/v1' && api === 'openai-responses';
    const extendedOutput = model => usesCompactBudget(model) || (ollama && model.contextWindow >= 131072);
    return {
      displayName, apiKeyEnv: LOCAL_KEY, api,
      ...(api === 'openai-completions' && preferredAPI(endpoint, available[0].model) === api
        ? { compat: { thinkingFormat: 'chat-template', chatTemplateKwargs: {
          enable_thinking: { $var: 'thinking.enabled' }, preserve_thinking: false,
        } } } : {}),
      ...(isStrata(available[0]) ? { reasoning: 'off' } : {}),
      baseURL: validateLocalURL(endpoint), timeoutMs, streamIdleTimeoutMs: timeoutMs,
      retryPolicy: { mode: 'normal', maxRetries: 1, ...(slow ? { retryableCodes: ['RATE_LIMIT', 'EMPTY_RESPONSE'] } : {}) },
      models: available.map(model => ({ id: model.model, name: harnessModelName(model), contextWindow: model.contextWindow,
        maxTokens: Math.min(extendedOutput(model) ? 16384 : 8192, Math.floor(model.contextWindow / 4)),
        input: (model.images ?? images) ? ['text', 'image'] : ['text'],
        reasoningEfforts: isStrata(model) ? { off: 'none', high: 'high' }
          : ollama && QWEN4_ABLITERATED.test(model.model)
            ? { off: 'none', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh' } : false })),
    };
  };
  return [
    { id: 'llm-pi-ai', config: { providers: {
      [PRIMARY_LOCAL_PROVIDER]: provider(connection.baseURL, primary, 'OllamaForge Local', connection.images),
      ...(alternateURL ? { [ALTERNATE_LOCAL_PROVIDER]: provider(alternateURL, alternate, 'OllamaForge Local · Alternate', false) } : {}),
    } } },
    { id: 'agent-default-model', config: { provider: selectedProvider, model: selected.model,
      ...(isStrata(selected) ? { reasoningEffort: 'off' } : {}) } },
    { insert: [
      ...controls,
      ...(qwen4Tools ? [{ id: 'ollamaforge-qwen4-tools', name: pathToFileURL(path.join(ROOT, 'deepseek-qwen4-tools.mjs')).href }] : []),
      ...(strataTools ? [{ id: 'ollamaforge-strata-tools', name: pathToFileURL(path.join(ROOT, 'deepseek-strata-tools.mjs')).href }] : []),
      { id: 'ollamaforge-computer-use', name: '@deepseek-ai/dsh-computer-use' },
      { id: 'ollamaforge-computer-driver', name: pathToFileURL(path.join(ROOT, 'deepseek-native-provider.mjs')).href,
        ...(nativeBrowser ? { config: { nativeBrowser: true } } : {}) },
      { id: 'ollamaforge-browser-use', name: '@deepseek-ai/dsh-browser-use' },
      ...(nativeBrowser ? [] : [
        { id: 'ollamaforge-chrome', name: '@deepseek-ai/dsh-experimental-browser-use-chrome-devtools-mcp', config: { mode: 'launch', headless: false } },
      ]),
      { id: 'ollamaforge-shell-loop-guard', name: pathToFileURL(path.join(ROOT, 'deepseek-shell-loop-guard.mjs')).href },
    ] },
    ...(strataTools ? [{ id: 'session-title-llm', disabled: true }] : []),
    { id: 'compaction-basic', config: {
      modelPolicies: models.map(model => {
        const policy = localCompactionPolicy(model.contextWindow);
        // Keep the smaller summary budget on Strata, independent of the response limit.
        if (isStrata(model)) {
          policy.thresholdRatio = 0.85;
          policy.maxTokens = Math.min(2048, Math.floor(model.contextWindow / 32));
          if (usesCompactBudget(model)) policy.headroomTokens = Math.min(policy.headroomTokens, 4096);
        }
        return { provider: alternate.includes(model) ? ALTERNATE_LOCAL_PROVIDER : PRIMARY_LOCAL_PROVIDER, model: model.model, ...policy };
      }),
    } },
  ];
}

function run(program, args, options = {}) {
  const result = spawnSync(program, args, { encoding: 'utf8', windowsHide: true, ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${path.basename(program)} failed (${result.status}): ${(result.stderr ?? '').slice(-3000)}`);
  return result;
}

function installPackages(stage, dependencies) {
  const npm = [process.env.npm_execpath, path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.resolve(path.dirname(process.execPath), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js')].find(file => file && fs.existsSync(file));
  if (!npm) throw new Error('Cannot find npm-cli.js beside Node. Run this command through npm run connect:deepseek.');
  run(process.execPath, [npm, 'install', '--prefix', stage, '--no-audit', '--no-fund', '--save-exact', '--package-lock',
    ...dependencies.map(([name, version]) => `${name}@${version}`)], { stdio: 'inherit' });
}

function environment() {
  const env = { ...process.env, DSH_HOME: HOME, [LOCAL_KEY]: 'local-endpoint-no-auth' };
  // Git's per-process config bundle belongs to the invoking client. Harness
  // filters inherited credential entries from tool processes. Passing the count
  // without its keys makes even read-only Git commands fail before they start.
  for (const key of Object.keys(env)) {
    if (/^GIT_CONFIG_(?:COUNT|(?:KEY|VALUE)_\d+)$/.test(key)) delete env[key];
  }
  return env;
}
function harnessArgs(profile, extra = []) {
  const transportURL = new URL('./deepseek-inference-fetch.mjs', import.meta.url).href;
  const preload = `import { installLocalInferenceFetch } from ${JSON.stringify(transportURL)};
installLocalInferenceFetch(new URL(${JSON.stringify(pathToFileURL(SETTINGS).href)}), ${profile === 'web'});`;
  return ['--import', `data:text/javascript,${encodeURIComponent(preload)}`, BIN, profile,
    '--patch', PATCH, '--patch', path.join(RUNTIME, `${profile}-guard.patch.yml`), ...extra];
}
function windowsBackground(action = []) {
  return windowsScript('windows/Start-DeepSeekHarness.ps1', action);
}
function windowsScript(script, action = []) {
  const env = { ...process.env };
  // A PowerShell 7 parent can otherwise hide Windows PowerShell 5.1 modules.
  delete env.PSModulePath;
  return run(path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(ROOT, script), ...action], { env, stdio: 'inherit' });
}

export function withDefaultHarnessLocale(rows = []) {
  if (!Array.isArray(rows)) throw new Error('Harness Web preferences must be a patch list.');
  const locale = rows.find(row => row?.id === 'locale');
  if (locale?.config?.preference) return rows;
  const configured = { ...locale, id: 'locale', name: '@deepseek-ai/dsh-client-locale',
    config: { ...locale?.config, preference: 'zh' } };
  return locale ? rows.map(row => row === locale ? configured : row) : [...rows, configured];
}

// Opt in per checkout. Keep discovery and the saved default on Ollama so
// an unavailable router cannot strand the next Harness launch.
export async function buildLaunchPatch(connection, { platform = process.platform, read = json,
  wechatFile = path.join(RUNTIME, 'wechat-mcp.json'),
  selectorFile = path.join(ROOT, '.runtime', 'flash-next', 'active-selector.json') } = {}) {
  const entries = buildHarnessPatch(connection);
  if (platform === 'darwin' && connection.toolProfile === 'local-controls') {
    const controls = entries.find(row => row.insert?.some(plugin => plugin.id === 'ollamaforge-local-controls'));
    controls.insert.push(...wechatEntries(wechatFile));
  }
  // Independently managed Sushi endpoint. Never repoint an existing provider.
  if (platform === 'darwin' && connection.baseURL === 'http://127.0.0.1:3081/v1' &&
      (connection.flash48 === FLASH48_MODEL || fs.existsSync(path.join(ROOT, '.runtime', 'flash48', 'verified-selector.json')))) {
    const profile = entries.find(row => row.id === 'llm-pi-ai').config.providers;
    profile[FLASH48_PROVIDER] = {
      displayName: 'OllamaForge · Sushi', api: 'openai-completions', apiKeyEnv: LOCAL_KEY,
      baseURL: FLASH48_URL, timeoutMs: 3600000, streamIdleTimeoutMs: 3600000,
      retryPolicy: { mode: 'normal', maxRetries: 1, retryableCodes: ['RATE_LIMIT'] },
      compat: { thinkingFormat: 'chat-template', chatTemplateKwargs: {
        enable_thinking: { $var: 'thinking.enabled' }, preserve_thinking: false,
      } },
      models: [{ id: FLASH48_MODEL, name: 'Qwen3.8 Flash-Next · Swift 1.5 Abliterated · Sushi 2bpw · 128K',
        contextWindow: 131072, maxTokens: 8192, input: ['text'], reasoningEfforts: {off:'none',high:'high'} }],
    };
    entries.find(row=>row.id==='compaction-basic').config.modelPolicies.push({
      provider: FLASH48_PROVIDER, model: FLASH48_MODEL, ...localCompactionPolicy(131072),
    });
  }
  if (platform !== 'darwin' || connection.baseURL !== 'http://127.0.0.1:11434/v1'
      || connection.api !== 'openai-responses' || !fs.existsSync(selectorFile)) return entries;
  const local = 'http://127.0.0.1:11441';
  const extra = JSON.parse(fs.readFileSync(selectorFile, 'utf8'));
  const status = await read(local + '/health').catch(() => null);
  if (status?.service !== 'ollamaforge-local' || status.flash !== extra.id
      || status.context !== 131072 || extra.contextWindow !== status.context) return entries;
  const provider = entries.find(row => row.id === 'llm-pi-ai').config.providers['ollamaforge-local'];
  const listing = await read(local + '/v1/models').catch(() => null);
  const available = new Set(listing?.data?.map(item => item.id));
  if (connection.additionalModels?.some(model => model.model === extra.id)) return entries;
  if (!available.has(extra.id) || provider.models.some(m => !available.has(m.id) || m.id === extra.id)) return entries;
  provider.baseURL = local + '/v1';
  provider.models.push(extra);
  entries.find(row => row.id === 'compaction-basic').config.modelPolicies.push({
    provider: 'ollamaforge-local', model: extra.id, ...localCompactionPolicy(extra.contextWindow),
  });
  return entries;
}

// Mid-turn time-context injections emit a synthetic role:"user" message every
// 10 minutes by default. With preserve_thinking=off on local Qwen templates,
// each injection shifts last_query_index and strips prior <think> blocks,
// wiping the KV prefix cache mid-turn. Keep step-1 injection while raising the
// mid-turn refresh interval to 2 hours.
export const LOCAL_TIME_CONTEXT_REFRESH_MS = 2 * 60 * 60 * 1000;

export function rewriteTimeContextTree(value, refreshIntervalMs = LOCAL_TIME_CONTEXT_REFRESH_MS) {
  if (Array.isArray(value)) return value.map(item => rewriteTimeContextTree(item, refreshIntervalMs));
  if (!value || Object.getPrototypeOf(value) !== Object.prototype) return value;
  if (value.id === 'time-context' && value.name === '@deepseek-ai/dsh-time-context') {
    return { ...value, config: { ...value.config, refreshIntervalMs } };
  }
  return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, rewriteTimeContextTree(child, refreshIntervalMs)]));
}

// The regular guard and compaction engine supersede the one-turn overlays at startup.
export function withoutTurnOverlay(rows) {
  const kept = rows.filter(row => {
    const item = row?.insert?.length === 1 ? row.insert[0] : undefined;
    return !['turn-checks', 'turn-compaction', 'turn-progress'].some(name => item?.id === 'ollamaforge-' + name &&
      item.name === pathToFileURL(path.join(ROOT, '.runtime', 'turn-guard', name + '.mjs')).href);
  });
  return kept.length === rows.length ? rows : kept;
}

function harnessSourceHash() {
  return createHash('sha256').update(fs.readFileSync(fileURLToPath(import.meta.url)))
    .update(fs.readFileSync(path.join(ROOT, 'deepseek-native-provider.mjs')))
    .update(fs.readFileSync(path.join(ROOT, 'src/harness/deepseek-stall.mjs')))
    .update(fs.readFileSync(path.join(ROOT, 'deepseek-compaction.mjs')))
    .update(fs.readFileSync(path.join(ROOT, 'src/harness/deepseek-migrate-session.mjs')))
    .update(fs.readFileSync(path.join(ROOT, 'deepseek-workspace.mjs')))
    .update(fs.readFileSync(path.join(ROOT, 'deepseek-local-tools.mjs')))
    .update(fs.readFileSync(path.join(ROOT, 'src/harness/deepseek-wechat-mcp.mjs')))
    .update(fs.readFileSync(path.join(ROOT, 'deepseek-qwen4-tools.mjs')))
    .update(fs.readFileSync(path.join(ROOT, 'deepseek-strata-tools.mjs')))
    .update(fs.readFileSync(path.join(ROOT, 'deepseek-shell-loop-guard.mjs')))
    .update(fs.readFileSync(path.join(ROOT, 'deepseek-dual-strata.mjs')))
    .update(fs.readFileSync(path.join(ROOT, 'macos/deepseek-models.mjs')))
    .update(fs.readFileSync(path.join(ROOT, 'src/harness/model-slot.mjs')))
    .update(fs.readFileSync(path.join(ROOT, 'deepseek-inference-fetch.mjs')))
    .update(fs.readFileSync(path.join(ROOT, 'src/harness/deepseek-cold-view.mjs')))
    .update(fs.readFileSync(path.join(ROOT, 'deepseek-turn-resume.mjs')))
    .update(fs.readFileSync(path.join(ROOT, 'deepseek-restart-guard.mjs')))
    .update(fs.readFileSync(path.join(ROOT, 'deepseek-progress', 'package.json')))
    .update(fs.readFileSync(path.join(ROOT, 'deepseek-progress', 'index.mjs')))
    .update(fs.readFileSync(path.join(ROOT, 'deepseek-progress', 'wechat-inbox.mjs')))
    .update(fs.readFileSync(path.join(ROOT, 'deepseek-progress', 'client.js')))
    .update(fs.readFileSync(path.join(ROOT, 'src/harness/deepseek-loop-breaker.mjs')))
    .update(fs.readFileSync(path.join(ROOT, 'deepseek-repeat-guard.mjs'))).digest('hex');
}

// A desktop click may bypass npm and the four --dump-config processes only
// when this exact checkout, runtime and composed profiles have passed setup.
export function desktopFingerprint(runtime) {
  const hash = createHash('sha256').update(runtime).update(process.version).update(harnessSourceHash());
  const files = ['connection.json', 'ollamaforge.patch.yml', 'web-guard.patch.yml', 'headless-guard.patch.yml',
    'package.json', 'node_modules/@deepseek-ai/dsh/lib/bin.js',
    ...[...DSH_PACKAGES, 'undici'].map(name => 'node_modules/' + name + '/package.json')];
  for (const name of ['home/profiles/web/cordis.patch.yml', 'home/profiles/headless/cordis.patch.yml']) {
    if (fs.existsSync(path.join(runtime, name))) files.push(name);
  }
  for (const name of files) {
    const data = fs.readFileSync(path.join(runtime, name));
    hash.update(name).update(String(data.length)).update(':').update(data);
  }
  return hash.digest('hex');
}

export function canReuseDesktop(runtime = RUNTIME) {
  try {
    if (['.installing', 'migration-request.json'].some(name => fs.existsSync(path.join(runtime, name)))) return false;
    const config = JSON.parse(fs.readFileSync(path.join(runtime, 'connection.json')));
    if (!fs.statSync(config.workspace).isDirectory() || (config.additionalModels?.length && !isDualStrata(config))) return false;
    if (!isCompact(config.baseURL, config.model) && !(config.baseURL === 'http://127.0.0.1:8080/v1'
        && config.model === 'qwen3.8-flash-next-iq3_s')) return false;
    return fs.readFileSync(path.join(runtime, 'desktop.ready'), 'utf8') === desktopFingerprint(runtime);
  } catch { return false; }
}

export async function connectHarness(options, {install = installPackages} = {}) {
  const connection = await discoverConnection(options);
  if (options['default-model']) connection.defaultModel = options['default-model'];
  if (connection.baseURL === 'http://127.0.0.1:11434/v1') {
    await Promise.all([connection, ...(connection.additionalModels ?? []).filter(model => !model.baseURL)].map(async model => {
      try {
        const info = await json('http://127.0.0.1:11434/api/show', { model: model.model });
        const fields = ['format', 'quantization_level', 'parameter_size', 'runner'];
        model.modelDetails = Object.fromEntries(fields.filter(key => typeof info.details?.[key] === 'string')
          .map(key => [key, info.details[key]]));
      } catch { /* Keep unknown quantization explicit rather than guessing from an alias. */ }
    }));
  }
  if (options['tool-profile']) connection.toolProfile = options['tool-profile'];
  if (options['browser-mode']) connection.browserMode = options['browser-mode'];
  const previous = fs.existsSync(SETTINGS) ? JSON.parse(fs.readFileSync(SETTINGS)) : {};
  const workspace = resolveProjectWorkspace(options.workspace ?? previous.workspace ?? ROOT);
  // JSON is valid YAML; no shared ~/.dsh profile, credential or Codex config is edited.
  const patch = JSON.stringify(await buildLaunchPatch(connection), null, 2) + '\n';
  if (JSON.parse(patch).find(row => row.id === 'llm-pi-ai').config.providers[FLASH48_PROVIDER])
    connection.flash48 = FLASH48_MODEL;
  const sourceHash = harnessSourceHash();
  const inferenceURL = JSON.parse(patch).find(row => row.id === 'llm-pi-ai').config.providers[PRIMARY_LOCAL_PROVIDER].baseURL;
  const settings = JSON.stringify({ ...connection, inferenceURL, port: options.port, workspace, sourceHash }, null, 2) + '\n';
  const dependencies = [...DSH_PACKAGES.map(name => [name, DSH_VERSION]), ['undici', UNDICI_VERSION]];
  const stop = () => stopHarness({ onlyIfIdle: true });
  await installHarness(RUNTIME, dependencies, {
    install, stop,
    async configure(upgraded) {
      if (!upgraded && fs.existsSync(SETTINGS) && (fs.readFileSync(SETTINGS, 'utf8') !== settings ||
          !fs.existsSync(PATCH) || fs.readFileSync(PATCH, 'utf8') !== patch)) await stop();
      writeHarnessProfiles(patch, settings, workspace);
      if (process.platform === 'win32') {
        const receipt = path.join(RUNTIME, 'desktop.ready');
        if (fs.existsSync(path.join(RUNTIME, 'migration-request.json'))) fs.rmSync(receipt, { force: true });
        else fs.writeFileSync(receipt, desktopFingerprint(RUNTIME));
      }
    },
  });
  const active = connection.additionalModels?.find(entry => entry.model === connection.defaultModel) ?? connection;
  console.log(`Connected DeepSeek Harness ${DSH_VERSION}: ${active.model}, ${active.contextWindow} tokens, ${active.baseURL ?? connection.baseURL}`);
  return connection;
}

function writeHarnessProfiles(patch, settings, workspace) {
  fs.mkdirSync(HOME, { recursive: true });
  fs.writeFileSync(PATCH, patch);
  fs.writeFileSync(SETTINGS, settings);
  const require = createRequire(path.join(RUNTIME, 'package.json'));
  const yaml = require('js-yaml');
  class JsExpression { constructor(code) { this.code = code; } }
  const schema = yaml.DEFAULT_SCHEMA.extend([new yaml.Type('tag:yaml.org,2002:js', {
    kind: 'scalar', construct: code => new JsExpression(code), instanceOf: JsExpression, represent: expression => expression.code,
  })]);
  // Seed the Host preference once, so an English browser cannot reset a fresh
  // deployment. Keep later language choices and all other Web preferences.
  const localeFile = path.join(HOME, 'profiles', 'web', 'cordis.patch.yml');
  const preferences = fs.existsSync(localeFile) ? yaml.load(fs.readFileSync(localeFile, 'utf8'), { schema }) ?? [] : [];
  const localized = withoutTurnOverlay(withDefaultHarnessLocale(preferences));
  if (localized !== preferences) {
    fs.mkdirSync(path.dirname(localeFile), { recursive: true });
    fs.writeFileSync(localeFile, yaml.dump(localized, { schema, noRefs: true, lineWidth: -1 }));
  }
  // Compose user customizations first, then patch every preset's isolated
  // engine. No upstream package files or unrelated preset fields are edited.
  const webSource = run(process.execPath, [BIN, 'web', '--patch', PATCH, '--dump-config'], { env: environment(), maxBuffer: 8 * 1024 * 1024 }).stdout;
  const webTree = yaml.load(webSource, { schema });
  const replacement = { ...JSON.parse(patch).find(row => row.id === 'compaction-basic'),
    name: pathToFileURL(path.join(ROOT, 'deepseek-compaction.mjs')).href };
  const presets = webTree.filter(row => row.name === '@deepseek-ai/dsh-agent-preset')
    .map(row => rewriteTimeContextTree(rewriteCompactionTree(row, replacement)));
  if (!presets.some(row => row.config?.id === 'standard')) throw new Error('Cannot locate the standard Web preset; refusing incomplete context tuning.');
  for (const [profile, id, dependency] of [['headless', 'headless-runner', 'headlessStartup'], ['web', 'web-runtime', 'webStartup']]) {
    const guards = [
      { id, inject: [dependency, 'ollamaforgeNativeReady', 'ollamaforgeRepeatGuardReady'] },
      { insert: [
        { id: 'ollamaforge-repeat-guide', name: '@deepseek-ai/dsh-repeat-tool-reminder',
          config: { include: ['bash', 'read'], thresholds: [2, 3] } },
        { id: 'ollamaforge-repeat-guard', name: pathToFileURL(path.join(ROOT, 'deepseek-repeat-guard.mjs')).href },
      ] },
    ];
    if (profile === 'headless') {
      // The patch loader treats "name" as a match condition, not a rename.
      const source = run(process.execPath, [BIN, profile, '--dump-config'], { env: environment() }).stdout;
      const original = yaml.load(source, { schema }).find(row => row.id === 'compaction-basic');
      if (original?.name !== '@deepseek-ai/dsh-compaction-basic') throw new Error('Cannot locate the headless compaction engine.');
      const local = rewriteCompactionTree(original, replacement);
      guards.push({ id: original.id, disabled: true }, { insert: [{ ...local, id: 'ollamaforge-headless-compaction' }] });
    }
    if (profile === 'web') {
      // DSH 0.3 ships a second CUA registry in the Web profile. Keep the
      // shared native adapter used by our Web and headless profiles.
      if (webTree.some(row => row.id === 'cua-runtime')) guards.push({ id: 'cua-runtime', disabled: true });
      if (process.platform === 'darwin') {
        guards.push(webTimeoutPatch(JSON.parse(patch).find(row => row.id === 'llm-pi-ai').config.providers));
        guards[0].inject.push('ollamaforgeTurnResumeReady');
        guards.push({ insert: [{ id: 'ollamaforge-turn-resume', name: pathToFileURL(path.join(ROOT, 'deepseek-turn-resume.mjs')).href }] });
      }
      guards[0].inject.push('ollamaforgeRestartGuardReady');
      guards.push({ insert: [{ id: 'ollamaforge-restart-guard', name: pathToFileURL(path.join(ROOT, 'deepseek-restart-guard.mjs')).href }] });
      guards.push({ insert: [{ id: 'ollamaforge-progress', name: pathToFileURL(path.join(ROOT, 'deepseek-progress', 'index.mjs')).href }] });
    }
    if (profile === 'web') guards.push({ insert: [{ id: 'ollamaforge-workspace', name: pathToFileURL(path.join(ROOT, 'deepseek-workspace.mjs')).href, config: { directory: workspace } }] }, ...presets);
    const migration = path.join(RUNTIME, 'migration-request.json');
    if (profile === 'web' && fs.existsSync(migration)) {
      guards[0].inject.push('ollamaforgeMigrationReady');
      guards.push({ insert: [{ id: 'ollamaforge-session-migration', name: pathToFileURL(path.join(ROOT, 'src/harness/deepseek-migrate-session.mjs')).href, config: { requestFile: migration } }] });
    }
    fs.writeFileSync(path.join(RUNTIME, `${profile}-guard.patch.yml`), yaml.dump(guards, { schema, noRefs: true, lineWidth: -1 }));
  }
  const composed = run(process.execPath, harnessArgs('headless', ['--dump-config']), { env: environment(), maxBuffer: 8 * 1024 * 1024 }).stdout;
  if (!composed.includes('ollamaforge-local')) throw new Error('Harness did not compose the local provider.');
  const entries = yaml.load(composed, { schema });
  if (!entries.find(row => row.id === 'compaction-basic')?.disabled ||
      !entries.some(row => row.id === 'ollamaforge-headless-compaction' && row.name === replacement.name)) {
    throw new Error('Harness did not compose the local compaction engine.');
  }
  const web = run(process.execPath, harnessArgs('web', ['--dump-config']), { env: environment(), maxBuffer: 8 * 1024 * 1024 }).stdout;
  const webEntries = yaml.load(web, { schema });
  for (const row of JSON.parse(patch).flatMap(entry => entry.insert ?? [])) {
    if (![entries, webEntries].every(profile => profile.some(plugin =>
      plugin.id === row.id && plugin.name === row.name && !plugin.disabled))) {
      throw new Error(`Missing Harness plugin in Web or headless profile: ${row.id}`);
    }
  }
}

export function serveHarness() {
  if (!fs.existsSync(SETTINGS) || !fs.existsSync(PATCH)) throw new Error('Run npm run connect:deepseek first.');
  const { port, toolProfile } = JSON.parse(fs.readFileSync(SETTINGS));
  const env = environment();
  env.OLLAMAFORGE_WECHAT_INBOX = process.platform === 'darwin' && toolProfile === 'local-controls'
    && wechatEntries(path.join(RUNTIME, 'wechat-mcp.json')).length ? '1' : '0';
  // Keep native stderr out of Windows PowerShell 5.1's NativeCommandError path.
  // These are UTF-8 logs; a fresh process also gets a fresh private startup URL.
  const stdout = fs.openSync(WEB_LOG, 'w', 0o600);
  if (process.platform === 'darwin') fs.fchmodSync(stdout, 0o600);
  const stderr = fs.openSync(path.join(RUNTIME, 'web.stderr.log'), 'w');
  let child;
  try { child = spawn(process.execPath, harnessArgs('web', ['--host', '127.0.0.1', '--port', String(port), '--no-open']), { env, stdio: ['ignore', stdout, stderr], windowsHide: true }); }
  finally { fs.closeSync(stdout); fs.closeSync(stderr); }
  child.on('error', error => { console.error(error.message); process.exitCode = 1; });
  child.on('exit', code => { process.exitCode = code ?? 1; });
  return child;
}

// Harness 0.3 authenticates plugin routes at the Web server before calling
// the restart guard. Use the launcher's normal loopback login for both paths.
async function localWebLogin(port) {
  const privateURL = getHarnessWebURL(port);
  const entry = await fetch(privateURL, { redirect: 'manual', signal: AbortSignal.timeout(2000) });
  const cookie = entry.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');
  await entry.body?.cancel();
  if (!cookie) throw new Error('Harness Web login failed. No restart was requested.');
  return { privateURL, cookie };
}

export async function launchHarness(options, { recovering = false } = {}) {
  if (process.platform === 'darwin' && !recovering) fs.rmSync(WEB_PAUSED, { force: true });
  if (process.platform === 'win32') {
    windowsBackground();
  } else {
    const existing = ownedUnixProcess({ tolerateStale: true });
    if (!existing) {
    const stdout = fs.openSync(WEB_LOG, 'a');
    const stderr = fs.openSync(path.join(RUNTIME, 'web.stderr.log'), 'a');
    try {
      const child = spawn(process.execPath, [fileURLToPath(import.meta.url), 'serve'], { cwd: ROOT, env: { ...environment(), OLLAMAFORGE_WEB_RECOVER: recovering ? '1' : '0' }, detached: true, stdio: ['ignore', stdout, stderr] });
      child.unref();
      fs.writeFileSync(path.join(RUNTIME, 'web.pid'), String(child.pid));
    } finally { fs.closeSync(stdout); fs.closeSync(stderr); }
    }
  }
  return waitForHarness(options);
}

export async function waitForHarness(options) {
  const url = `http://127.0.0.1:${options.port}`;
  // A cold Windows plugin/runtime load can exceed 40s. Keep the hidden
  // launcher alive until authenticated readiness, with a bounded five minutes.
  const deadline = Date.now() + 300000;
  while (Date.now() < deadline) {
    let readyURL;
    try {
      const { privateURL, cookie } = await localWebLogin(options.port);
      const response = await fetch(url, { headers: { cookie }, signal: AbortSignal.timeout(2000) });
      if (response.ok && /<html/i.test(await response.text())) {
        readyURL = privateURL;
      }
    } catch { }
    if (readyURL) {
      if (!options.noOpen) openBrowser(readyURL);
      console.log(`DeepSeek Harness ready: ${url} (local authentication enabled)`);
      return url;
    }
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  throw new Error('Harness Web UI did not become ready; inspect .runtime/deepseek-harness/web.stderr.log.');
}

function ownedUnixProcess({ tolerateStale = false } = {}) {
  const file = path.join(RUNTIME, 'web.pid');
  if (!fs.existsSync(file)) return null;
  const pid = Number(fs.readFileSync(file, 'utf8'));
  if (!Number.isInteger(pid) || pid <= 1) {
    if (tolerateStale) return null;
    throw new Error('Invalid Harness process receipt.');
  }
  const result = spawnSync('ps', ['-p', String(pid), '-o', 'args='], { encoding: 'utf8' });
  if (result.error) throw result.error;
  const command = result.stdout?.trim();
  if (!command) return null;
  if (command.endsWith(fileURLToPath(import.meta.url) + ' serve')) return pid;
  if (tolerateStale) return null;
  throw new Error('Harness PID belongs to another process; refusing to signal it.');
}

async function prepareIdleRestart(pid) {
  const settings = JSON.parse(fs.readFileSync(SETTINGS, 'utf8'));
  if (pid == null) {
    try {
      const probe = await fetch('http://127.0.0.1:' + settings.port, { signal: AbortSignal.timeout(10000) });
      await probe.body?.cancel();
    } catch (error) {
      if (error.cause?.code === 'ECONNREFUSED') return false;
      throw new Error('Cannot verify whether Harness is idle; retry after its tasks finish.', { cause: error });
    }
  }
  const keyFile = path.join(RUNTIME, 'restart.key');
  if (!fs.existsSync(keyFile)) throw new Error('The running Harness predates safe restart checks. Stop it explicitly after its tasks finish, then launch again.');
  const { cookie } = await localWebLogin(settings.port);
  const response = await fetch('http://127.0.0.1:' + settings.port + '/ollamaforge/prepare-restart', {
    method: 'POST', redirect: 'error', headers: {
      cookie,
      authorization: 'Bearer ' + fs.readFileSync(keyFile, 'utf8'),
      ...(pid == null ? {} : { 'x-ollamaforge-parent-pid': String(pid) }),
    },
    signal: AbortSignal.timeout(3000),
  });
  if (response.status === 409) throw new Error('Harness has a running task. Configuration was preserved; retry after it finishes.');
  if (!response.ok) throw new Error('Could not reserve an idle Harness restart. Stop it explicitly after its tasks finish.');
  const reserved = await response.json();
  if (pid != null && reserved.parentPid !== pid) throw new Error('Harness restart reservation belongs to another process.');
}

export async function stopHarness({ onlyIfIdle = false } = {}) {
  const pid = process.platform === 'win32' ? null : ownedUnixProcess();
  if (onlyIfIdle && (pid || process.platform === 'win32') && (await prepareIdleRestart(pid)) === false) return;
  if (process.platform === 'win32') windowsBackground(['-Stop']);
  else {
    if (!pid) return;
    process.kill(-pid, 'SIGTERM');
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      const state = spawnSync('ps', ['-p', String(pid), '-o', 'stat='], { encoding: 'utf8' });
      if (state.status !== 0 || state.stdout.trim().startsWith('Z')) return;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw new Error('Harness has not exited yet; configuration was preserved. Retry once it finishes shutting down.');
  }
}

export async function recoverHarness() {
  if (process.platform !== 'darwin') throw new Error('Harness background recovery is for macOS.');
  if (fs.existsSync(path.join(RUNTIME, '.installing')) || fs.existsSync(WEB_PAUSED) || !fs.existsSync(SETTINGS) || ownedUnixProcess({ tolerateStale: true })) return;
  const { port } = JSON.parse(fs.readFileSync(SETTINGS, 'utf8'));

  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Invalid saved Harness port.');
  // Do not start another server if something already answers on the saved port.
  try {
    const response = await fetch(`http://127.0.0.1:${port}`, { redirect: 'manual', signal: AbortSignal.timeout(2000) });
    await response.body?.cancel();
    return;
  } catch (error) {
    if (error.cause?.code !== 'ECONNREFUSED') throw error;
  }
  if (!fs.existsSync(WEB_PAUSED)) await launchHarness({ port, noOpen: true }, { recovering: true });
}

export function getHarnessWebURL(port) {
  const bytes = fs.readFileSync(WEB_LOG);
  const log = bytes.toString(bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf16le' : 'utf8').replace(/^\uFEFF/, '');
  const matches = log.matchAll(/^dsh web: (http:\/\/127\.0\.0\.1:\d+\/\?token=[A-Za-z0-9_-]+)\s*$/gm);
  const url = [...matches].at(-1)?.[1];
  if (!url || new URL(url).port !== String(port)) throw new Error('No matching private Harness startup URL yet.');
  return url;
}

function openBrowser(url) {
  if (process.platform === 'win32') run(path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'rundll32.exe'), ['url.dll,FileProtocolHandler', url]);
  else run(process.platform === 'darwin' ? 'open' : 'xdg-open', [url]);
}

export function testHarness() {
  const directory = fs.mkdtempSync(path.join(RUNTIME, 'live-test-'));
  const marker = `HARNESS_${Date.now()}_${Math.random().toString(16).slice(2)}`;
  fs.writeFileSync(path.join(directory, 'read-me.txt'), `The test marker is ${marker}.\n`);
  const result = run(process.execPath, harnessArgs('headless', ['--json', 'Read read-me.txt using the file read tool. Write its exact contents into result.txt using the file write tool, preserving the source file\'s single trailing LF newline. Then reply with the test marker you read.']), {
    cwd: directory, env: { ...environment(), DSH_HOME: path.join(directory, '.harness-home') }, timeout: 600000, maxBuffer: 4 * 1024 * 1024,
  });
  fs.writeFileSync(path.join(directory, 'events.jsonl'), result.stdout);
  fs.writeFileSync(path.join(directory, 'stderr.log'), result.stderr);
  const events = result.stdout.trim().split(/\r?\n/).map(line => JSON.parse(line));
  const calls = events.filter(event => event.type === 'tool_call');
  const final = events.findLast(event => event.type === 'final');
  const output = path.join(directory, 'result.txt');
  if (!calls.some(call => call.tool === 'read') || !calls.some(call => call.tool === 'write') || !fs.existsSync(output) || fs.readFileSync(output, 'utf8') !== fs.readFileSync(path.join(directory, 'read-me.txt'), 'utf8') || !final?.text?.includes(marker)) {
    throw new Error(`Harness failed the real read/write round-trip. Inspect ${directory}`);
  }
  console.log(`PASS: official DeepSeek Harness + local model read a fresh marker, wrote result.txt and replied with it. Evidence: ${directory}`);
}

export function runHarnessTask(task, cwd, sessionId) {
  const selection = sessionId ? ['--session-id', sessionId] : [];
  // Keep imports below the installed runtime and reuse the same home for
  // follow-up calls in the same test workspace.
  const key = createHash('sha256').update(fs.realpathSync(cwd)).digest('hex');
  const sessionHome = path.join(RUNTIME, 'headless-' + key);
  fs.mkdirSync(sessionHome, { recursive: true, mode: 0o700 });
  return new Promise((resolve, reject) => execFile(process.execPath, harnessArgs('headless', [...selection, '--json', task]), {
    cwd, env: { ...environment(), DSH_HOME: sessionHome }, windowsHide: true, timeout: 600000, maxBuffer: 8 * 1024 * 1024,
  }, (error, stdout, stderr) => {
    fs.writeFileSync(path.join(cwd, 'events.jsonl'), stdout);
    fs.writeFileSync(path.join(cwd, 'stderr.log'), stderr);
    if (error) reject(new Error(`Harness task failed: ${stderr.slice(-1800)}. Evidence: ${cwd}`));
    else resolve(stdout.trim().split(/\r?\n/).map(line => JSON.parse(line)));
  }));
}

export function auditControlEvents(events, id, receipts) {
  const calls = events.filter(event => event.type === 'tool_call');
  const nativeClick = calls.some(call => /cua_driver_native__click$/.test(call.tool));
  const nativeType = calls.some(call => /cua_driver_native__type_text$/.test(call.tool) && call.input?.text === `NATIVE_${id}`);
  const chromeClick = calls.some(call => /chrome-devtools-mcp__click$/.test(call.tool));
  const substituted = calls.some(call => /chrome-devtools-mcp__fill$/.test(call.tool) && call.input?.value?.includes(`NATIVE_${id}`));
  const unexpected = calls.some(call => call.tool !== 'load_tools' && (!/^(?:cua_driver_native__|mcp__chrome-devtools-mcp__)/.test(call.tool) || /__(?:evaluate_script|navigate_page)$/.test(call.tool)));
  const final = events.findLast(event => event.type === 'final');
  return { nativeClick, nativeType, chromeClick, substituted, unexpected,
    allPassed: !!(receipts.native?.passed && receipts.chrome?.passed && nativeClick && nativeType && chromeClick && !substituted && !unexpected && final?.text?.includes('NATIVE_AND_CHROME_PASS')) };
}

if (process.argv[1] && fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const parsed = parseHarnessArgs(process.argv.slice(2));
    const options = ['connect', 'launch', 'test'].includes(parsed.command)
      ? savedHarnessOptions(parsed, process.argv.includes('--port')) : parsed;
    if (options.command === 'shortcut') {
      if (process.platform !== 'win32') throw new Error('Desktop hotkeys are supported on Windows.');
      windowsScript('windows/Install-DeepSeekShortcut.ps1');
    } else if (options.command === 'repair-workspace') {
      if (process.platform !== 'win32') throw new Error('The directory-permission repair is for Windows only.');
      const saved = fs.existsSync(SETTINGS) ? JSON.parse(fs.readFileSync(SETTINGS)) : {};
      const workspace = resolveProjectWorkspace(options.workspace ?? saved.workspace ?? ROOT);
      windowsScript('windows/Repair-DeepSeekWorkspace.ps1', ['-Path', workspace, ...(options.apply ? ['-Apply'] : []), '-BackupDirectory', path.join(RUNTIME, 'recovery', 'workspace-permissions')]);
    } else if (options.command === 'serve') serveHarness();
    else if (options.command === 'recover') await recoverHarness();
    else if (options.command === 'stop') {
      if (process.platform === 'darwin' && fs.existsSync(RUNTIME)) fs.writeFileSync(WEB_PAUSED, '', { mode: 0o600 });
      await stopHarness();
    } else {
      await connectHarness(options);
      if (options.command === 'launch') await launchHarness(options);
      if (options.command === 'test') testHarness();
    }
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
