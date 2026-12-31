import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createRouter, serverArgs } from '../macos/flash-next.mjs';
import { inspectListener } from '../macos/tcp-listener.mjs';
import { commandFor, harnessWorker } from '../macos/harness-worker.mjs';
import spec from '../macos/flash-next.json' with { type: 'json' };

if (process.platform === 'win32') process.exit(0);
const flash = spec.selector.id;
const config = { folder: process.cwd(), flash, sushiArgs: serverArgs('/test') };
const sushi = commandFor(config, flash, 51188);
assert.equal(sushi.args[sushi.args.indexOf('--port') + 1], '51188');
assert.equal(config.sushiArgs[config.sushiArgs.indexOf('--port') + 1], '11442');
const fixture = `
const http = require('node:http');
const [model,port] = process.argv.slice(1);
process.on('SIGTERM', () => {});
http.createServer(async (req, res) => {
  if (req.method === 'GET') return res.end(JSON.stringify({data:[{id:model}]}));
  let raw = '';
  for await (const part of req) raw += part;
  const { mode } = JSON.parse(raw);
  if (mode === 'stall') { res.write('partial'); return; }
  res.end(String(process.pid));
}).listen(Number(port), '127.0.0.1');`;
const children = [];
const worker = harnessWorker(config, {
  command: (_, model, port) => ({ binary: process.execPath, args: ['-e', fixture, model, String(port)] }),
  verify: async (child, port) => {
    children.push(child);
    if (process.platform !== 'darwin') return true;
    assert(!await inspectListener(process.pid, port, false), 'The parent cannot claim the worker listener.');
    return inspectListener(child.pid, port, false);
  },
  graceMs: 80, readyMs: 5000,
});
const { promise: admitted, resolve: entered } = Promise.withResolvers();
const { promise: release, resolve: unblock } = Promise.withResolvers();
const model = 'test-local';
let shared = [], sharedCalls = 0;
const stock = { loaded: () => false, stop: async () => {}, start: async () => assert.fail('Codex Sushi must stay separate') };
const router = createRouter(new Set([model]), stock, async (url, body, res, signal) => {
  if (url.startsWith('http://127.0.0.1:11434/')) {
    sharedCalls++;
    if (JSON.parse(body).mode === 'codex') { entered(); await release; }
    res.end('shared');
    return;
  }
  const r = await fetch(url, { method: 'POST', body, signal });
  for await (const chunk of r.body) res.write(chunk);
  res.end();
}, 30_000, worker, async () => shared);
router.listen(0, '127.0.0.1');
await once(router, 'listening');
const endpoint = 'http://127.0.0.1:' + router.address().port;
const headers = id => id ? { 'x-ollamaforge-harness': id } : {};
const post = (mode, signal, id = randomUUID(), selected = model) => fetch(endpoint + '/v1/responses', {
  method: 'POST', body: JSON.stringify({ model: selected, mode }), headers: headers(id), signal,
});
const health = async id => (await fetch(endpoint + '/health', { headers: headers(id) })).json();
try {
  const codex = post('codex', undefined, null);
  await admitted;
  const queued = new AbortController(), id = randomUUID();
  const cancelled = post('cancel', queued.signal, id);
  for (let i = 0; i < 50 && !(await health(id)).queued; ++i) await delay(10);
  assert.equal((await health(id)).queued, true);
  assert.equal((await health(randomUUID())).queued, false);
  queued.abort();
  await assert.rejects(cancelled, { name: 'AbortError' });
  for (let i = 0; i < 50 && (await health(id)).active !== 1; ++i) await delay(10);
  assert.equal((await health(id)).queued, false);
  assert.equal((await health(id)).active, 1);
  assert.equal(children.length, 0);
  unblock();
  assert.equal(await (await codex).text(), 'shared');
  for (const selected of [model, flash]) {
    const stop = new AbortController();
    const reader = (await post('stall', stop.signal, randomUUID(), selected)).body.getReader();
    assert.equal(new TextDecoder().decode((await reader.read()).value), 'partial');
    const before = children.at(-1);
    stop.abort();
    const next = Number(await (await post('retry', undefined, randomUUID(), selected)).text());
    assert.equal(before.signalCode, 'SIGKILL');
    assert.notEqual(next, before.pid);
    assert.equal(next, children.at(-1).pid);
    assert.equal(Number(await (await post('ok', undefined, randomUUID(), selected)).text()), next);
  }
  assert.deepEqual(worker.status(), { loaded: true, starts: 4, retirements: 2 });
  shared = [{ name: 'unrelated' }];
  assert.equal((await post('unrelated')).status, 409);
  shared = [{ name: model }];
  assert.equal(await (await post('same')).text(), 'shared');
  assert.equal(sharedCalls, 2);
  assert.equal(children.length, 4);
  assert.equal((await health()).active, 0);
} finally {
  unblock();
  router.closeAllConnections();
  await router.shutdown();
}
assert(children.every(c => c.exitCode !== null || c.signalCode !== null));
// Also verify the real forward() transport cleans up mid-stream aborts without deadlocking the queue,
// including close-delimited SSE responses (HTTP/1.1 Connection: close without Transfer-Encoding, as used by Sushi).
const closeDelimitedFixture = `
const net = require('node:net');
const [model,port] = process.argv.slice(1);
process.on('SIGTERM', () => {});
net.createServer(sock => {
  let buf = Buffer.alloc(0);
  sock.on('data', chunk => {
    buf = Buffer.concat([buf, chunk]);
    const sep = buf.indexOf('\\r\\n\\r\\n');
    if (sep === -1) return;
    const head = buf.slice(0, sep).toString();
    if (head.startsWith('GET ')) {
      const body = JSON.stringify({ data: [{ id: model }] });
      sock.end('HTTP/1.1 200 OK\\r\\nContent-Type: application/json\\r\\nContent-Length: ' + Buffer.byteLength(body) + '\\r\\nConnection: close\\r\\n\\r\\n' + body);
      return;
    }
    const m = /content-length:\\s*(\\d+)/i.exec(head);
    const cl = m ? Number(m[1]) : 0;
    if (buf.length < sep + 4 + cl) return;
    const { mode } = JSON.parse(buf.slice(sep + 4, sep + 4 + cl).toString());
    sock.write('HTTP/1.1 200 OK\\r\\nContent-Type: text/event-stream\\r\\nConnection: close\\r\\n\\r\\n');
    if (mode === 'stall') { sock.write('data: partial\\n\\n'); return; }
    sock.end('data: ' + process.pid + '\\n\\n');
  });
  sock.on('error', () => {});
}).listen(Number(port), '127.0.0.1');`;
for (const [label, script] of [['chunked', fixture], ['close-delimited', closeDelimitedFixture]]) {
  const realChildren = [];
  const realWorker = harnessWorker(config, {
    command: (_, m, port) => ({ binary: process.execPath, args: ['-e', script, m, String(port)] }),
    verify: async child => { realChildren.push(child); return true; },
    graceMs: 80, readyMs: 5000,
  });
  const realRouter = createRouter(new Set([flash]), stock, undefined, 30_000, realWorker, async () => []);
  realRouter.listen(0, '127.0.0.1');
  await once(realRouter, 'listening');
  const realBase = 'http://127.0.0.1:' + realRouter.address().port;
  try {
    const stop = new AbortController();
    const res = await fetch(realBase + '/v1/responses', {
      method: 'POST', body: JSON.stringify({ model: flash, mode: 'stall' }),
      headers: { 'x-ollamaforge-harness': randomUUID() }, signal: stop.signal,
    });
    const reader = res.body.getReader();
    assert(new TextDecoder().decode((await reader.read()).value).includes('partial'), `${label}: expected partial chunk`);
    const before = realChildren.at(-1);
    stop.abort();
    const next = await fetch(realBase + '/v1/responses', {
      method: 'POST', body: JSON.stringify({ model: flash, mode: 'ok' }),
      headers: { 'x-ollamaforge-harness': randomUUID() },
    });
    const body = (await next.text()).replace(/^data:\s*|\s+$/g, '');
    assert.equal(Number(body), realChildren.at(-1).pid, `${label}: expected fresh worker`);
    assert.notEqual(realChildren.at(-1).pid, before.pid, `${label}: expected previous worker retired`);
    const status = await (await fetch(realBase + '/health')).json();
    assert.equal(status.active, 0, `${label}: expected active=0`);
    assert.equal(status.harness.retirements, 1, `${label}: expected retirements=1`);
  } finally {
    realRouter.closeAllConnections();
    await realRouter.shutdown();
  }
  assert(realChildren.every(c => c.exitCode !== null || c.signalCode !== null), `${label}: worker leaked`);
}
console.log('PASS: Only abandoned private workers restart, queued cancellations and shared services stay isolated.');
