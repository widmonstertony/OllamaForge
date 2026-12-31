import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { OLLAMA_ENV, TARGET, verifyTargetFile } from '../src/codex/deploy.mjs';
import { buildDirectShortcut, installDirectShortcut } from '../macos/install-direct-shortcut.mjs';

assert.equal(TARGET.bytes, 13_083_052_416);
assert.equal(TARGET.sha256, '89434f23dc89c5f990894e3fe9fdad19d88c370f0d3638a176f29933f218b78b');
assert.equal(TARGET.alias, 'qwen3.8-codex-iq4-xs-64k');
assert.equal(TARGET.longContextAlias, 'qwen3.8-codex-iq4-xs-110k');
assert.equal(OLLAMA_ENV.OLLAMA_KV_CACHE_TYPE, 'q4_0');
assert.equal(OLLAMA_ENV.OLLAMA_CONTEXT_LENGTH, '110000');
assert.equal(OLLAMA_ENV.OLLAMA_NUM_PARALLEL, '1');
assert.match(buildDirectShortcut({ nodePath: '/usr/local/bin/node', connectorPath: '/repo/connect.mjs' }), /connect\.mjs' --launch --no-shortcut/);
const iq4Modelfile = fs.readFileSync(new URL('../models/Modelfile.qwen38-iq4-110k', import.meta.url), 'utf8');
const iq4DailyModelfile = fs.readFileSync(new URL('../models/Modelfile.qwen38-iq4-64k', import.meta.url), 'utf8');
for (const template of [iq4Modelfile, iq4DailyModelfile]) {
  const source = template.match(/^FROM (.+)$/m)[1].trim();
  assert.equal(path.normalize(path.join('models', source)), TARGET.relativePath);
}
assert.match(iq4Modelfile, /TEMPLATE """/);
assert.match(iq4Modelfile, /range .*\.Messages/);
assert.match(iq4Modelfile, /range \.Tools/);
assert.doesNotMatch(iq4Modelfile, /System message must be at the beginning/);
assert.match(iq4Modelfile, /Never end a response with only a plan or private reasoning/);
assert.match(iq4Modelfile, /PARAMETER temperature 0/);
assert.match(iq4DailyModelfile, /PARAMETER num_ctx 65536/);
assert.match(iq4DailyModelfile, /PARAMETER draft_num_predict 0/);
assert.match(iq4DailyModelfile, /Never end a response with only a plan or private reasoning/);
const deploySource = fs.readFileSync(new URL('../src/codex/deploy.mjs', import.meta.url), 'utf8');
assert.match(deploySource, /This second system message verifies Codex compatibility/);
assert.match(deploySource, /Codex tool smoke test failed/);
assert.match(deploySource, /Codex autonomous tool smoke test failed/);

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'ollamaforge-deploy-'));
try {
  const invalidModel = path.join(work, 'model.gguf');
  fs.writeFileSync(invalidModel, 'not a model');
  assert.equal(await verifyTargetFile(invalidModel), false);

  const shortcut = installDirectShortcut({ desktopDir: work, applicationName: 'Codex' });
  assert.equal(path.basename(shortcut), '本地 Codex（Ollama 直连）.command');
  if (process.platform !== 'win32') assert.equal(fs.statSync(shortcut).mode & 0o777, 0o755);

  const windowsInstaller = fs.readFileSync(new URL('../windows/Install-WindowsShortcuts.ps1', import.meta.url), 'utf8');
  assert.match(windowsInstaller, /Launch-Codex-Connected\.ps1/);
  assert.doesNotMatch(windowsInstaller, /Launch-Codex-GUI\.ps1/);
  const windowsLauncher = fs.readFileSync(new URL('../Launch-Codex-Connected.ps1', import.meta.url), 'utf8');
  assert.match(windowsLauncher, /connect\.mjs/);
  assert.match(windowsLauncher, /--no-shortcut/);
  assert.match(windowsLauncher, /\$LASTEXITCODE/);
  assert.doesNotMatch(windowsLauncher, /Stop-Process|taskkill|auth\.json|api\/codex\/v1\/models/);
  assert.match(windowsLauncher, /shell:AppsFolder/);
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}

console.log('PASS: one-command deployment constants, integrity checks, and direct desktop shortcuts.');
