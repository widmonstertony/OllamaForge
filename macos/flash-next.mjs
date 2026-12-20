// The installer copies this module and its local dependencies together.
import { remoteModels, supervise, watchController } from './router-watchdog.mjs';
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
    '--mtp', '--kv-quant', '8', '--mtp-head-kv-quant', '--qwen-gdn', '16',
    '--max-concurrent', '1', '--timeout', '1200', '--gpu-warm-secs', '0',
    '--prefix-cache-disk', '6GB', '--log-file', 'off', '--memory-budget-gb', '43',
    '--prefill-chunk-max', '2048', '--no-vision', '--no-prevent-sleep', '--no-update-check'];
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
  const upstream = await new Promise((resolve, reject) => {
    const call = http.request(url, {
      method: 'POST', signal, headers: { 'content-type': 'application/json', 'content-length': body.length,
        accept: 'text/event-stream, application/json' },
    }, resolve);
    call.setTimeout(1500000, () => call.destroy(new Error('Local request timed out')));
    call.on('error', reject);
    call.end(body);
  });
  res.writeHead(upstream.statusCode, { 'content-type': upstream.headers['content-type'] || 'application/json',
    'cache-control': 'no-store' });
  await pipeline(upstream, res);
}

async function systemModels() {
  try { return (await get(ollama + '/api/ps')).models; }
  catch (error) {
    if (error.cause?.code === 'ECONNREFUSED') return [];
    throw error; // An ambiguous system daemon state never authorizes a restart.
  }
}

export function createRouter(managed, runner = sushiRunner(managed), send = forward, idleMs = 120000,
  worker = harnessWorker({ folder: dir, flash, sushiArgs: serverArgs(os.homedir()) }),
  sharedModels = systemModels, generation = 0) {
  const waiting = new Set();
  let idle, active = 0, pending = Promise.resolve();
  function enqueue(fn) {
    const task = pending.then(fn);
    pending = task.catch(() => {});
    return task;
  }
  async function serve(req, res) {
    const port = req.socket.localPort;
    if (req.headers.origin || ![host + ':' + port, 'localhost:' + port].includes(req.headers.host)) {
      return json(res, 403, { error: 'Local clients only' });
    }
    const route = req.url.split('?')[0];
    if (req.method === 'GET' && route === '/health') {
      return json(res, 200, { service: 'ollamaforge-local', router: { pid: process.pid, generation }, flash, context: selector.contextWindow, loaded: runner.loaded(), active,
        monitor: worker.monitor?.(), harness: worker.status(), queued: waiting.has(req.headers['x-ollamaforge-harness']) });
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
    let body = Buffer.concat(parts), data;
    try { data = JSON.parse(body); } catch { return json(res, 400, { error: 'Invalid JSON' }); }
    const isFlash = data?.model === flash;
    if (!isFlash && !managed.has(data?.model)) return json(res, 404, { error: { message: 'Unknown local model' } });
    if (isFlash && route === '/v1/responses' && Array.isArray(data.tools)) {
      // Sushi rejects hosted search. Preserve native client functions and their schemas.
      data.tools = data.tools.filter(t => !['web_search', 'web_search_preview'].includes(t?.type));
      body = Buffer.from(JSON.stringify(data));
    }
    const requestId = req.headers['x-ollamaforge-harness'];
    const privateRequest = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(requestId);
    if (privateRequest) waiting.add(requestId);
    const controller = new AbortController();
    res.once('close', () => controller.abort());
    active++;
    clearTimeout(idle);
    try {
      await enqueue(async () => {
        waiting.delete(requestId);
        if (res.destroyed) return;
        const signal = controller.signal;
        if (!privateRequest) {
          await worker.stop();
          if (res.destroyed) return;
          if (isFlash) await runner.start();
          else await runner.stop();
          if (!res.destroyed) await send((isFlash ? sushi : ollama) + route, body, res, signal);
          return;
        }
        // This branch never unloads a model from the system Ollama daemon.
        // When another client already has this exact model loaded, share it
        // without acquiring any right to restart the daemon.
        if (runner.loaded()) await runner.stop();
        const loaded = await sharedModels();
        if (res.destroyed) return;
        if (loaded.length) {
          await worker.stop();
          if (!isFlash && loaded.some(m => m.name === data.model)) {
            if (!res.destroyed) await send(ollama + route, body, res, signal);
            return;
          }
          return json(res, 409, { error: { message: 'Shared Ollama is busy. Its models were left untouched.' } });
        }
        const url = await worker.start(data.model, signal);
        try {
          if (!res.destroyed) await send(url + route, body, res, signal);
        } finally {
          // An abandoned inference must not block the next queue entry. A
          // normal response also emits 'close', so check whether the complete response was sent.
          // No request is replayed here. Only Harness can authorize a retry.
          if (!res.writableEnded || res.statusCode >= 500) await worker.stop(true);
        }
      });
    } finally {
      waiting.delete(requestId);
      if (--active === 0 && (runner.loaded() || worker.status().loaded)) {
        idle = setTimeout(() => enqueue(async () => {
          if (active === 0) { await worker.stop(); await runner.stop(); }
        }), idleMs).unref();
      }
    }
  }
  const server = http.createServer((req, res) => serve(req, res).catch(error => {
    if (res.destroyed) return;
    if (!res.headersSent) json(res, 503, { error: { message: error.message } });
    else res.destroy();
  }));
  let connections = 0;
  server.on('connection', socket => {
    connections++;
    socket.once('close', () => connections--);
  });
  server.idle = () => active === 0 && connections === 0;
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
      const models = remoteModels();
      const { runner, worker } = models;
      const port = Number(process.argv[3]);
      const server = createRouter(managed, runner, forward, 120000, worker, systemModels, Number(process.argv[4]));
      server.listen(port, host);
      const stopWatching = process.argv[5] === 'launchd' && watchController({ port, models, idle: server.idle });
      for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, async () => {
        if (stopWatching) stopWatching();
        await server.shutdown();
        process.exit(0);
      });
    } else {
      const service = supervise({ script, launchd: process.ppid === 1, port: 11441, managed, flash, runner: sushiRunner(managed),
        worker: harnessWorker({ folder: dir, flash, sushiArgs: serverArgs(os.homedir()) }) });
      for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => service.close());
      await service.done;
    }
  }
}
