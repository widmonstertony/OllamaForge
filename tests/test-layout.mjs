// Check paths that imports alone cannot cover, without starting any services.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const read = name => fs.readFileSync(path.join(root, name), 'utf8');
const { scripts } = JSON.parse(read('package.json'));
for (const [name, command] of Object.entries(scripts)) {
  for (const match of command.matchAll(/(?:^|\s)([\w./-]+\.(?:mjs|ps1|py))(?=\s|$)/g)) {
    assert.ok(fs.existsSync(path.join(root, match[1])), name + ' references ' + match[1]);
  }
}

for (const dir of ['.', 'windows']) {
  const files = fs.readdirSync(path.join(root, dir)).filter(name => name.endsWith('.ps1'));
  for (const file of files) {
    const source = read(path.join(dir, file));
    for (const [, base, target] of source.matchAll(/Join-Path (\$PSScriptRoot|\(Split-Path -Parent \$PSScriptRoot\)) '([^']+\.(?:ps1|mjs|cs|py|ico|json))'/gi)) {
      // Optional local hook and runtime-generated files are outside the checkout.
      if (target.startsWith('.runtime') || target === 'Stop-LocalModel.ps1') continue;
      const parent = base === '$PSScriptRoot' ? dir : path.dirname(dir);
      const resolved = path.resolve(root, parent, target.replaceAll('\\', '/'));
      assert.ok(fs.existsSync(resolved), file + ' references ' + target);
    }
  }
}

for (const script of ['connect.mjs', 'desktop-hybrid.mjs', 'deepseek-harness.mjs',
  'Watch-CodexOllama.ps1', 'Run-HybridGateway.ps1', 'Start-StrataBackground.ps1', 'Open-DeepSeekHarness.ps1',
  'Run-OpenClaw.ps1', 'Open-OpenClaw.ps1', 'Run-JarvisStrata.ps1', 'Open-JarvisStrata.ps1']) {
  assert.ok(fs.existsSync(path.join(root, script)), 'Missing installed entry point ' + script);
}
console.log('PASS: npm commands, Windows script dependencies and persisted launch paths.');
