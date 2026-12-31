import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

export const version = '2026.11.6';
export const appHome = path.join(os.homedir(), 'Library', 'Application Support', 'OllamaForge', 'OpenClaw');

export function privateDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(dir);
  if (!st.isDirectory() || st.uid !== process.getuid() || (st.mode & 0o077)) {
    throw Error('OpenClaw 目录需要是当前用户的私有目录，不能是符号链接。');
  }
  return dir;
}

export function isolatedEnv(home, port) {
  // Never inherit another profile's credentials, plugins, transport or gateway service identity.
  const state = path.join(home, 'state');
  return {
    HOME: home, OPENCLAW_HOME: home, OPENCLAW_PROFILE: path.basename(home).startsWith('self-test-') ? 'ollamaforge-test' : 'ollamaforge',
    OPENCLAW_STATE_DIR: state, OPENCLAW_CONFIG_PATH: path.join(state, 'openclaw.json'),
    OPENCLAW_GATEWAY_PORT: String(port), OPENCLAW_DISABLE_BONJOUR: '1',
    OPENCLAW_NO_RESPAWN: '1', OPENCLAW_NO_PROMPT: '1',
    TMPDIR: path.join(home, 'tmp'), XDG_CONFIG_HOME: path.join(home, 'config'),
    XDG_CACHE_HOME: path.join(home, 'cache'), XDG_DATA_HOME: path.join(home, 'data'),
    PATH: [path.dirname(process.execPath), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':'),
    LANG: 'en_US.UTF-8', TERM: process.env.TERM || 'xterm-256color',
  };
}

export function installRuntime(base = appHome) {
  if (process.platform !== 'darwin') throw Error('此安装命令仅适用于 macOS。');
  privateDir(base);
  const dest = path.join(base, 'runtime-' + version);
  const cli = root => path.join(root, 'node_modules', 'openclaw', 'openclaw.mjs');
  function validate(root) {
    const bin = cli(root);
    const pkg = JSON.parse(fs.readFileSync(path.join(path.dirname(bin), 'package.json'), 'utf8'));
    if (pkg.name !== 'openclaw' || pkg.version !== version || !fs.statSync(bin).isFile()) {
      throw Error('独立 OpenClaw 安装不完整。');
    }
    return bin;
  }
  if (fs.existsSync(dest)) return validate(privateDir(dest));
  const temp = fs.mkdtempSync(path.join(base, '.install-'));
  try {
    const home = privateDir(path.join(base, 'installer'));
    privateDir(path.join(home, 'tmp'));
    const npm = process.env.npm_execpath || path.join(path.dirname(process.execPath), 'npm');
    fs.writeFileSync(path.join(temp, 'package.json'), '{"private":true}\n', {flag:'wx', mode:0o600});
    console.log('正在安装独立的 OpenClaw ' + version + '，首次安装需要下载依赖。');
    const result = spawnSync(process.execPath, [npm, 'install', '--prefix', temp, '--save-exact',
      '--registry=https://registry.npmjs.org/', '--ignore-scripts', '--no-audit', '--no-fund',
      'openclaw@' + version], {
      cwd: temp, env: isolatedEnv(home, 19789), stdio: 'inherit', timeout: 900000,
    });
    if (result.status !== 0) throw Error('安装失败，未修改原有 OpenClaw。检查 npm 和网络后重试。');
    validate(temp);
    fs.renameSync(temp, dest);
    return cli(dest);
  } finally {
    fs.rmSync(temp, {recursive:true, force:true});
  }
}
