import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { buildLaunchPatch } from './deepseek-harness.mjs';
import { QWEN4_MODEL } from './deepseek-qwen4-tools.mjs';
import { catalogServer, createRouter, releaseOllama, serverArgs } from './macos/flash-next.mjs';
import spec from './macos/flash-next.json' with { type: 'json' };

const args = serverArgs(os.homedir());
for (const [flag, value] of Object.entries({
  '--host': '127.0.0.1', '--ctx-size': '131072', '--prefix-cache-disk': '6GB',
  '--kv-quant': '4', '--memory-budget-gb': '43', '--gpu-warm-secs': '60',
  '--ssd-prefetch': 'auto', '--expert-cache-bias': 'auto', '--port': '11442',
  '--preserve-thinking': 'off',
})) assert.equal(args[args.indexOf(flag) + 1], value);
assert.ok(!args.includes('--prefix-cache-mem'), 'Keep RAM headroom for desktop apps on 64 GiB Macs.');
assert.ok(args.includes('--mtp') && args.includes('--mtp-head-kv-quant'));
const flash = spec.selector.id;
const managed = new Set([QWEN4_MODEL]);
let unload;
const ps = [{ models: [{ name: QWEN4_MODEL }] }, { models: [] }];
await releaseOllama(managed, async () => ps.shift(), async (url, { body }) => {
  assert.equal(url, 'http://127.0.0.1:11434/api/generate');
  unload = JSON.parse(body);
  return new Response('{}');
});
assert.deepEqual(unload, { model: QWEN4_MODEL, keep_alive: 0, stream: false });
await assert.rejects(releaseOllama(managed, async () => ({ models: [{ name: 'other' }] })), /Another/);
await releaseOllama(managed, async () => { throw new Error('offline', { cause: { code: 'ECONNREFUSED' } }); });

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-next-'));
const selectorFile = path.join(tmp, 'selector.json');
fs.writeFileSync(selectorFile, JSON.stringify(spec.selector));
const connection = { model: QWEN4_MODEL, api: 'openai-responses', contextWindow: 131072, baseURL: 'http://127.0.0.1:11434/v1' };
const calls = [];
let running = false;
const runner = {
  start() { running = true; calls.push('start'); },
  stop() { running = false; calls.push('stop'); },
  loaded: () => running,
};
const { promise: started, resolve } = Promise.withResolvers();
const { promise: finish, resolve: complete } = Promise.withResolvers();
const router = createRouter(managed, runner, async (url, body, response) => {
  const data = JSON.parse(body);
  if (data.model === flash) {
    assert.equal(url, 'http://127.0.0.1:11442/v1/responses');
    assert.deepEqual(data.tools, [{ type: 'function', name: 'exec_command' }]);
    resolve();
    await finish;
  } else {
    assert.equal(url, 'http://127.0.0.1:11434/v1/responses');
    assert.equal(data.tools.length, 3);
  }
  calls.push(data.model);
  response.end('ok');
}, 50);
const file = path.join(tmp, 'models.json');
fs.writeFileSync(file, '{"models":[]}');
const catalog = catalogServer(file);
async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return 'http://127.0.0.1:' + server.address().port;
}
try {
  const base = await listen(router);
  const catalogURL = await listen(catalog) + '/models?client_version=0.179.0';
  const initial = await fetch(catalogURL);
  assert.deepEqual(await initial.json(), { models: [] });
  const headers = { 'if-none-match': initial.headers.get('etag') };
  assert.equal((await fetch(catalogURL, { headers })).status, 304);
  fs.writeFileSync(file, JSON.stringify({ models: [flash] }));
  assert.deepEqual(await (await fetch(catalogURL, { headers })).json(), { models: [flash] });

  const opts = { selectorFile, platform: 'darwin', read: async url => (await fetch(base + new URL(url).pathname)).json() };
  const entries = await buildLaunchPatch(connection, opts);
  const provider = patch => patch[0].config.providers['ollamaforge-local'];
  assert.equal(provider(entries).baseURL, 'http://127.0.0.1:11441/v1');
  assert.deepEqual(provider(entries).models.at(-1), spec.selector);
  assert.equal(entries[1].config.model, QWEN4_MODEL);
  assert.ok(entries[2].insert.some(plugin => plugin.id === 'ollamaforge-qwen4-tools'));
  assert.equal(entries.at(-1).config.modelPolicies.at(-1).model, flash);
  for (const override of [{ platform: 'win32' }, { selectorFile: file + '.missing' },
    { read: async () => { throw new Error('offline'); } }, { read: async () => ({ flash, context: 4096 }) }]) {
    assert.equal(provider(await buildLaunchPatch(connection, { ...opts, ...override })).baseURL, connection.baseURL);
  }
  const strata = { ...connection, model: 'qwen3.8-flash-next-iq3_s', baseURL: 'http://127.0.0.1:8080/v1' };
  assert.equal(provider(await buildLaunchPatch(strata, opts)).baseURL, strata.baseURL);
  const tools = [{ type: 'web_search' }, { type: 'function', name: 'exec_command' }, { type: 'web_search_preview' }];
  const post = (model, headers) => fetch(base + '/v1/responses', {
    method: 'POST', headers, body: JSON.stringify({ model, tools }), signal: AbortSignal.timeout(5000),
  });
  assert.equal((await post('gpt-cloud')).status, 404);
  assert.equal((await post(flash, { origin: 'https://example.org' })).status, 403);
  const first = post(flash);
  await Promise.race([started, first.then(() => assert.fail('Flash did not reach the test backend'))]);
  const second = post(QWEN4_MODEL);
  await delay(20);
  assert.deepEqual(calls, ['start']);
  complete();
  for (const response of await Promise.all([first, second])) assert.equal(await response.text(), 'ok');
  assert.deepEqual(calls, ['start', flash, 'stop', QWEN4_MODEL]);
  assert.equal(await (await post(flash)).text(), 'ok');
  await delay(120);
  assert.equal(running, false);
} finally {
  complete();
  router.close();
  catalog.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}
// Exercise the real transport on every OS, without launching a model process.
const backend = http.createServer(async (req, res) => {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  const { mode } = JSON.parse(raw);
  if (mode === 'prefill') return; // keep the socket open without sending headers
  if (mode === 'chunked' || mode === 'close-delimited') {
    if (mode === 'close-delimited') {
      res.useChunkedEncodingByDefault = false;
      res.shouldKeepAlive = false;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: partial\n\n');
    return;
  }
  if (mode === 'reset') return res.destroy();
  res.end('ok');
});
const backendURL = await listen(backend);
let retired = 0;
const worker = {
  start: async () => backendURL,
  stop: async abandoned => { if (abandoned) retired++; },
  status: () => ({ loaded: false }),
};
const live = createRouter(managed, runner, undefined, 30_000, worker, async () => []);
try {
  const base = await listen(live);
  const request = (mode, signal = AbortSignal.timeout(5000)) => fetch(base + '/v1/responses', {
    method: 'POST', headers: { 'x-ollamaforge-harness': randomUUID() },
    body: JSON.stringify({ model: flash, mode }), signal,
  });
  for (const mode of ['prefill', 'chunked', 'close-delimited']) {
    const before = retired;
    const stop = new AbortController();
    const received = once(backend, 'request', { signal: AbortSignal.timeout(5000) });
    const pending = request(mode, stop.signal);
    const [incoming, response] = await received;
    if (!incoming.readableEnded) await once(incoming, 'end', { signal: AbortSignal.timeout(5000) });
    const closed = once(response, 'close', { signal: AbortSignal.timeout(5000) });
    if (mode !== 'prefill') {
      const reader = (await pending).body.getReader();
      assert.match(new TextDecoder().decode((await reader.read()).value), /partial/);
    } else {
      assert.equal(response.headersSent, false);
    }
    stop.abort();
    if (mode === 'prefill') await assert.rejects(pending, { name: 'AbortError' });
    assert.equal(await (await request('retry')).text(), 'ok');
    await closed;
    assert.equal(retired, before + 1);
    assert.equal((await (await fetch(base + '/health')).json()).active, 0);
  }
  assert.equal((await request('reset')).status, 503);
  assert.equal(await (await request('retry')).text(), 'ok');
} finally {
  backend.closeAllConnections();
  backend.close();
  live.closeAllConnections();
  await live.shutdown();
}
console.log('PASS: Flash Next catalog, local-only switching, cache policy, idle release and Harness fallback.');
console.log('PASS: Flash Next cancellation before headers and during SSE, upstream reset and queue recovery.');
