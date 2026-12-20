import assert from 'node:assert/strict';
import net from 'node:net';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { checkListener, inspectListener, listenerInspector } from './macos/tcp-listener.mjs';
import { remoteModels, supervise } from './macos/router-watchdog.mjs';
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
  const header = 'Proto Recv-Q Send-Q  Local Address   Foreign Address   (state) rxbytes txbytes rhiwat shiwat process:pid state\n';
  const listen = 'tcp4 0 0 127.0.0.1.11771 *.* LISTEN 0 0 131072 131072 node:123 00100\n';
  const listening = header + listen;
  const active = 'tcp4 0 0 127.0.0.1.11771 127.0.0.1.50000 ESTABLISHED 0 0 0 0 node:123 0\n';
  const peer = 'tcp4 0 0 127.0.0.1.50000 127.0.0.1.11771 ESTABLISHED 0 0 0 0 node:777 0\n';
  const quiet = report => checkListener(report, 123, 11771, true);
  assert(quiet(listening));
  assert(quiet(listening.replace('process:pid', 'pid').replace('node:123', '123')));
  assert(quiet(listening + active.replace('ESTABLISHED', 'CLOSE_WAIT')));
  assert(quiet(listening + peer.replace('ESTABLISHED', 'TIME_WAIT')));
  assert(checkListener(listening + active, 123, 11771, false));
  for (const report of ['', listen, listening.trimEnd(), listening + listen,
    listening.replace('node:123', 'node:1234'), listening.replace('process:pid', 'unknown'),
    listening + active, listening + peer, listening + peer.replace('ESTABLISHED', 'SYN_SENT'),
    listening + active.replace('ESTABLISHED', 'UNKNOWN'), listening + 'tcp4 0 0 127.0.0.1.11771\n']) {
    assert(!quiet(report));
  }

  // Simulate an uninterruptible query: even killing it produces no exit
  // event. A later check must still run and must use a new snapshot.
  let late, killed = false;
  const inspect = listenerInspector((file, args, options, callback) => {
    assert.equal(file, '/usr/sbin/netstat');
    if (!late) late = callback;
    else queueMicrotask(() => callback(null, listening, ''));
    return { kill: () => { killed = true; }, unref() {} };
  }, 50);
  const start = performance.now();
  assert.equal(await inspect(123, 11771), false);
  assert(killed && performance.now() - start < 1000);
  assert.equal(await inspect(123, 11771), true);
  late(null, listening, '');
  for (const result of [[Error('failed'), listening, ''], [null, listening, 'incomplete']]) {
    const failed = listenerInspector((file, args, options, callback) => queueMicrotask(() => callback(...result)));
    assert.equal(await failed(123, 11771), false);
  }
  console.log('PASS: macOS TCP ownership, live connections, incomplete snapshots and a non-exiting query.');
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
  let timedOut = false;
  const hung = listenerInspector(() => ({ kill() { timedOut = true; }, unref() {} }), 100);
  const service = supervise({
    isQuiet: (pid, port) => timedOut ? inspectListener(pid, port) : hung(pid, port),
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
    assert(await inspectListener(initial.pid, port), 'The idle HTTP listener belongs to the router.');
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
    assert(!await inspectListener(initial.pid, port), 'Live TCP connections must veto replacement.');
    await delay(2100);
    assert(timedOut, 'The first connection check should have timed out.');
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
