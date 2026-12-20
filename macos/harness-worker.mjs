// Only the serial router owns these children. They never listen on the
// system Ollama port or on the port used by the Codex Sushi runner.
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { once } from 'node:events';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';

const host = '127.0.0.1';
const execute = promisify(execFile);

async function freePort() {
  const socket = net.createServer().listen(0, host);
  await once(socket, 'listening');
  const { port } = socket.address();
  await new Promise(resolve => socket.close(resolve));
  return port;
}

async function ownsListener(child, port) {
  // A different app may have won the bind race after freePort().
  const { stdout } = await execute('/usr/sbin/lsof',
    ['-nP', '-a', '-p', String(child.pid), '-iTCP@127.0.0.1:' + port, '-sTCP:LISTEN', '-t'], { timeout: 2500 });
  return stdout.trim() === String(child.pid);
}

export function commandFor({ folder, sushiArgs, flash }, model, port) {
  if (model === flash) {
    const args = [...sushiArgs];
    args[args.indexOf('--port') + 1] = String(port);
    return { binary: path.join(folder, 'sushi-macos-arm64/sushi'), args, env: process.env };
  }
  const binary = ['/Applications/Ollama.app/Contents/Resources/ollama', '/opt/homebrew/bin/ollama', '/usr/local/bin/ollama']
    .find(file => fs.existsSync(file));
  if (!binary) throw Error('Local Ollama executable unavailable.');
  const home = path.join(folder, 'harness-ollama');
  fs.mkdirSync(home, { mode: 0o700, recursive: true });
  return { binary, args: ['serve'], env: {
    HOME: home, PATH: process.env.PATH, TMPDIR: os.tmpdir(),
    OLLAMA_HOST: host + ':' + port, OLLAMA_MODELS: process.env.OLLAMA_MODELS || path.join(os.homedir(), '.ollama/models'),
    OLLAMA_NOPRUNE: '1', OLLAMA_NO_CLOUD: '1', OLLAMA_MAX_LOADED_MODELS: '1', OLLAMA_NUM_PARALLEL: '1',
  } };
}

export function harnessWorker(config, { command = commandFor, verify = ownsListener,
  readyMs = 180_000, graceMs = 6000 } = {}) {
  let current, starts = 0, retirements = 0;
  const status = () => ({ loaded: Boolean(current?.ready), starts, retirements });

  async function stop(failed = false) {
    const entry = current;
    if (!entry) return;
    if (entry.stopping) return entry.stopping;
    if (failed) retirements++;
    const { child, exited } = entry;
    // Each detached worker has its own POSIX process group. Also retire
    // the private MLX runner if its Ollama parent is unresponsive.
    function terminate(signal) {
      if (current !== entry || !child.pid || child.exitCode !== null || child.signalCode !== null) return;
      try { process.kill(-child.pid, signal); }
      catch (error) { if (error.code !== 'ESRCH') throw error; }
    }
    entry.ready = false;
    entry.stopping = (async () => {
      terminate('SIGTERM');
      const force = setTimeout(() => terminate('SIGKILL'), graceMs);
      try { await exited; } finally { clearTimeout(force); }
    })();
    return entry.stopping;
  }

  async function start(model, signal) {
    signal.throwIfAborted();
    if (current?.model === model && current.ready) return current.url;
    await stop();
    const port = await freePort();
    const { binary, args, env } = command(config, model, port);
    signal.throwIfAborted();
    const child = spawn(binary, args, { cwd: config.folder, env, detached: true, stdio: 'ignore' });
    const entry = current = { child, model, url: 'http://' + host + ':' + port };
    entry.exited = new Promise(resolve => {
      const clear = () => { if (current === entry) current = undefined; resolve(); };
      child.once('exit', clear);
      child.once('error', clear);
    });
    try {
      const deadline = Date.now() + readyMs;
      while (current === entry && Date.now() < deadline) {
        signal.throwIfAborted();
        const listing = await fetch(entry.url + '/v1/models', {
          signal: AbortSignal.any([signal, AbortSignal.timeout(1500)]), redirect: 'error',
        }).then(r => r.ok ? r.json() : null).catch(() => null);
        if (listing?.data?.some(x => x.id === model)) {
          if (!await verify(child, port) || current !== entry) throw Error('Unexpected local listener.');
          signal.throwIfAborted();
          entry.ready = true;
          starts++;
          return entry.url;
        }
        await delay(250, undefined, { signal });
      }
      throw Error('The private Harness worker could not load the requested local model.');
    } catch (error) {
      if (current === entry) await stop();
      throw error;
    }
  }
  return { start, stop, status };
}
