import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { withModelSlot } from '../src/harness/model-slot.mjs';
import { strataAdmission } from '../deepseek-dual-strata.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const strataModels = new Map([
  ['qwen3.8-flash-next-iq3_s', 'http://127.0.0.1:8080/v1'],
  ['qwen4-35b-a3b-compact', 'http://127.0.0.1:8084/v1'],
]);
const name = 'ollamaforge-hermes';
const execute = promisify(execFile);

async function ensure(model, url, signal, request) {
  const health = async () => {
    const response = await request(new URL('/health', url), {
      signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]), redirect: 'error',
    });
    const info = await response.json();
    if (!response.ok || info.service !== 'strata' || info.model !== model || info.max_context !== 131072)
      throw Error('本地端口与所选的 Strata 模型不匹配。');
  };
  try { await health(); return; }
  catch (error) { if (error.cause?.code !== 'ECONNREFUSED') throw error; }
  const windows = fs.existsSync(path.join(root, 'windows', 'Connect-DeepSeekQwen4.ps1')) ? 'windows' : '';
  const command = url === strataModels.get('qwen4-35b-a3b-compact')
    ? [path.join(root, windows, 'Connect-DeepSeekQwen4.ps1'), '-EnsureServiceOnly']
    : [path.join(root, 'Start-StrataBackground.ps1'), '-Once'];
  await execute('powershell.exe', ['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File', ...command],
    { cwd: root, windowsHide: true, timeout: 480000 });
  await health();
}

function gamePaused() {
  const lease = fs.statSync(path.join(root, '.runtime', 'strata-game.pause'), {throwIfNoEntry:false});
  return lease && Date.now() - lease.mtimeMs < 30000;
}

export function router({ key, request = fetch, paused = gamePaused, ready = ensure, models = strataModels,
  admission, context = () => 131072, owner = 'strata' } = {}) {
  if (!key || key.length < 32) throw Error('Missing local Hermes key');
  const queue = strataAdmission(request, paused);
  const admit = admission ?? ((target, start, signal) => withModelSlot(39080, () => queue(target, start, signal), signal));
  return createServer(async (req, res) => {
    const send = (status, body) => {
      if (!res.headersSent && !res.destroyed)
        res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(body));
    };
    const error = (status, message) => send(status, { error: { message, type: 'local_' + owner } });
    if (req.headers.host !== '127.0.0.1:' + req.socket.localPort || req.headers.origin ||
        req.headers.authorization !== 'Bearer ' + key) return error(403, 'Forbidden');
    if (req.method === 'GET' && req.url === '/health') return send(200, {service:name, root});
    if (req.method === 'GET' && req.url === '/v1/models')
      return send(200, { object:'list', data:[...models.keys()].map(id =>
        ({ id, object:'model', owned_by:owner, context_length:context(id) })) });
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') return error(404, 'Unsupported route');
    const ctrl = new AbortController();
    const {signal} = ctrl;
    res.on('close', () => { if (!res.writableFinished) ctrl.abort(); });
    try {
      const chunks = [];
      let size = 0;
      for await (const part of req) {
        size += part.length;
        if (size > 64 * 1024 * 1024) return error(413,'Request too large');
        chunks.push(part);
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const url = models.get(body?.model);
      if (!url || !Array.isArray(body.messages)) return error(400,'请选择已安装的千问模型。');
      const upstream = await admit(url, async () => {
        await ready(body.model, url, signal, request);
        signal.throwIfAborted();
        if (paused()) throw Error('游戏运行期间已暂停本地模型。');
        return request(url + '/chat/completions', { method:'POST', signal, redirect:'error',
          headers:{'Content-Type':'application/json'}, body:JSON.stringify(body) });
      }, signal);
      res.writeHead(upstream.status, { 'Content-Type':upstream.headers.get('content-type') || 'application/json',
        'Cache-Control':'no-store' });
      if (!upstream.body) return res.end();
      await pipeline(Readable.fromWeb(upstream.body), res, {signal});
    } catch (err) {
      if (signal.aborted) return;
      if (res.headersSent) return res.destroy();
      if (err instanceof SyntaxError) return error(400,'Invalid JSON');
      error(503, err.message.startsWith('游戏') ? err.message : owner === 'strata' ? '本地模型未就绪，请检查 Strata 服务和游戏状态。' : '本地模型未就绪　请核对模型服务状态');
      console.error(new Date().toISOString(), err.code || err.name, err.message.split('\n')[0].slice(0,200));
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const key = fs.readFileSync(path.join(process.env.HERMES_HOME, 'strata.key'), 'utf8').trim();
  router({key}).listen(8096,'127.0.0.1');
}
