// The HTTP event loop can hang while launchd still sees a live process.
// Keep the watchdog and the managed model handles outside that event loop.
import { fork } from 'node:child_process';
import { inspectListener } from './tcp-listener.mjs';
import { setTimeout as delay } from 'node:timers/promises';

// A missing monitor reply is inconclusive, never evidence against the router.
// Only the fork handle can be signalled. The HTTP process and model handles
// stay in place across monitor generations.
function monitorProcess({ port, timeout, notify, script = new URL('./router-monitor.mjs', import.meta.url),
  deadline = timeout + 2500, wakeGrace = 5000, onStart = () => {} }) {
  let current, pending, generation = 0, sequence = 0, failures = [], closed = false;
  function publish(state) {
    notify({ state, generation, pid: current?.pid ?? null });
  }
  function lost(proc) {
    if (current !== proc) return;
    current = undefined;
    pending?.finish(null);
    if (!closed) {
      failures.push(performance.now());
      publish(failures.length >= 3 ? 'backoff' : 'restarting');
    }
  }
  function retire(proc) {
    if (!proc || current !== proc) return;
    // Do not let a delayed OS exit notification stall future checks.
    lost(proc);
    proc.kill('SIGKILL');
  }
  function launch() {
    const now = performance.now();
    failures = failures.filter(t => now - t < 60_000);
    if (closed || failures.length >= 3) return;
    const proc = current = fork(script, [], { execArgv: [], stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
    generation++;
    publish('starting');
    proc.once('exit', () => lost(proc));
    proc.once('disconnect', () => retire(proc));
    proc.on('error', () => { if (!proc.pid) lost(proc); });
    proc.on('message', message => {
      if (current !== proc || !pending || message?.id !== pending.id || typeof message.healthy !== 'boolean') return;
      publish('ready');
      pending.finish(pending.waking ? null : message.healthy);
    });
    onStart(proc);
  }
  function check(pid) {
    if (!current) launch();
    const proc = current;
    if (!proc?.connected || closed) return null;
    return new Promise(resolve => {
      const id = ++sequence;
      const finish = value => {
        clearTimeout(timer);
        pending = undefined;
        resolve(value);
      };
      let timer = setTimeout(() => {
        pending.waking = true;
        publish('waking');
        proc.kill('SIGCONT');
        timer = setTimeout(() => retire(proc), wakeGrace);
      }, deadline);
      pending = { id, finish, waking: false };
      proc.send({ id, pid, port, timeout });
    });
  }
  function close() {
    closed = true;
    retire(current);
  }
  return { check, close, launch };
}

// The router can request only these lifecycle operations. The supervisor
// retains the actual ChildProcess objects, never a PID from a file or HTTP.
export function remoteModels() {
  let monitor, beat = 0;
  let sequence = 0, loaded = false, status = { loaded: false, starts: 0, retirements: 0 };
  const pending = new Map();
  process.on('message', message => {
    if (message.monitor) { monitor = message.monitor; return; }
    if (message.pulse) {
      beat++;
      loaded = message.loaded;
      status = message.status;
      return;
    }
    const request = pending.get(message.id);
    if (!request) return;
    pending.delete(message.id);
    status = message.status;
    loaded = message.loaded;
    if (message.error) request.reject(Error(message.error));
    else request.resolve(message.result);
  });
  process.once('disconnect', () => process.exit(1));
  async function invoke(action, value, signal) {
    signal?.throwIfAborted();
    const id = ++sequence;
    const cancel = () => process.send({ id, action: 'abort' });
    signal?.addEventListener('abort', cancel, { once: true });
    try {
      return await new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        process.send({ id, action, value });
      });
    } finally {
      signal?.removeEventListener('abort', cancel);
      pending.delete(id);
    }
  }
  return {
    beat: () => beat,
    idle: () => !pending.size && !loaded && !status.loaded,
    runner: { loaded: () => loaded, start: () => invoke('sushi'), stop: () => invoke('release') },
    worker: { status: () => status, monitor: () => monitor, start: (model, signal) => invoke('private', model, signal),
      stop: failed => invoke('retire', failed) },
  };
}

// The launchd controller itself owns the model handles. Only its original
// router child can wake it. A full relaunch requires confirmed inactivity.
export function watchController({ port, models, idle, interval = 5000 }) {
  const owner = process.ppid;
  let last = 0, missed = 0, checking = false, stopped = false;
  const linked = () => !stopped && owner > 1 && process.ppid === owner && process.connected;
  const eligible = () => linked() && last === models.beat() && idle() && models.idle();
  const timer = setInterval(async () => {
    if (!linked() || checking || !models.beat()) return;
    if (last !== models.beat()) {
      last = models.beat();
      missed = 0;
      return;
    }
    if (++missed === 3) {
      try { process.kill(owner, 'SIGCONT'); } catch { /* Parent exited. */ }
    }
    if (missed < 6 || !eligible()) return;
    checking = true;
    try {
      if (!await inspectListener(process.pid, port)) return;
      await delay(1000);
      if (!eligible() || !await inspectListener(process.pid, port) || !eligible()) return;
      console.warn('Idle launchd controller missed heartbeats. Requesting a clean relaunch.');
      process.kill(owner, 'SIGKILL');
    } catch { /* No verified takeover. Recheck on the next tick. */ }
    finally { checking = false; }
  }, interval);
  timer.unref();
  return () => { stopped = true; clearInterval(timer); };
}

export function supervise({ script, port, managed, flash, runner, worker, launchd = false, heartbeatMs = 5000,
  monitorOptions = {}, interval = 5000, timeout = 2500, grace = 10_000, isQuiet = inspectListener, onStart = () => {} }) {
  let child, ended, closing = false, generation = 0, replacements = [];
  let monitorStatus;
  function notify(monitor) {
    monitorStatus = monitor;
    if (child?.connected && !closing) child.send({ monitor });
  }
  const monitor = monitorProcess({ ...monitorOptions, port, timeout, notify });
  const lifetime = new AbortController();
  const pause = ms => delay(ms, undefined, { signal: lifetime.signal }).catch(() => {});
  const done = (async () => {
    while (!closing) {
      const proc = child = fork(script, ['router-child', String(port), String(++generation), ...(launchd ? ['launchd'] : [])], {
        execArgv: [], stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
      });
      const lifetimeOfChild = new AbortController();
      const rest = ms => delay(ms, undefined, { signal: AbortSignal.any([lifetime.signal, lifetimeOfChild.signal]) }).catch(() => {});
      let alive = true, busy;
      const pulse = () => {
        if (proc.connected && alive && !closing) proc.send({ pulse: true, loaded: runner.loaded(), status: worker.status() });
      };
      const heartbeat = launchd ? setInterval(pulse, heartbeatMs) : undefined;
      if (launchd) pulse();
      ended = new Promise(resolve => {
        const finish = () => { alive = false; lifetimeOfChild.abort(); busy?.controller.abort(); resolve(); };
        proc.once('exit', finish);
        proc.once('error', error => { if (!proc.pid) finish(); else console.error(error.message); });
      });
      proc.on('message', async ({ id, action, value }) => {
        if (action === 'abort') {
          if (busy?.id === id) busy.controller.abort();
          return;
        }
        if (!alive) return;
        const controller = new AbortController();
        const operation = async () => {
          if (action === 'sushi') return runner.start();
          if (action === 'release') return runner.stop();
          if (action === 'retire') return worker.stop(value === true);
          if (action === 'private' && (value === flash || managed.has(value))) return worker.start(value, controller.signal);
          throw Error('Unknown model operation');
        };
        const response = { id };
        if (busy) response.error = 'Model operation already in progress';
        else {
          busy = { id, controller, task: operation() };
          try { response.result = await busy.task; }
          catch (error) { response.error = error.message; }
          finally { busy = undefined; }
        }
        if (alive && proc.connected) proc.send({ ...response, status: worker.status(), loaded: runner.loaded() });
      });
      if (!monitorStatus) monitor.launch();
      else notify(monitorStatus);
      onStart(proc);
      let misses = 0;
      while (alive && !closing) {
        await rest(interval);
        if (!alive || closing) break;
        if (await monitor.check(proc.pid) !== false) { misses = 0; continue; }
        if (!alive || closing || ++misses < 3) continue;
        if (misses === 3) {
          // A stopped process can resume existing streams in place.
          proc.kill('SIGCONT');
          await rest(grace);
          continue;
        }
        if (busy || !await isQuiet(proc.pid, port)) continue;
        await rest(Math.min(interval, 1000));
        if (!alive || closing || busy) continue;
        if (await monitor.check(proc.pid) !== false) { misses = 0; continue; }
        if (!alive || closing || busy || !await isQuiet(proc.pid, port)) continue;
        if (alive && !closing && !busy) {
          console.warn('Local router unresponsive with no live clients. Replacing the HTTP process.');
          proc.kill('SIGKILL');
          await ended;
        }
      }
      await ended;
      clearInterval(heartbeat);
      await busy?.task.catch(() => {});
      await worker.stop();
      await runner.stop();
      if (closing) break;
      replacements = replacements.filter(t => Date.now() - t < 300_000);
      replacements.push(Date.now());
      if (replacements.length >= 3) await pause(60_000);
      else await pause(250);
    }
  })();
  return { done, async close() {
    if (!closing) {
      closing = true;
      lifetime.abort();
      monitor.close();
      child?.kill('SIGTERM');
    }
    await done;
  } };
}
