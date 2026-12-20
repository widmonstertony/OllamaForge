import assert from 'node:assert/strict';
import net from 'node:net';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { quietSockets, remoteModels, supervise } from './macos/router-watchdog.mjs';
import { createRouter } from './macos/flash-next.mjs';
import { monitoredFetch, monitoredStream, ROUTER_CODE } from './deepseek-stall.mjs';

const model = 'local-test';
const managed = new Set([model]);
const host = '127.0.0.1';
if (process.argv[2] === 'router-child') {
  const { runner, worker } = remoteModels();
  const send = async (url, bytes, res) => {
    const { mode } = JSON.parse(bytes);
    await new Promise(resolve => res.write('before ', resolve));
    if (mode === 'soft') process.kill(process.pid, 'SIGSTOP');
    if (mode === 'blocked') Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 12_000);
    if (mode === 'codex') await delay(450);
    res.end('after');
  };
  const server = createRouter(managed, runner, send, 10_000, worker, async () => [], Number(process.argv[4]));
  server.listen(Number(process.argv[3]), host);
  process.once('SIGTERM', async () => { await server.shutdown(); process.exit(); });
} else {
  const listening = 'p123\nf1\nn127.0.0.1:11771\nTST=LISTEN\n';
  assert(quietSockets(listening, 123, 11771));
  for (const report of ['', listening.replace('p123', 'p456'), listening + 'p222\nTST=ESTABLISHED\n',
    listening + 'f7\nn127.0.0.1:11771\n', listening + 'TST=SYN_SENT\n', listening + 'TST=UNKNOWN\n']) {
    assert(!quietSockets(report, 123, 11771));
  }
  if (process.platform === 'darwin') await exerciseRouter();
}

async function exerciseRouter() {
  const socket = net.createServer().listen(0, host);
  await once(socket, 'listening');
  const port = socket.address().port;
  await new Promise(resolve => socket.close(resolve));
  const url = 'http://' + host + ':' + port;
  const children = [];
  let starts = 0;
  const service = supervise({
    script: fileURLToPath(import.meta.url), port, managed, interval: 100, timeout: 110, grace: 120,
    worker: { status: () => ({ starts }), start: async () => { starts++; return 'local'; }, stop: async () => {} },
    runner: { stop: async () => {}, loaded: () => false },
    onStart: proc => children.push(proc),
  });
  const health = async () => (await fetch(url + '/health', {
    headers: { connection: 'close' }, signal: AbortSignal.timeout(120),
  })).json();
  const request = (mode, signal) => fetch(url + '/v1/responses', {
    method: 'POST', signal, body: JSON.stringify({ model, mode }), headers: { connection: 'close' },
  });
  try {
    for (let i = 0; i < 60; ++i) {
      if (await health().catch(() => null)) break;
      await delay(50);
    }
    const initial = (await health()).router;
    assert.equal(initial.generation, 1);
    const codex = request('codex');
    await delay(80);
    const queued = request('soft');
    assert.equal(await (await codex).text(), 'before after');
    assert.equal(await (await queued).text(), 'before after');
    assert.deepEqual((await health()).router, initial);
    await delay(350);
    const protect = new AbortController();
    const held = await request('blocked', protect.signal);
    const reader = held.body.getReader();
    assert.equal(new TextDecoder().decode((await reader.read()).value), 'before ');
    await delay(2100);
    assert.equal(children.length, 1, 'an open Codex stream vetoes router replacement');
    assert.equal(children[0].signalCode, null);
    protect.abort();
    for (let i = 0; i < 60 && children.length === 1; ++i) await delay(100);
    assert.equal(children.length, 2);
    assert.equal(children[0].signalCode, 'SIGKILL');
    await delay(500);
    const parent = new AbortController();
    const options = { firstMs: 30_000, idleMs: 30_000, graceMs: 500, probeMs: 300, recheckMs: 200, reconnectMs: 8500 };
    let retries = 0;
    const task = async function* (mode) {
      const res = await monitoredFetch(fetch, url + '/v1/responses', {
        method: 'POST', signal: parent.signal, body: JSON.stringify({ model, mode }),
        headers: { connection: 'close', 'x-ollamaforge-harness': randomUUID() },
      }, undefined, async () => (await health()).queued);
      for await (const bytes of res.body) yield { type: 'text-delta', text: new TextDecoder().decode(bytes) };
    };
    const result = await Array.fromAsync(monitoredStream(() => task('blocked'), parent.signal, options, () => ++retries === 1));
    assert.equal(result.at(-1).reason.failure.code, ROUTER_CODE);
    assert.match(result.at(-1).reason.failure.message, /路由已恢复/);
    assert.equal(children.length, 3);
    const ok = await Array.fromAsync(monitoredStream(() => task('ok'), parent.signal, options, () => false));
    assert.equal(ok.map(x => x.text).join(''), 'before after');
    assert.equal(retries, 1);
    assert.equal(starts, 2);
    assert(!parent.signal.aborted);
    console.log('PASS: In-place wake, live-client veto, isolated router replacement and guarded step continuation.');
  } finally {
    children.at(-1)?.kill('SIGCONT');
    await service.close();
  }
}
