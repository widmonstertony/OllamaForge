// The HTTP event loop can hang while launchd still sees a live process.
// Keep the watchdog and the managed model handles outside that event loop.
import { execFile, fork } from 'node:child_process';
import http from 'node:http';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';

const run = promisify(execFile);
const host = '127.0.0.1';

export function quietSockets(report, pid, port) {
  // Check both ends, including connections waiting in the listener backlog.
  // A timed-out probe can leave CLOSE_WAIT on the frozen server.
  let owner, name, listener = false, pending = false;
  for (const line of report.split('\n')) {
    if (line.startsWith('p')) owner = Number(line.slice(1));
    if (line.startsWith('f')) {
      if (pending) return false;
      pending = true;
      name = undefined;
    }
    if (line.startsWith('n')) name = line.slice(1);
    if (line.startsWith('TST=')) {
      if (!pending || !name) return false;
      pending = false;
      const state = line.slice(4);
      if (state === 'LISTEN') {
        if (owner !== pid || name !== host + ':' + port || listener) return false;
        listener = true;
      } else if (!['CLOSE_WAIT', 'TIME_WAIT', 'LAST_ACK', 'CLOSED', 'FIN_WAIT_1', 'FIN_WAIT_2'].includes(state)) return false;
    }
  }
  return listener && !pending;
}

async function quiet(pid, port) {
  try {
    const { stdout, stderr } = await run('/usr/sbin/lsof', ['-nP', '-iTCP:' + port, '-FpnT'], { timeout: 3000 });
    return !stderr && quietSockets(stdout, pid, port);
  } catch { return false; }
}

function probe(pid, port, timeout) {
  // A one-shot socket prevents a failed probe from reconnecting in a pool
  // and looking like a live client during the external connection check.
  return new Promise(resolve => {
    const request = http.get({ host, port, path: '/health', agent: false, signal: AbortSignal.timeout(timeout) }, response => {
      let data = '';
      response.on('error', () => resolve(false));
      response.on('data', part => { data += part; if (data.length > 8192) request.destroy(Error('Invalid health response')); });
      response.on('end', () => {
        try {
          const status = JSON.parse(data);
          resolve(response.statusCode === 200 && status.service === 'ollamaforge-local' && status.router?.pid === pid);
        } catch { resolve(false); }
      });
    });
    request.on('error', () => resolve(false));
  });
}

// The router can request only these lifecycle operations. The supervisor
// retains the actual ChildProcess objects, never a PID from a file or HTTP.
export function remoteModels() {
  let sequence = 0, loaded = false, status = { loaded: false, starts: 0, retirements: 0 };
  const pending = new Map();
  process.on('message', message => {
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
    runner: { loaded: () => loaded, start: () => invoke('sushi'), stop: () => invoke('release') },
    worker: { status: () => status, start: (model, signal) => invoke('private', model, signal),
      stop: failed => invoke('retire', failed) },
  };
}

export function supervise({ script, port, managed, flash, runner, worker,
  interval = 5000, timeout = 2500, grace = 10_000, isQuiet = quiet, onStart = () => {} }) {
  let child, ended, closing = false, generation = 0, replacements = [];
  const lifetime = new AbortController();
  const pause = ms => delay(ms, undefined, { signal: lifetime.signal }).catch(() => {});
  const done = (async () => {
    while (!closing) {
      const proc = child = fork(script, ['router-child', String(port), String(++generation)], {
        execArgv: [], stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
      });
      const lifetimeOfChild = new AbortController();
      const rest = ms => delay(ms, undefined, { signal: AbortSignal.any([lifetime.signal, lifetimeOfChild.signal]) }).catch(() => {});
      let alive = true, busy;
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
      onStart(proc);
      let misses = 0;
      while (alive && !closing) {
        await rest(interval);
        if (!alive || closing) break;
        if (await probe(proc.pid, port, timeout)) { misses = 0; continue; }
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
        if (await probe(proc.pid, port, timeout)) { misses = 0; continue; }
        if (!alive || closing || busy || !await isQuiet(proc.pid, port)) continue;
        if (alive && !closing && !busy) {
          console.warn('Local router unresponsive with no live clients. Replacing the HTTP process.');
          proc.kill('SIGKILL');
          await ended;
        }
      }
      await ended;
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
      child?.kill('SIGTERM');
    }
    await done;
  } };
}
