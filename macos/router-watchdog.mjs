// The controller owns the listener, queue, streams and model handles.
// Only side-effect-free request preparation may cross the router IPC boundary.
import { fork } from 'node:child_process';
import { inspectListener } from './tcp-listener.mjs';
import { setTimeout as delay } from 'node:timers/promises';

// A missing monitor reply is inconclusive, never evidence against the router.
// Only the fork handle can be signalled. The listener and model handles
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

// This child never owns a socket, runs inference or changes model state.
export function runRouter(prepare, { interval } = {}) {
  const port = Number(process.argv[3]);
  let beat = 0, idle = false;
  process.once('disconnect', () => process.exit(1));
  process.on('message', ({ id, request, pulse }) => {
    if (pulse) {
      beat++;
      idle = pulse.idle;
      return;
    }
    if (!Number.isSafeInteger(id)) return;
    if (request) idle = false;
    try {
      const result = request ? prepare(request) : process.pid;
      if (process.connected) process.send({ id, result });
    } catch (error) {
      if (process.connected) process.send({ id, error: error.message });
    }
  });
  if (process.argv[5] === 'launchd') watchController({ port, beat: () => beat, idle: () => idle, interval });
}

// The launchd controller itself owns the model handles. Only its original
// router child can wake it. A full relaunch requires confirmed inactivity.
function watchController({ port, beat, idle, interval = 5000 }) {
  const owner = process.ppid;
  let last = 0, missed = 0, checking = false;
  const linked = () => owner > 1 && process.ppid === owner && process.connected;
  const eligible = () => linked() && last === beat() && idle();
  const timer = setInterval(async () => {
    if (!linked() || checking || !beat()) return;
    if (last !== beat()) {
      last = beat();
      missed = 0;
      return;
    }
    if (++missed === 3) {
      try { process.kill(owner, 'SIGCONT'); } catch { /* Parent exited. */ }
    }
    if (missed < 6 || !eligible()) return;
    checking = true;
    try {
      if (!await inspectListener(owner, port)) return;
      await delay(1000);
      if (!eligible() || !await inspectListener(owner, port) || !eligible()) return;
      console.warn('Idle launchd controller missed heartbeats. Requesting a clean relaunch.');
      process.kill(owner, 'SIGKILL');
    } catch { /* No verified takeover. Recheck on the next tick. */ }
    finally { checking = false; }
  }, interval);
  timer.unref();
}

// A retry here can only re-parse one unsent request. Once its plan is
// returned, the controller alone executes it and keeps the live response.
export function supervise({ script, port, createServer, launchd = false, heartbeatMs = 5000,
  monitorOptions = {}, interval = 5000, timeout = 2500, grace = 10_000, ownsPort = inspectListener,
  onStart = () => {} }) {
  let child, generation = 0, sequence = 0, monitorStatus, replacements = [];
  const pending = new Map();
  const lifetime = new AbortController();
  const monitor = monitorProcess({ ...monitorOptions, port, timeout, notify: status => { monitorStatus = status; } });
  const snapshot = () => ({
    router: { pid: child?.pid, generation, controllerPid: process.pid }, monitor: monitorStatus,
  });

  function dispatch(entry) {
    const proc = child;
    if (!proc?.connected) return;
    if (entry.attempts++ >= 2) {
      entry.finish(Error('Request preparation failed twice'));
      return;
    }
    entry.proc = proc;
    proc.send({ id: entry.id, request: entry.request }, error => {
      if (error && entry.proc === proc && pending.has(entry.id)) entry.finish(error);
    });
  }

  function invoke(request, signal) {
    signal.throwIfAborted();
    lifetime.signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      const id = ++sequence;
      const cancel = () => finish(signal.reason);
      function finish(error, result) {
        if (!pending.delete(id)) return;
        signal.removeEventListener('abort', cancel);
        if (error) reject(error);
        else resolve(result);
      }
      const entry = { id, request, finish, attempts: 0 };
      pending.set(id, entry);
      signal.addEventListener('abort', cancel, { once: true });
      dispatch(entry);
    });
  }

  const server = createServer({
    snapshot, prepare: invoke,
    async health(signal) {
      const pid = await invoke(null, signal);
      if (pid !== child?.pid) throw Error('Router changed during probe');
      return snapshot();
    },
  });
  server.listen(port, '127.0.0.1');
  const ownsListener = () => server.listening && ownsPort(process.pid, port, false);
  const pause = ms => delay(ms, undefined, { signal: lifetime.signal }).catch(() => {});
  const done = (async () => {
    monitor.launch();
    while (!lifetime.signal.aborted) {
      const proc = child = fork(script, ['router-child', String(port), String(++generation), ...(launchd ? ['launchd'] : [])], {
        execArgv: [], serialization: 'advanced', stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
      });
      const exited = new AbortController();
      const signal = AbortSignal.any([lifetime.signal, exited.signal]);
      const rest = ms => delay(ms, undefined, { signal }).catch(() => {});
      const pulse = () => {
        if (proc.connected) proc.send({ pulse: { idle: server.idle() } });
      };
      const heartbeat = launchd ? setInterval(pulse, heartbeatMs) : undefined;
      if (launchd) pulse();
      const ended = new Promise(resolve => {
        const finish = () => {
          if (exited.signal.aborted) return;
          exited.abort();
          clearInterval(heartbeat);
          child = undefined;
          for (const entry of pending.values()) {
            entry.proc = undefined;
            if (!entry.request) entry.finish(Error('Router restarting'));
          }
          resolve();
        };
        proc.once('exit', finish);
        proc.on('error', error => { if (!proc.pid) finish(); else console.error(error.message); });
      });
      proc.on('message', ({ id, result, error }) => {
        const entry = pending.get(id);
        if (entry?.proc === proc && proc === child) entry.finish(error && Error(error), result);
      });
      for (const entry of pending.values()) dispatch(entry);
      onStart(proc);
      let misses = 0;
      while (!signal.aborted) {
        await rest(interval);
        if (signal.aborted) break;
        if (await monitor.check(proc.pid) !== false) { misses = 0; continue; }
        if (signal.aborted || ++misses < 3) continue;
        if (misses === 3) {
          proc.kill('SIGCONT');
          await rest(grace);
          continue;
        }
        if (!await ownsListener()) continue;
        await rest(Math.min(interval, 1000));
        if (signal.aborted) break;
        if (await monitor.check(proc.pid) !== false) { misses = 0; continue; }
        if (signal.aborted || !await ownsListener()) continue;
        if (!signal.aborted) {
          console.warn('Replacing unresponsive router. Keeping client streams and model queue in the controller.');
          proc.kill('SIGKILL');
          await ended;
        }
      }
      await ended;
      if (lifetime.signal.aborted) break;
      replacements = replacements.filter(t => Date.now() - t < 300_000);
      replacements.push(Date.now());
      await pause(replacements.length >= 3 ? 60_000 : 250);
    }
  })();
  let closing;
  async function shutdown() {
    lifetime.abort();
    monitor.close();
    for (const entry of pending.values()) entry.finish(Error('Router shutting down'));
    child?.kill('SIGKILL');
    await Promise.all([server.shutdown(), done]);
  }
  return { done, close: () => closing ??= shutdown() };
}
