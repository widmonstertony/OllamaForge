import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { once } from 'node:events';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { startHybridGateway } from './codex-hybrid-gateway.mjs';
import { startAdapter } from './codex-ollama-adapter.mjs';
import { startBridge, STRATA_MODEL } from './strata-codex-bridge.mjs';
import { strataCatalogEntry } from './strata-config.mjs';

export const root = path.dirname(fileURLToPath(import.meta.url));
export const state = path.join(root, '.runtime', 'desktop-hybrid');
export const manifest = path.join(state, 'local.json');
export const port = 11439;
export const endpoint = 'http://127.0.0.1:' + port + '/v1';
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const templates = read(path.join(root, 'local-qwen-catalog.json')).models;
const flash = read(path.join(root, 'macos', 'flash-next.json')).selector.id;
const managedMac = new Set([flash, 'qwen4-35b-a3b-abliterated-mlx-4bit-128k:latest',
  'qwen3.8-codex-dflash2-128k:latest']);
const canonical = name => name.replace(/:latest$/, '');
export const isLocal = name => typeof name === 'string' &&
  (/^(?:qwen|of-local\/)/i.test(name) || managedMac.has(name));

// Discovery runs only at explicit setup, not at login or on cloud requests.
export function buildCatalog({ tags = [], mac = [], strata = false }) {
  const models = [], routes = Object.create(null), seen = new Set();
  function add(entry, backend, model = entry.slug) {
    if (seen.has(canonical(entry.slug))) return;
    seen.add(canonical(entry.slug));
    models.push(entry);
    routes[entry.slug] = { backend, model };
  }
  if (strata) add(strataCatalogEntry(templates[0]), 'strata');
  for (const entry of mac) {
    if (!managedMac.has(entry.slug)) throw new Error('Unexpected Flash Next catalog entry.');
    add(entry, 'mac');
  }
  for (const item of tags) {
    if (item.remote_host || item.remote_model || typeof item.name !== 'string' ||
        !/^[\w.-][\w./:-]*$/.test(item.name) || /(?:-|:)cloud(?::latest)?$/i.test(item.name)) continue;
    const name = canonical(item.name);
    if (seen.has(name) || name === STRATA_MODEL || name === flash) continue;
    // Do not let a local tag named like a future official model intercept its traffic.
    const slug = /^qwen/i.test(name) ? name : 'of-local/' + name;
    const template = templates.find(m => m.slug === name) ?? templates[0];
    const context = /110k/.test(name) ? 110000 : /64k/.test(name) ? 65536 : template.context_window;
    add({ ...template, slug, display_name: 'Ollama · ' + name, visibility: 'list',
      context_window: context, max_context_window: context,
      auto_compact_token_limit: Math.floor(context * 0.8) }, 'ollama', name);
  }
  if (!models.length) throw new Error('No local models found. Start Ollama or configure Strata / Flash Next first.');
  return { models, routes };
}

export async function discover(configDir, platform = process.platform, home = os.homedir()) {
  let tags = [];
  try {
    const response = await fetch('http://127.0.0.1:11434/api/tags', {
      redirect: 'error', signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new Error('Cannot list Ollama models.');
    tags = (await response.json()).models;
  } catch (e) {
    if (e.cause?.code !== 'ECONNREFUSED') throw e;
  }
  const macFile = path.join(home, 'Library/Application Support/OllamaForge/codex-ollama-provider/models.json');
  const mac = platform === 'darwin' && fs.existsSync(macFile) ? read(macFile).models : [];
  const strata = platform === 'win32' && fs.existsSync(path.join(configDir, 'ollamaforge-strata.json'));
  return buildCatalog({ tags, mac, strata });
}

async function startStrata() {
  const env = { ...process.env, PATH: path.dirname(process.execPath) + path.delimiter + process.env.PATH };
  delete env.PSModulePath;
  await promisify(execFile)(path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File',
      path.join(root, 'Setup-Strata.ps1'), '-RuntimeOnly'], { windowsHide: true, env, timeout: 600000 });
}

export async function startDesktop(file = manifest, listenPort = port) {
  const { configDir, instance, routes, models } = read(file);
  const aliases = models.map(m => m.slug);
  if (!aliases.length || aliases.some(a => !isLocal(a) || !Object.hasOwn(routes, a))) {
    throw new Error('Invalid local manifest. Run hybrid:enable again.');
  }
  const servers = [];
  async function listen(server) {
    servers.push(server);
    await once(server, 'listening');
    return 'http://127.0.0.1:' + server.address().port;
  }
  let gateway;
  async function close() {
    await gateway?.close();
    for (const server of servers) {
      server.closeAllConnections();
      if (server.listening) await new Promise(resolve => server.close(resolve));
    }
  }
  try {
    // Private ephemeral ports keep the existing Harness, Strata and macOS agents independent.
    const urls = { mac: 'http://127.0.0.1:11441/v1' };
    if (aliases.some(a => routes[a].backend === 'ollama')) {
      urls.ollama = await listen(startAdapter({ port: 0 })) + '/v1';
    }
    if (aliases.includes(STRATA_MODEL)) {
      const startOnDemand = process.platform === 'win32' ? startStrata : undefined;
      urls.strata = await listen(startBridge({ port: 0, startOnDemand })) + '/api/codex/v1';
    }
    const localTargets = Object.fromEntries(aliases.map(alias => {
      const { backend, model } = routes[alias];
      if (!Object.hasOwn(urls, backend) || (backend === 'mac' && !managedMac.has(model)) ||
          (backend === 'strata' && model !== STRATA_MODEL)) throw new Error('Invalid local route.');
      return [alias, { url: urls[backend], model }];
    }));
    gateway = await startHybridGateway({ port: listenPort, configDir, instance, localTargets,
      localCatalogPath: file, localModelAliases: aliases, isReservedLocal: isLocal,
      requestTimeoutMs: 1500000, catalogTimeoutMs: 15000, maxRequestBytes: 64 * 1024 * 1024 });
    return { gateway, close };
  } catch (e) {
    await close();
    throw e;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const runtime = await startDesktop();
  for (const sig of ['SIGINT', 'SIGTERM']) process.once(sig, () => {
    void runtime.close().then(() => process.exit(0));
  });
}
