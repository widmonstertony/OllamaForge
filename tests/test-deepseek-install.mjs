import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { installHarness } from '../src/harness/deepseek-install.mjs';
import { DSH_PACKAGES, DSH_VERSION, buildHarnessPatch, resolveHarnessOptions, desktopFingerprint, canReuseDesktop } from '../deepseek-harness.mjs';
import { selectTools } from '../deepseek-strata-tools.mjs';

const runtime = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh upgrade-'));
const dependencies = DSH_PACKAGES.map(name => [name, DSH_VERSION]);
const previous = DSH_PACKAGES.map(name => [name, '0.3.0-rc.4']);
const put = (dir, name, text) => {
  const file = path.join(dir, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
const read = name => fs.readFileSync(path.join(runtime, name), 'utf8');
const version = () => JSON.parse(read('node_modules/@deepseek-ai/dsh/package.json')).version;
function install(dir, deps) {
  for (const [name, version] of deps) put(dir, `node_modules/${name}/package.json`, JSON.stringify({ version }));
  put(dir, 'node_modules/@deepseek-ai/dsh/lib/bin.js', '');
  for (const file of ['package.json', 'package-lock.json']) put(dir, file, JSON.stringify(Object.fromEntries(deps)));
}
const saved = { baseURL: 'http://127.0.0.1:8080/v1', model: 'qwen3.8-flash-next-iq3_s', contextWindow: 131072,
  api: 'openai-completions', workspace: path.join(os.tmpdir(), '原项目'), port: 38296 };
const files = {
  'desktop.ready': 'old receipt',
  'connection.json': JSON.stringify(saved),
  'home/sessions/project/old/session.v4.jsonl.zstd': 'old conversation',
  'home/attachments/original.png': 'original attachment',
  'home/profiles/web/cordis.patch.yml': 'custom language',
  'web-guard.patch.yml': 'old web',
  'headless-guard.patch.yml': 'old headless',
  'ollamaforge.patch.yml': 'old patch',
};
function preserved() {
  for (const [name, value] of Object.entries(files)) assert.equal(read(name), value, name);
}
try {
  const never = () => assert.fail('unexpected operation');
  await installHarness(runtime, previous, { install, stop: never, configure: changed => assert.equal(changed, true) });
  for (const [name, value] of Object.entries(files)) put(runtime, name, value);
  const originalLock = read('package-lock.json');
  let stops = 0;
  const stop = () => { assert.equal(version(), '0.3.0-rc.4'); stops++; };
  for (const [hooks, expected] of [
    [{ install: () => { throw new Error('offline'); }, stop: never }, /offline/],
    [{ install: dir => install(dir, dependencies.slice(0, -1)), stop: never }, /Incomplete/],
    [{ stop: () => { throw new Error('busy'); } }, /busy/],
    [{ configure() {
      assert.equal(version(), DSH_VERSION);
      for (const name of Object.keys(files).filter(n => n.endsWith('.yml') || n === 'connection.json' || n === 'desktop.ready')) put(runtime, name, 'partial');
      throw new Error('invalid profile');
    } }, /invalid profile/],
  ]) {
    await assert.rejects(installHarness(runtime, dependencies, { install, stop, configure: never, ...hooks }), expected);
    assert.equal(version(), '0.3.0-rc.4');
    assert.equal(read('package-lock.json'), originalLock);
    preserved();
  }
  await installHarness(runtime, dependencies, { install, stop, async configure(changed) {
    assert.equal(changed, true);
    await assert.rejects(installHarness(runtime, dependencies, {}), /in progress/);
    assert.equal(version(), '0.4.0-rc.2');
    const options = resolveHarnessOptions({ command: 'launch' }, JSON.parse(read('connection.json')));
    assert.equal(options.workspace, saved.workspace);
    assert.equal(options.port, saved.port);
    assert.equal(options.context, 131072);
    const plugins = buildHarnessPatch(saved).flatMap(row => row.insert ?? []).map(row => row.id);
    for (const id of ['ollamaforge-strata-tools', 'ollamaforge-computer-driver', 'ollamaforge-chrome']) assert.ok(plugins.includes(id));
    const available = ['pwsh', 'cua_driver_native__click', 'mcp__chrome-devtools-mcp__fill'];
    assert.deepEqual(selectTools(['github', 'desktop', 'chrome'], available).sort(), available.sort());
  } });
  assert.equal(stops, 2);
  await installHarness(runtime, dependencies, { install: never, stop: never, configure: changed => assert.equal(changed, false) });
  preserved();
  assert.equal(fs.existsSync(path.join(runtime, '.installing')), false);
  assert.equal(fs.readdirSync(runtime).some(name => name.startsWith('.retired-')), false);
  put(runtime, 'connection.json', JSON.stringify({ ...saved, workspace: os.tmpdir() }));
  put(runtime, 'node_modules/undici/package.json', '{"version":"8.14.1"}');
  assert.equal(canReuseDesktop(runtime), false);
  put(runtime, 'desktop.ready', desktopFingerprint(runtime));
  for (const file of ['connection.json', 'web-guard.patch.yml', 'headless-guard.patch.yml', 'ollamaforge.patch.yml',
    'home/profiles/web/cordis.patch.yml', 'node_modules/undici/package.json', 'node_modules/@deepseek-ai/dsh/lib/bin.js']) {
    const before = read(file);
    put(runtime, file, before + ' ');
    assert.equal(canReuseDesktop(runtime), false, file);
    put(runtime, file, before);
  }
  for (const file of ['.installing', 'migration-request.json']) {
    put(runtime, file, 'busy');
    assert.equal(canReuseDesktop(runtime), false, file);
    fs.unlinkSync(path.join(runtime, file));
  }
  assert.equal(canReuseDesktop(runtime), true);
  console.log('PASS: clean Harness install, offline/incomplete/busy protection, rollback, upgrade, tools and idempotent relaunch.');
} finally {
  fs.rmSync(runtime, { force: true, recursive: true, maxRetries: 4 });
}
