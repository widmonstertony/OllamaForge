import assert from 'node:assert/strict';
import net from 'node:net';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { checkListener, inspectListener, listenerInspector } from '../macos/tcp-listener.mjs';
import { runRouter, supervise } from '../macos/router-watchdog.mjs';
import { createRouter, prepareRequest } from '../macos/flash-next.mjs';
import { monitoredFetch, monitoredStream, ROUTER_CODE } from '../src/harness/deepseek-stall.mjs';

const model = 'local-test';
const managed = new Set([model]);
const host = '127.0.0.1';
if (process.argv[2] === 'router-child') {
  runRouter(request => {
    const { mode } = JSON.parse(request.body);
    if (mode === 'soft') process.kill(process.pid, 'SIGSTOP');
    if ((mode === 'blocked' && process.argv[4] === '1') || (mode === 'stalled' && process.argv[4] === '2')) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 36_000);
    }
    return prepareRequest(managed, request);
  });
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
  const calls = [];
  const send = async (url, bytes, res) => {
    const { mode } = JSON.parse(bytes);
    calls.push(mode);
    await new Promise(resolve => res.write('before ', resolve));
    if (mode === 'codex') await delay(450);
    res.end('after');
  };
  const worker = { status: () => ({ starts }), start: async () => { starts++; return 'local'; }, stop: async () => {} };
  const runner = { stop: async () => {}, loaded: () => false };
  const service = supervise({
    ownsPort: (...args) => timedOut ? inspectListener(...args) : hung(...args),
    script: fileURLToPath(import.meta.url), port, interval: 100, timeout: 110, grace: 120,
    createServer: routing => createRouter(managed, runner, send, 10_000, worker, async () => [], routing),
    onStart: proc => children.push(proc),
  });
  const health = async () => {
    const response = await fetch(url + '/health', {
      headers: { connection: 'close' }, signal: AbortSignal.timeout(120),
    });
    if (!response.ok) throw Error('Router unavailable');
    return response.json();
  };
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
    assert(await inspectListener(initial.controllerPid, port), 'The listener belongs to the controller.');
    const codex = request('codex');
    await delay(80);
    const queued = request('soft');
    assert.equal(await (await codex).text(), 'before after');
    assert.equal(await (await queued).text(), 'before after');
    assert.deepEqual((await health()).router, initial);
    await delay(350);
    const held = net.connect(port, host);
    await once(held, 'connect');
    try {
      held.write('GET /health HTTP/1.1\r\nHost: ' + host + ':' + port + '\r\n');
      assert(!await inspectListener(initial.controllerPid, port), 'Client is connected.');
      const requestInProgress = request('blocked', AbortSignal.timeout(24_000));
      await delay(350);
      const cancel = new AbortController();
      const stopped = request('cancelled', cancel.signal);
      await delay(100);
      cancel.abort();
      await assert.rejects(stopped, { name: 'AbortError' });
      assert.equal(await (await requestInProgress).text(), 'before after');
      assert(timedOut, 'The first ownership check should have timed out.');
      assert.equal(children.length, 2);
      assert.equal(children[0].signalCode, 'SIGKILL');
      assert.equal((await health()).router.controllerPid, initial.controllerPid);
      assert.deepEqual(calls, ['codex', 'soft', 'blocked']);
      held.write('Connection: close\r\n\r\n');
      let reply = '';
      for await (const chunk of held) reply += chunk;
      assert.match(reply, /200 OK/);
      assert.match(reply, /"generation":2/);
    } finally { held.destroy(); }
    await delay(500);
    const parent = new AbortController();
    // A heavily scheduled Mac may coalesce the health probe timers. Require
    // a replacement before the blocked worker can resume on its own.
    const options = { firstMs: 30_000, idleMs: 30_000, graceMs: 500, probeMs: 100, recheckMs: 200, reconnectMs: 24_000 };
    let retries = 0;
    const task = async function* (mode) {
      const res = await monitoredFetch(fetch, url + '/v1/responses', {
        method: 'POST', signal: parent.signal, body: JSON.stringify({ model, mode }),
        headers: { connection: 'close', 'x-ollamaforge-harness': randomUUID() },
      }, undefined, async () => (await health()).queued);
      for await (const bytes of res.body) yield { type: 'text-delta', text: new TextDecoder().decode(bytes) };
    };
    const result = await Array.fromAsync(monitoredStream(() => task('stalled'), parent.signal, options, () => ++retries === 1));
    assert.equal(result.at(-1).reason.failure.code, ROUTER_CODE);
    assert.match(result.at(-1).reason.failure.message, /路由已恢复/);
    assert.equal(children.length, 3);
    const ok = await Array.fromAsync(monitoredStream(() => task('ok'), parent.signal, options, () => false));
    assert.equal(ok.map(x => x.text).join(''), 'before after');
    assert.equal(retries, 1);
    assert.equal(starts, 1);
    assert.deepEqual(calls, ['codex', 'soft', 'blocked', 'ok']);
    assert(!parent.signal.aborted);
    console.log('PASS: In-place wake, open socket handoff, cancelled queue entry and guarded step continuation.');
  } finally {
    children.at(-1)?.kill('SIGCONT');
    await service.close();
  }
}
