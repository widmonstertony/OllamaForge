import { macAdmission } from './macos/deepseek-models.mjs';
import { withModelSlot } from './src/harness/model-slot.mjs';
import { isDualStrata, strataAdmission } from './deepseek-dual-strata.mjs';
import { projectColdHistory } from './src/harness/deepseek-cold-view.mjs';
import { projectLocalTools } from './deepseek-local-tools.mjs';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { BACKSTOP_MS, monitoredFetch } from './src/harness/deepseek-stall.mjs';
import { createRequire, registerHooks } from 'node:module';

export const FLASH48_PROVIDER = 'ollamaforge-local-flash48';
export const FLASH48_MODEL = 'swift-1.5-qwen3.8-flash-next-abliterated-sushi-2bpw-128k';
export const FLASH48_URL = 'http://127.0.0.1:3095/v1';
export const PRIMARY_LOCAL_PROVIDER = 'ollamaforge-local';
export const ALTERNATE_LOCAL_PROVIDER = 'ollamaforge-local-alt';

export function agentRoute(agent) {
  return agent?.model?.current?.() ?? agent?.options;
}

export function localProvider(id) {
  return id === PRIMARY_LOCAL_PROVIDER || id === ALTERNATE_LOCAL_PROVIDER || id === FLASH48_PROVIDER;
}

export const INFERENCE_TIMEOUT_MS = 600_000;
export const MLX_KV4_MODEL = 'huihui-qwen3.8-27b-abliterated-mlx-kv4-128k';
export const MLX_KV4_OUTPUT_TIMEOUT_MS = 2_400_000;
const MLX_KV4_BODY_IDLE_MS = 90_000;

export function localInferenceFetch(connection, { Agent, fetch }, defaultFetch) {
  const strata = isDualStrata(connection) && strataAdmission(fetch);
  const admit = strata ? (url, start, signal) => withModelSlot(39080, () => strata(url, start, signal), signal)
    : process.platform === 'darwin' && macAdmission(connection, async (url, signal) => {
      const timeout = AbortSignal.timeout(3000);
      const response = await fetch(url, { redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
      if (!response.ok) throw Error('模型状态不可用 HTTP ' + response.status);
      return response.json();
    });
  const baseURL = connection.baseURL.replace(/\/$/, '');
  const chat = new URL(`${baseURL}/chat/completions`).href;
  const routes = new Map([connection, ...(connection.additionalModels ?? [])].flatMap(model => {
    if (!model.baseURL) return [];
    const url = new URL(model.baseURL);
    if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
      || url.username || url.password || url.search || url.hash) return [];
    const root = url.href.replace(/\/$/, '');
    return [[`${root}/chat/completions`, root], [`${root}/responses`, root]];
  }));
  if (connection.flash48 === FLASH48_MODEL) routes.set(FLASH48_URL + '/chat/completions', FLASH48_URL);
  const kv4URL = connection.additionalModels?.find(model => model.model === MLX_KV4_MODEL && model.baseURL)?.baseURL;
  // This is the OllamaForge MLX adapter and model, not arbitrary OpenAI
  // compatible servers. Leave the worker's hard-window fallback in place.
  const mlx = baseURL === 'http://127.0.0.1:3081/v1'
    && connection.model === 'qwen4-35b-a3b-4bit-abliterated'
    && Number.isInteger(connection.contextWindow) && connection.contextWindow > 0;
  // The SDK owns cancellation and retries. The HTTP parser must not cut off
  // cold starts or long prefills before those configured deadlines.
  const probes = new Agent({ pipelining: 0 });
  const monitoredDispatcher = new Agent({ headersTimeout: BACKSTOP_MS + 5000, bodyTimeout: BACKSTOP_MS + 5000 });
  const dispatcher = new Agent({ headersTimeout: INFERENCE_TIMEOUT_MS + 5_000, bodyTimeout: INFERENCE_TIMEOUT_MS + 5_000 });
  // The KV4 worker sends SSE comments during prefill. They count as wire
  // progress for Undici even though Harness only sees generated model events.
  const flashDispatcher = connection.flash48 === FLASH48_MODEL &&
    new Agent({ headersTimeout: BACKSTOP_MS + 5000, bodyTimeout: BACKSTOP_MS + 5000 });
  const kv4Dispatcher = kv4URL && new Agent({ headersTimeout: INFERENCE_TIMEOUT_MS + 5_000, bodyTimeout: MLX_KV4_BODY_IDLE_MS });
  return (input, init) => {
    const url = input instanceof URL ? input.href : input;
    if (init?.method !== 'POST' || !routes.has(url) || init.dispatcher) {
      return defaultFetch(input, init);
    }
    const options = { ...init, dispatcher: flashDispatcher && routes.get(url) === FLASH48_URL ? flashDispatcher : kv4Dispatcher && routes.get(url) === kv4URL ? kv4Dispatcher : dispatcher };
    if (mlx && url === chat && typeof options.body === 'string') {
      // Harness already maintains the durable conversation checkpoint. At
      // MLX's 75% default, a separate summary can re-prefill the same long
      // history twice before the streaming response has even been opened.
      const body = JSON.parse(options.body);
      if (body?.model === connection.model && !Object.hasOwn(body, 'context_management')) {
        body.context_management = [{ type: 'compaction', compact_threshold: connection.contextWindow }];
        options.body = JSON.stringify(body);
      }
    }
    const body = projectColdHistory(url, projectLocalTools(options.body));
    if (body !== options.body) {
      options.body = body;
      options.headers = new Headers(options.headers);
      options.headers.delete('content-length');
    }
    let queued;
    if (connection.privateWorker && routes.get(url) === 'http://127.0.0.1:11441/v1') {
      const requestId = randomUUID();
      const headers = new Headers(options.headers);
      headers.set('x-ollamaforge-harness', requestId);
      options.headers = headers;
      queued = async () => {
        const response = await fetch('http://127.0.0.1:11441/health', {
          headers: { 'x-ollamaforge-harness': requestId }, dispatcher: probes, signal: AbortSignal.timeout(2000), redirect: 'error',
        });
        const status = await response.json();
        if (!response.ok || status?.service !== 'ollamaforge-local') throw Error('Invalid router health response');
        return status.queued === true;
      };
    }
    const start = () => monitoredFetch(fetch, input, options, monitoredDispatcher, queued);
    return admit ? admit(routes.get(url), start, options.signal) : start();
  };
}

// Older per-session helpers live outside Git. Redirect only their exact
// former imports, without touching a helper, session, or user override.
export function installLegacyHelperPaths() {
  const runtime = new URL('./.runtime/', import.meta.url).href;
  const moved = new Map();
  for (const name of ['working-context', 'mlx-watchdog', 'silent-progress']) {
    const file = 'deepseek-' + name + '.mjs';
    const old = new URL(file, import.meta.url);
    if (!fs.existsSync(old)) moved.set(old.href, new URL('./src/harness/' + file, import.meta.url));
  }
  return registerHooks({resolve(specifier, context, next) {
    if (context.parentURL?.startsWith(runtime) && specifier.startsWith('../') && specifier.includes('deepseek-')) {
      const url = new URL(specifier, context.parentURL);
      const replacement = moved.get(new URL(url.pathname, url).href);
      if (replacement) return next(replacement.href + url.search + url.hash, context);
    }
    return next(specifier, context);
  }});
}

export function installLocalInferenceFetch(settingsURL, web = false) {
  if (web) installLegacyHelperPaths();
  const connection = JSON.parse(fs.readFileSync(settingsURL));
  // The opt-in Flash Next router may serve the primary provider for this launch.
  if (connection.inferenceURL) connection.baseURL = connection.inferenceURL;
  connection.privateWorker = web && process.platform === 'darwin';
  const require = createRequire(settingsURL);
  globalThis.fetch = localInferenceFetch(connection, require('undici'), globalThis.fetch);
}
