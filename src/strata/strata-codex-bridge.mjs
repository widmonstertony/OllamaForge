import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import http from 'node:http';
import fs from 'node:fs';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { describeContext, optimizeContext } from './strata-context.mjs';

export const STRATA_MODEL = 'qwen3.8-flash-next-iq3_s';
export const BRIDGE_BASE = 'http://127.0.0.1:11436/api/codex/v1';

function decode(body, encoding) {
  switch (encoding ?? 'identity') {
    case 'identity': return body;
    case 'zstd': return zlib.zstdDecompressSync(body);
    case 'gzip': return zlib.gunzipSync(body);
    case 'deflate': return zlib.inflateSync(body);
    case 'br': return zlib.brotliDecompressSync(body);
    default: throw new Error('Unsupported request compression.');
  }
}

async function startStrata() {
  const env = { ...process.env, PATH: path.dirname(process.execPath) + path.delimiter + process.env.PATH };
  delete env.PSModulePath;
  await promisify(execFile)(path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File',
      fileURLToPath(new URL('../../windows/Setup-Strata.ps1', import.meta.url)), '-RuntimeOnly'], { windowsHide: true, env, timeout: 600000 });
}

const managedWindows = base => process.platform === 'win32' && base === 'http://127.0.0.1:8080';

// Only the exact Strata model goes to Strata. Everything else retains Ollama's
// existing cloud/local routing. Never send the user's cloud credentials to Strata.
export function startBridge({ port = 11436, strataBase = 'http://127.0.0.1:8080', ollamaBase = 'http://127.0.0.1:11434',
  startOnDemand = managedWindows(strataBase) ? startStrata : undefined,
  gameLease = managedWindows(strataBase)
    ? new URL('../../.runtime/strata-game.pause', import.meta.url) : null } = {}) {
  let lastContext = null;
  let starting, validatedAt = 0;
  const probe = async () => {
    const response = await fetch(strataBase + '/health', { redirect: 'error', signal: AbortSignal.timeout(5000) });
    if (!response.ok) throw new Error('Strata not ready.');
    return response.json();
  };
  async function healthCheck() {
    if (starting) await starting;
    try { return await probe(); }
    catch (error) {
      if (!startOnDemand || error.cause?.code !== 'ECONNREFUSED') throw error;
      starting ??= startOnDemand().finally(() => { starting = null; });
      await starting;
      return probe();
    }
  }
  for (const base of [strataBase, ollamaBase]) {
    const url = new URL(base);
    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1') throw new Error('Upstreams must be loopback HTTP.');
  }
  const server = http.createServer(async (req, res) => {
    const json = (status, value) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(value));
    };
    if (req.url === '/health') return json(200, { status: 'ok', service: 'ollamaforge-strata-bridge', model: STRATA_MODEL, contextPolicy: 'desktop-v1', desktopControl: 'native-v1' });
    if (req.url === '/context' && req.method === 'GET') return json(200, { model: STRATA_MODEL, lastContext });
    if (!req.url?.startsWith('/api/codex/v1/')) return json(404, { error: { message: 'Unknown bridge endpoint.' } });
    try {
      const chunks = [];
      let length = 0;
      for await (const chunk of req) {
        length += chunk.length;
        if (length > 64 * 1024 * 1024) return json(413, { error: { message: 'Request exceeds 64 MiB.' } });
        chunks.push(chunk);
      }
      const raw = Buffer.concat(chunks);
      const decoded = raw.length ? decode(raw, req.headers['content-encoding']) : raw;
      let parsed = decoded.length ? JSON.parse(decoded) : null;
      const local = parsed?.model === STRATA_MODEL;
      if (local) {
        if (gameLease) {
          const marker = fs.statSync(gameLease, { throwIfNoEntry: false });
          const age = Date.now() - Math.floor(marker?.mtimeMs);
          if (age >= 0 && age < 30000) {
            return json(409, { error: { type: 'game_paused', message: 'Strata is paused for a game. Retry after exit or select a cloud model.' } });
          }
        }
        const before = describeContext(parsed);
        if (process.env.OLLAMAFORGE_STRATA_CONTEXT !== 'off') parsed = optimizeContext(parsed);
        lastContext = { at: new Date().toISOString(), before, after: describeContext(parsed), reasoningBudget: parsed.reasoning_budget_tokens ?? null };
        let health;
        try {
          health = await healthCheck();
          if (res.destroyed) return;
        } catch {
          return json(503, { error: { message: 'Strata is not ready. Start the Codex IQ3_S 128K preset.', type: 'bridge_error' } });
        }
        // A verified standby engine briefly advertises zero while weights load.
        const loading = health.model === STRATA_MODEL && health.loaded === false &&
          health.max_context === 0 && Date.now() - validatedAt < 600000;
        if (health.model === STRATA_MODEL && health.max_context === 131072) validatedAt = Date.now();
        else if (!loading) {
          validatedAt = 0;
          return json(409, { error: { message: `Expected ${STRATA_MODEL} at 128K; the loaded runtime reports ${health.model ?? 'no model'} at ${health.max_context ?? 0}. Start the matching preset.`, type: 'model_mismatch' } });
        }
      }
      const suffix = req.url.slice('/api/codex/v1'.length);
      const target = new URL(local ? `/v1${suffix}` : req.url, local ? strataBase : ollamaBase);
      const headers = { ...req.headers, host: target.host };
      for (const key of ['connection', 'transfer-encoding', 'content-length']) delete headers[key];
      let body = raw;
      if (local) {
        for (const key of Object.keys(headers)) {
          if (!['content-type', 'accept', 'user-agent'].includes(key)) delete headers[key];
        }
        // Keep all user/assistant messages and tool arguments. The local context
        // profile bounds tool results and optional app schemas; cloud is byte-exact.
        parsed.store = false;
        body = Buffer.from(JSON.stringify(parsed));
        headers['content-type'] = 'application/json';
      }
      if (body.length) headers['content-length'] = String(body.length);
      process.stdout.write(`${new Date().toISOString()} model=${parsed?.model ?? '-'} route=${local ? 'strata' : 'ollama-gateway'}\n`);
      const upstream = http.request(target, { method: req.method, headers, timeout: 600_000 }, (response) => {
        const responseHeaders = { ...response.headers };
        delete responseHeaders.connection;
        delete responseHeaders['transfer-encoding'];
        res.writeHead(response.statusCode ?? 502, responseHeaders);
        response.pipe(res);
        response.on('error', (error) => res.destroy(error));
      });
      upstream.on('timeout', () => upstream.destroy(new Error('Upstream timed out.')));
      upstream.on('error', (error) => {
        if (res.headersSent) return res.destroy(error);
        json(502, { error: { message: error.message, type: 'bridge_error' } });
      });
      res.on('close', () => { if (!res.writableEnded) upstream.destroy(); });
      upstream.end(body);
    } catch (error) {
      if (!res.headersSent) json(400, { error: { message: error.message, type: 'bridge_error' } });
      else res.destroy(error);
    }
  });
  server.on('upgrade', (_req, socket) => {
    socket.end('HTTP/1.1 426 Upgrade Required\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
  });
  server.listen(port, '127.0.0.1');
  return server;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  startBridge().on('listening', () => console.log(`OllamaForge Strata bridge ready: ${BRIDGE_BASE}`));
}
