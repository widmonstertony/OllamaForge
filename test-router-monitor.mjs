import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import net from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createRouter } from './macos/flash-next.mjs';
import { remoteModels, supervise, watchController } from './macos/router-watchdog.mjs';

const script = fileURLToPath(import.meta.url);
const host = '127.0.0.1';
const model = 'test-only';
const managed = new Set([model]);
const role = process.argv[2];
const port = Number(process.argv[3]);
const runner = { loaded: () => false, stop() {}, start() {} };
let starts = 0, retired = 0;
const worker = {
  status: () => ({ starts, retired, loaded: starts > retired }),
  start() { starts++; return 'fixture'; },
  stop() { if (starts > retired) retired++; },
};

if (role === 'router-child') {
  const models = remoteModels();
  let release;
  process.on('message', msg => { if (msg.release) release?.(); });
  const send = async (url, body, res) => {
    const { hold } = JSON.parse(body);
    await new Promise(resolve => res.write('first-', resolve));
    if (hold) await new Promise(resolve => { release = resolve; res.once('close', resolve); });
    res.end('last');
  };
  const server = createRouter(managed, models.runner, send, 30_000, models.worker, async () => [], Number(process.argv[4]));
  server.listen(port, host);
  const unwatch = process.argv[5] === 'launchd' && watchController({ port, models, idle: server.idle, interval: 150 });
  process.once('SIGTERM', async () => {
    if (unwatch) unwatch();
    await server.shutdown();
    process.exit();
  });
} else if (role === 'test-controller') {
  const service = supervise({ script, port, managed, runner, worker, launchd: true, heartbeatMs: 100, interval: 150 });
  process.on('message', msg => {
    if (msg.hang) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15_000);
    if (msg.ping) process.send('pong');
  });
  process.once('SIGTERM', async () => { await service.close(); process.exit(); });
} else if (process.send) {
  // Stall the real probe from this fixture only. No production fault endpoint.
  process.argv[1] = fileURLToPath(new URL('./macos/router-monitor.mjs', import.meta.url));
  await import('./macos/router-monitor.mjs');
  process.on('message', msg => {
    if (msg.hang) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15_000);
  });
} else if (process.platform === 'darwin') {
  await monitorRecovery();
  await controllerRecovery();
}

async function waitFor(check, ms = 6000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(40);
  }
  throw Error('Timed out waiting for ' + check);
}

async function fixture() {
  const server = net.createServer().listen(0, host);
  await once(server, 'listening');
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  const url = 'http://' + host + ':' + port;
  const health = async () => (await fetch(url + '/health', {
    headers: { connection: 'close' }, signal: AbortSignal.timeout(800),
  })).json();
  const post = (hold, harness, signal) => fetch(url + '/v1/responses', {
    method: 'POST', signal, body: JSON.stringify({ model, hold }),
    headers: { connection: 'close', ...(harness ? { 'x-ollamaforge-harness': randomUUID() } : {}) },
  });
  const ready = () => waitFor(async () => (await health().catch(() => null))?.monitor?.state === 'ready');
  return { port, health, post, ready };
}

async function monitorRecovery() {
  const { port, health, post, ready } = await fixture();
  const monitors = [], routers = [];
  const service = supervise({
    port, script, managed, runner, worker, interval: 120, timeout: 250,
    monitorOptions: { script, deadline: 500, wakeGrace: 400, onStart: child => monitors.push(child) },
    onStart: child => routers.push(child),
  });
  const stop = new AbortController();
  try {
    await ready();
    const before = await health();
    const reader = (await post(true, true, stop.signal)).body.getReader();
    assert.equal(new TextDecoder().decode((await reader.read()).value), 'first-');
    const queued = post(false, false, stop.signal);
    await waitFor(async () => (await health()).active === 2);
    monitors[0].kill('SIGSTOP');
    await delay(1200);
    await ready();
    assert.equal(monitors.length, 1);
    assert.equal((await health()).monitor.pid, before.monitor.pid);
    monitors[0].send({ hang: true });
    await waitFor(() => monitors.length === 2);
    await ready();
    assert.equal(monitors[0].signalCode, 'SIGKILL');
    const after = await health();
    assert.equal(after.monitor.generation, 2);
    assert.notEqual(after.monitor.pid, before.monitor.pid);
    assert.deepEqual(after.router, before.router);
    assert.equal(after.active, 2);
    assert.equal(starts, 1);
    assert.equal(retired, 0);
    routers[0].send({ release: true });
    assert.equal(new TextDecoder().decode((await reader.read()).value), 'last');
    assert((await reader.read()).done);
    assert.equal(await (await queued).text(), 'first-last');
    // A crash is also isolated and does not restart the HTTP process.
    monitors[1].kill('SIGKILL');
    await waitFor(() => monitors.length === 3);
    await ready();
    assert.equal(routers.length, 1);
    assert.equal(starts, 1);
    console.log('PASS: Monitor wake, replacement and crash preserve the stream, model and queued Codex request.');
  } finally {
    stop.abort();
    routers[0]?.send({ release: true });
    await service.close();
  }
}

async function controllerRecovery() {
  const { port, health, post, ready } = await fixture();
  const launch = () => fork(script, ['test-controller', String(port)], { execArgv: [] });
  let controller = launch();
  const stop = new AbortController();
  try {
    await ready();
    const before = await health();
    const reader = (await post(true, false, stop.signal)).body.getReader();
    assert.equal(new TextDecoder().decode((await reader.read()).value), 'first-');
    controller.kill('SIGSTOP');
    const reply = once(controller, 'message', { signal: AbortSignal.timeout(4000) });
    controller.send({ ping: true });
    assert.equal((await reply)[0], 'pong');
    const ended = once(controller, 'exit', { signal: AbortSignal.timeout(9500) });
    controller.send({ hang: true });
    await delay(2500);
    assert.equal(controller.signalCode, null);
    assert.equal((await health()).active, 1);
    stop.abort();
    const [, signal] = await ended;
    assert.equal(signal, 'SIGKILL');
    await waitFor(async () => !await health().catch(() => null));
    // Simulate launchd KeepAlive in the isolated test.
    controller = launch();
    await ready();
    assert.notEqual((await health()).router.pid, before.router.pid);
    assert.equal(await (await post(false, false)).text(), 'first-last');
    console.log('PASS: Controller wakes in place, defers replacement while busy and relaunches when idle.');
  } finally {
    stop.abort();
    if (controller.signalCode === null && controller.exitCode === null) {
      controller.kill('SIGCONT');
      controller.kill('SIGTERM');
      await once(controller, 'exit');
    }
  }
}
