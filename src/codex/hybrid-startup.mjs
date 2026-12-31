import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { root, state, manifest, discover, port, endpoint, isLocal } from '../../desktop-hybrid.mjs';
import { atomicWrite } from './ollama-chatgpt-hybrid.mjs';

const label = 'com.ollamaforge.desktop-hybrid';
const marker = 'openai_base_url = "' + endpoint + '" # OllamaForge desktop hybrid';
const splitBom = s => s.startsWith('\uFEFF') ? ['\uFEFF', s.slice(1)] : ['', s];

export function editConfig(text, enable) {
  const [bom, body] = splitBom(text);
  const top = body.split(/^\s*\[/m, 1)[0];
  const lines = top.split(/\r?\n/);
  const model = lines.find(line => /^\s*model\s*=/.test(line))?.match(/=\s*["']([^'"]+)["']/)?.[1];
  if (!enable) {
    if (isLocal(model)) throw new Error('Select a cloud default in Codex before disabling hybrid mode.');
    if (!lines.includes(marker)) return text;
    return bom + body.replace(marker + '\r\n', '').replace(marker + '\n', '');
  }
  if (lines.some(line => /^\s*["']?model_provider["']?\s*=/.test(line) &&
      !/^\s*model_provider\s*=\s*(?:"openai"|'openai')\s*(?:#.*)?$/.test(line))) {
    throw new Error('Custom provider detected. Restore the built-in OpenAI provider first.');
  }
  if (lines.some(line => /^\s*["']?(openai_base_url|model_catalog_json)["']?\s*=/.test(line) && line !== marker)) {
    throw new Error('Custom endpoint or static catalog detected. Restore native discovery first.');
  }
  return lines.includes(marker) ? text : bom + marker + (body.includes('\r\n') ? '\r\n' : '\n') + body;
}

function xml(s) {
  return s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}
export function agent(node, directory) {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<plist version="1.0"><dict>',
    '<key>Label</key><string>' + label + '</string>',
    '<key>ProgramArguments</key><array><string>' + xml(node) + '</string><string>' +
      xml(path.join(directory, 'desktop-hybrid.mjs')) + '</string></array>',
    '<key>RunAtLoad</key><true/><key>KeepAlive</key><true/>',
    '<key>ThrottleInterval</key><integer>15</integer>',
    '<key>StandardErrorPath</key><string>' + xml(path.join(directory, '.runtime/desktop-hybrid/error.log')) + '</string>',
    '</dict></plist>', '',
  ].join('\n');
}

function service(mode, settings) {
  const options = { windowsHide: true, stdio: 'inherit' };
  if (process.platform === 'win32') {
    const env = { ...process.env };
    delete env.PSModulePath;
    execFileSync(path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File',
        path.join(root, 'windows/Hybrid-Startup.ps1'), '-Mode', mode], { ...options, env });
    return;
  }
  if (process.platform !== 'darwin') throw new Error('Requires macOS or Windows.');
  const domain = 'gui/' + process.getuid();
  const plist = path.join(os.homedir(), 'Library/LaunchAgents', label + '.plist');
  const content = agent(settings.node, root);
  const ctl = (...args) => execFileSync('/bin/launchctl', args, options);
  if (mode === 'enable') {
    fs.mkdirSync(path.dirname(plist), { recursive: true });
    fs.writeFileSync(plist, content, { flag: 'wx', mode: 0o600 });
    try { ctl('bootstrap', domain, plist); }
    catch (e) { fs.unlinkSync(plist); throw e; }
  } else if (fs.existsSync(plist)) {
    if (fs.readFileSync(plist, 'utf8') !== content) throw new Error('Refusing to remove a different LaunchAgent.');
    ctl('bootout', domain, plist);
    fs.unlinkSync(plist);
  }
}

async function checkPort() {
  await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => server.close(resolve));
  });
}

async function ready(instance) {
  for (let attempt = 0; attempt < 90; attempt++) {
    const health = await fetch(endpoint + '/health', { signal: AbortSignal.timeout(1200), redirect: 'error' })
      .then(r => r.json()).catch(() => null);
    if (health?.instance === instance && health.status === 'ok') return;
    if (health) throw new Error('Another listener owns the gateway port.');
    await delay(500);
  }
  throw new Error('Gateway did not become ready.');
}

export async function install({ configDir, file = manifest, register = service, check = checkPort,
  wait = ready, catalog = discover, enable }) {
  const config = path.join(configDir, 'config.toml');
  const before = fs.readFileSync(config, 'utf8');
  const after = editConfig(before, enable);
  const folder = path.dirname(file);
  const current = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
  if (current && current.configDir !== configDir) throw new Error('Different CODEX_HOME owns this installation.');
  function save() {
    if (fs.readFileSync(config, 'utf8') !== before) throw new Error('Codex configuration changed. Retry.');
    if (before === after) return;
    const backup = path.join(folder, 'config-' + randomUUID() + '.toml');
    fs.writeFileSync(backup, before, { flag: 'wx', mode: 0o600 });
    console.log('Config backup:', backup);
    atomicWrite(config, after);
  }
  if (!enable) {
    if (!current) {
      if (before !== after) throw new Error('Disable from the original checkout.');
      return;
    }
    save();
    register('disable', current);
    fs.unlinkSync(file);
    return;
  }
  if (current) {
    await wait(current.instance);
    save();
    return;
  }
  await check();
  const settings = { ...await catalog(configDir), configDir, instance: randomUUID(), node: process.execPath };
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify(settings), { flag: 'wx', mode: 0o600 });
  let started = false;
  try {
    register('enable', settings);
    started = true;
    await wait(settings.instance);
    save();
  } catch (e) {
    if (started) register('disable', settings);
    fs.unlinkSync(file);
    throw e;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const mode = process.argv[2];
  if (!['enable', 'disable'].includes(mode)) throw new Error('Use hybrid:enable or hybrid:disable.');
  const configDir = path.resolve(process.env.CODEX_HOME ?? path.join(os.homedir(), '.codex'));
  await install({ configDir, enable: mode === 'enable' });
  console.log('Desktop hybrid: ' + mode + ' complete. Reopen Codex after active tasks finish.');
}
