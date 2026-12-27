// The installer copies this module and its local dependencies together.
import { runRouter, supervise } from './router-watchdog.mjs';
import { harnessWorker } from './harness-worker.mjs';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { pipeline } from 'node:stream/promises';

const dir = path.dirname(fileURLToPath(import.meta.url));
const { repo, selector } = JSON.parse(fs.readFileSync(path.join(dir, 'flash-next.json')));
const host = '127.0.0.1';
const sushi = 'http://127.0.0.1:11442';
const ollama = 'http://127.0.0.1:11434';
const flash = selector.id;

export function serverArgs(home) {
  return ['serve', '--model', path.join(home, '.sushi', 'models', repo),
    '--alias', flash, '--host', host, '--port', '11442',
    '--ctx-size', String(selector.contextWindow), '--max-tokens', String(selector.maxTokens),
    '--mtp', '--kv-quant', '4', '--mtp-head-kv-quant', '--qwen-gdn', '16',
    '--max-concurrent', '1', '--timeout', '1200', '--gpu-warm-secs', '60',
    '--prefix-cache-disk', '6GB', '--log-file', 'off', '--memory-budget-gb', '43',
    '--ssd-prefetch', 'auto', '--expert-cache-bias', 'auto',
    '--prefill-chunk-max', '2048', '--preserve-thinking', 'off', '--no-vision', '--no-prevent-sleep', '--no-update-check'];
}

async function get(url, timeout = 3000) {
  const r = await fetch(url, { signal: AbortSignal.timeout(timeout), redirect: 'error' });
  if (!r.ok) throw new Error('Local endpoint returned HTTP ' + r.status);
  return r.json();
}

export async function releaseOllama(managed, read = get, post = fetch) {
  const ps = await read(ollama + '/api/ps').catch(error => {
    if (error.cause?.code === 'ECONNREFUSED') return { models: [] };
    throw error;
  });
  if (ps.models.some(m => !managed.has(m.name))) throw new Error('Another Ollama model is loaded. Retry after it unloads.');
  for (const { name } of ps.models) {
    const r = await post(ollama + '/api/generate', {
      method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: name, keep_alive: 0, stream: false }), signal: AbortSignal.timeout(30000),
    });
    if (!r.ok) throw new Error('Could not unload Ollama model');
    await r.text();
  }
  if (!ps.models.length) return;
  for (let i = 0; i < 30; i++) {
    if (!(await read(ollama + '/api/ps')).models.length) return;
    await delay(500);
  }
  throw new Error('Ollama is still busy');
}

function sushiRunner(managed) {
  let child;
  async function stop() {
    if (!child) return;
    const current = child;
    const done = once(current, 'exit');
    current.kill('SIGTERM');
    const timer = setTimeout(() => current.kill('SIGKILL'), 12000);
    try { await done; } finally { clearTimeout(timer); }
  }
  async function start() {
    if (child) return;
    await releaseOllama(managed);
    const proc = spawn(path.join(dir, 'sushi-macos-arm64/sushi'), serverArgs(os.homedir()), {
      cwd: dir, stdio: 'ignore',
    });
    child = proc;
    const clear = () => { if (child === proc) child = undefined; };
    proc.once('exit', clear);
    proc.once('error', clear);
    const deadline = Date.now() + 180000;
    while (Date.now() < deadline && child === proc) {
      const models = await get(sushi + '/v1/models', 1000).catch(() => null);
      if (models?.data?.some(x => x.id === flash) && child === proc) return;
      await delay(500);
    }
    await stop();
    throw new Error('Flash Next failed to start. Check free memory and the installed Sushi pack.');
  }
  return { start, stop, loaded: () => Boolean(child) };
}

function json(res, status, data) {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(data));
}

export function catalogServer(file) {
  return http.createServer((req, res) => {
    // Codex appends a client version to this URL.
    if (req.method !== 'GET' || req.url.split('?')[0] !== '/models') return res.writeHead(404).end();
    fs.readFile(file, (error, body) => {
      if (error) return res.writeHead(503).end();
      const etag = '"' + createHash('sha256').update(body).digest('hex') + '"';
      if (req.headers['if-none-match'] === etag) return res.writeHead(304, { etag }).end();
      res.writeHead(200, { etag, 'content-type': 'application/json', 'cache-control': 'no-cache' }).end(body);
    });
  });
}

async function forward(url, body, res, signal) {
  // Never relay client credentials or follow redirects. Stream long prefills and tool events.
  signal?.throwIfAborted?.();
  let call;
  const upstream = await new Promise((resolve, reject) => {
    let settled = false;
    const done = (fn, value) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      fn(value);
    };
    const onError = error => done(reject, error);
    const onClose = () => {
      // destroy(reason) can emit 'error' on a later tick, after the header
      // promise has already rejected. Keep the request covered until close.
      call.off('error', onError);
      if (!settled) done(reject, new Error('Local upstream closed before response'));
    };
    const onAbort = () => {
      const reason = signal.reason instanceof Error ? signal.reason : new Error('Client aborted');
      call.destroy(reason);
      done(reject, reason);
    };
    // Do not attach signal to http.request: on close-delimited SSE responses (e.g. Sushi's
    // Connection: close without Transfer-Encoding), destroying the client request socket
    // before pipeline() runs marks upstream complete/ended without emitting 'close', leaving
    // pipeline() hung forever. Abort the response stream explicitly during phase 2 instead.
    call = http.request(url, {
      method: 'POST', agent: false, headers: { 'content-type': 'application/json', 'content-length': body.length,
        accept: 'text/event-stream, application/json' },
    }, response => {
      if (settled) return response.destroy();
      done(resolve, response);
    });
    call.setTimeout(1500000, () => call.destroy(new Error('Local request timed out')));
    call.on('error', onError);
    call.once('close', onClose);
    signal?.addEventListener('abort', onAbort, { once: true });
    call.end(body);
  });
  const onCallError = error => {
    if (!upstream.destroyed) upstream.destroy(error);
  };
  const onStreamAbort = () => {
    const reason = signal.reason instanceof Error ? signal.reason : new Error('Client aborted');
    if (!upstream.destroyed) upstream.destroy(reason);
    if (!call.destroyed) call.destroy();
  };
  call.on('error', onCallError);
  signal?.addEventListener('abort', onStreamAbort, { once: true });
  try {
    if (res.destroyed || signal?.aborted) {
      // No pipeline error handler yet. Let finally close the streams without
      // emitting a second error on the response during the handoff.
      throw signal?.reason ?? new Error('Client closed before response');
    }
    res.writeHead(upstream.statusCode, { 'content-type': upstream.headers['content-type'] || 'application/json',
      'cache-control': 'no-store' });
    await pipeline(upstream, res, signal ? { signal } : {});
  } finally {
    signal?.removeEventListener('abort', onStreamAbort);
    call.off('error', onCallError);
    if (!upstream.destroyed && !upstream.readableEnded) upstream.destroy();
    if (!call.destroyed) call.destroy();
  }
}

async function systemModels() {
  try { return (await get(ollama + '/api/ps')).models; }
  catch (error) {
    if (error.cause?.code === 'ECONNREFUSED') return [];
    throw error; // An ambiguous system daemon state never authorizes a restart.
  }
}

// Only this pure step is repeated if a router process fails. Return bytes
// over IPC only when Sushi requires a modified request.
export function prepareRequest(managed, { route, body }) {
  let data;
  try { data = JSON.parse(body); }
  catch { return { status: 400, error: 'Invalid JSON' }; }
  const model = data?.model;
  if (model !== flash && !managed.has(model)) return { status: 404, error: { message: 'Unknown local model' } };
  if (model === flash && route === '/v1/responses' && Array.isArray(data.tools)) {
    const tools = data.tools.filter(t => !['web_search', 'web_search_preview'].includes(t?.type));
    if (tools.length !== data.tools.length) return { model, body: Buffer.from(JSON.stringify({ ...data, tools })) };
  }
  return { model };
}

export function createRouter(managed, runner = sushiRunner(managed), send = forward, idleMs = 900000,
  worker = harnessWorker({ folder: dir, flash, sushiArgs: serverArgs(os.homedir()) }),
  sharedModels = systemModels, routing) {
  const waiting = new Set();
  let dispatched;
  let idle, unloading = false, active = 0, pending = Promise.resolve();
  function enqueue(fn, signal) {
    let started = false;
    const task = pending.then(() => {
      if (signal?.aborted) return;
      started = true;
      return fn();
    });
    pending = task.catch(() => {});
    if (!signal) return task;
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (cb, value) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        cb(value);
      };
      // Release cancelled queued requests immediately; once running, wait for cleanup.
      const onAbort = () => { if (!started) finish(resolve); };
      if (signal.aborted) return finish(resolve);
      signal.addEventListener('abort', onAbort, { once: true });
      task.then(v => finish(resolve, v), e => finish(reject, e));
    });
  }
  async function serve(req, res) {
    const port = req.socket.localPort;
    if (req.headers.origin || ![host + ':' + port, 'localhost:' + port].includes(req.headers.host)) {
      return json(res, 403, { error: 'Local clients only' });
    }
    const route = req.url.split('?')[0];
    const requestId = req.headers['x-ollamaforge-harness'];
    const controller = new AbortController();
    const signal = controller.signal;
    res.once('close', () => {
      if (!res.writableFinished) controller.abort();
    });
    if (req.method === 'GET' && route === '/health') {
      // A running generation and its queue do not depend on the parser.
      // Their own Harness probes must not abort a healthy long prefill.
      const known = requestId && (dispatched === requestId || waiting.has(requestId));
      const state = !routing ? { router: { pid: process.pid, generation: 0 } }
        : known ? routing.snapshot() : await routing.health(signal);
      return json(res, 200, { service: 'ollamaforge-local', ...state, flash, context: selector.contextWindow,
        loaded: runner.loaded(), active, harness: worker.status(), queued: waiting.has(requestId) });
    }
    // Preserve older installations that serve the Codex catalog here too.
    if (req.method === 'GET' && route === '/models' && fs.existsSync(path.join(dir, 'models.json'))) {
      return json(res, 200, JSON.parse(fs.readFileSync(path.join(dir, 'models.json'))));
    }
    if (req.method === 'GET' && route === '/v1/models') {
      return json(res, 200, { object: 'list', data: [...managed, flash].map(id => ({ id, object: 'model', owned_by: 'local' })) });
    }
    if (req.method !== 'POST' || !['/v1/responses', '/v1/chat/completions'].includes(route)) {
      return json(res, 404, { error: 'Unknown route' });
    }
    let bytes = 0;
    const parts = [];
    for await (const part of req) {
      if ((bytes += part.length) > 64 * 1024 ** 2) return json(res, 413, { error: 'Too large' });
      parts.push(part);
    }
    const request = { route, body: Buffer.concat(parts) };
    const privateRequest = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(requestId);
    if (privateRequest) {
      waiting.add(requestId);
      signal.addEventListener('abort', () => waiting.delete(requestId), { once: true });
    }
    active++;
    clearTimeout(idle);
    try {
      await enqueue(async () => {
        waiting.delete(requestId);
        if (res.destroyed || signal.aborted) return;
        const plan = routing ? await routing.prepare(request, signal) : prepareRequest(managed, request);
        if (res.destroyed || signal.aborted) return;
        if (plan.status) return json(res, plan.status, { error: plan.error });
        const { model, body = request.body } = plan;
        const isFlash = model === flash;
        if (privateRequest) dispatched = requestId;
        if (!privateRequest) {
          await worker.stop();
          if (res.destroyed || signal.aborted) return;
          if (isFlash) await runner.start();
          else await runner.stop();
          if (!res.destroyed && !signal.aborted) await send((isFlash ? sushi : ollama) + route, body, res, signal);
          return;
        }
        // This branch never unloads a model from the system Ollama daemon.
        // When another client already has this exact model loaded, share it
        // without acquiring any right to restart the daemon.
        if (runner.loaded()) await runner.stop();
        const loaded = await sharedModels();
        if (res.destroyed || signal.aborted) return;
        if (loaded.length) {
          await worker.stop();
          if (!isFlash && loaded.some(m => m.name === model)) {
            if (!res.destroyed && !signal.aborted) await send(ollama + route, body, res, signal);
            return;
          }
          return json(res, 409, { error: { message: 'Shared Ollama is busy. Its models were left untouched.' } });
        }
        const url = await worker.start(model, signal);
        try {
          if (!res.destroyed && !signal.aborted) await send(url + route, body, res, signal);
        } finally {
          // An abandoned inference must not block the next queue entry. A
          // normal response also emits 'close', so check whether the complete response was sent.
          // No request is replayed here. Only Harness can authorize a retry.
          if (!res.writableEnded || res.statusCode >= 500) await worker.stop(true);
        }
      }, signal);
    } finally {
      if (dispatched === requestId) dispatched = undefined;
      waiting.delete(requestId);
      if (--active === 0 && (runner.loaded() || worker.status().loaded)) {
        idle = setTimeout(() => enqueue(async () => {
          if (active !== 0) return;
          unloading = true;
          try { await worker.stop(); await runner.stop(); }
          finally { unloading = false; }
        }), idleMs).unref();
      }
    }
  }
  const server = http.createServer((req, res) => serve(req, res).catch(error => {
    if (res.destroyed) return;
    if (!res.headersSent) json(res, 503, { error: { message: error.message } });
    else res.destroy();
  }));
  // The child checks live sockets itself against the kernel TCP table.
  server.idle = () => active === 0 && !unloading && !runner.loaded() && !worker.status().loaded;
  server.shutdown = async () => {
    server.close();
    await pending;
    await worker.stop();
    await runner.stop();
  };
  server.on('close', () => clearTimeout(idle));
  return server;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === 'catalog') {
    catalogServer(path.join(dir, 'models.json')).listen(11440, host);
  } else {
    const managed = new Set(JSON.parse(fs.readFileSync(path.join(dir, 'ollama.json'))));
    const script = fileURLToPath(import.meta.url);
    if (process.argv[2] === 'router-child' && process.send) {
      runRouter(request => prepareRequest(managed, request));
    } else {
      const service = supervise({ script, launchd: process.ppid === 1, port: 11441,
        createServer: routing => createRouter(managed, undefined, forward, 900000, undefined, systemModels, routing) });
      for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => service.close());
      await service.done;
    }
  }
}
