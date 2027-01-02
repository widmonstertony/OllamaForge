import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {ROOT, RUNTIME, parseHarnessArgs, savedHarnessOptions, connectHarness,
  launchHarness, getHarnessWebURL, waitForHarness} from '../deepseek-harness.mjs';
import {discoverMacModels} from './deepseek-models.mjs';

const settings = path.join(RUNTIME,'connection.json');
const id = 'org.ollamaforge.DeepSeek';
const appName = 'DeepSeek Harness.app';
const run = (tool, args) => execFileSync(tool, args, {encoding:'utf8', stdio:['ignore','pipe','inherit']});

export async function configure(args) {
  const options = savedHarnessOptions(parseHarnessArgs(['connect', ...args]), args.includes('--port'));
  if (!options['base-url'] && !options.model) {
    const detected = await discoverMacModels();
    if (detected) Object.assign(options, detected);
    else Object.assign(options, await discoverOllama(options));
  }
  await connectHarness(options);
}

export async function discoverOllama(options, read = async (url, body) => {
  const response = await fetch('http://127.0.0.1:11434' + url, {signal:AbortSignal.timeout(5000),
    redirect:'error', ...(body && {method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)})});
  if (!response.ok) throw Error('Ollama 模型查询失败');
  return response.json();
}) {
  const names = (await read('/api/tags')).models.map(m => m.name)
    .filter(name => typeof name === 'string' && !/(?:cloud|embed)/i.test(name));
  const choices = [];
  for (const model of names.sort((a,b) => Number(/qwen/i.test(b)) - Number(/qwen/i.test(a)))) {
    const info = await read('/api/show', {model});
    if (info.capabilities && !info.capabilities.includes('completion')) continue;
    const max = Object.entries(info.model_info ?? {}).find(([key]) => key.endsWith('.context_length'))?.[1];
    if (max && max < 4096) continue;
    choices.push({model, context:Math.min(Number(options.context ?? 32768), Number(max || 32768))});
    if (choices.length === 2) break;
  }
  if (!choices.length) throw Error('请先启动本地模型服务并安装可聊天的模型');
  const [first, second] = choices;
  return {'base-url':'http://127.0.0.1:11434/v1', api:'openai-completions', ...first,
    ...(second && {'extra-model':second.model, 'extra-context':second.context})};
}

async function desktopURL() {
  if (!fs.existsSync(settings)) throw Error('请先运行 npm run deploy:macos-deepseek');
  const {port} = JSON.parse(fs.readFileSync(settings));
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw Error('本机端口配置无效');
  const options = {port, noOpen:true};
  let online = true;
  try {
    const res = await fetch('http://127.0.0.1:' + port, {redirect:'manual',signal:AbortSignal.timeout(3000)});
    await res.body?.cancel();
  } catch (err) {
    if (err.cause?.code !== 'ECONNREFUSED') throw err;
    online = false;
  }
  if (online) {
    // Verify that the listening process belongs to this checkout before login.
    const pid = fs.readFileSync(path.join(RUNTIME,'web.pid'),'utf8').trim();
    if (!/^[1-9]\d*$/.test(pid) ||
        !run('/bin/ps',['-p',pid,'-o','args=']).trim().endsWith(path.join(ROOT,'deepseek-harness.mjs') + ' serve'))
      throw Error('端口已占用　无法核对本机 Harness');
    const children = run('/usr/bin/pgrep',['-P',pid]).trim().split(/\s+/);
    const listeners = run('/usr/sbin/lsof',['-nP','-t','-iTCP:' + port,'-sTCP:LISTEN']).trim().split(/\s+/);
    if (listeners.length !== 1 || !children.includes(listeners[0])) throw Error('本机服务与端口不匹配');
    await waitForHarness(options);
  } else {
    if (fs.existsSync(path.join(RUNTIME,'.installing'))) throw Error('正在升级　请稍后重试');
    await launchHarness(options);
  }
  return getHarnessWebURL(port);
}

function install(folder, desktop) {
  fs.mkdirSync(folder,{recursive:true});
  const app = path.join(folder, appName);
  const existing = fs.lstatSync(app, {throwIfNoEntry:false});
  const plist = 'Contents/Info.plist';
  if (existing && (existing.isSymbolicLink() || run('/usr/bin/plutil',['-extract','CFBundleIdentifier','raw',path.join(app,plist)]).trim() !== id))
    throw Error('同名应用已存在　未覆盖');
  const stage = fs.mkdtempSync(path.join(folder,'.forge-install-'));
  const next = path.join(stage,appName);
  const previous = path.join(stage,'previous.app');
  const binary = path.join(next,'Contents/MacOS/DeepSeek');
  const resources = path.join(next,'Contents/Resources');
  fs.mkdirSync(path.dirname(binary),{recursive:true});
  fs.mkdirSync(resources,{recursive:true});
  try {
    const info = {CFBundleName:'DeepSeek Harness', CFBundleDisplayName:'DeepSeek Harness',
      CFBundlePackageType:'APPL',CFBundleIdentifier:id,CFBundleExecutable:'DeepSeek',
      CFBundleShortVersionString:'1.0',CFBundleVersion:'1', LSMinimumSystemVersion:'13.0',
      NSHighResolutionCapable:true,CFBundleIconFile:'Harness.icns',NSPrincipalClass:'NSApplication',
      NSAppTransportSecurity:{NSAllowsLocalNetworking:true}, ForgeNode:process.execPath, ForgeRoot:ROOT};
    fs.writeFileSync(path.join(next,plist),JSON.stringify(info));
    run('/usr/bin/plutil',['-convert','xml1',path.join(next,plist)]);
    run('/usr/bin/xcrun',['swiftc','-O','-target', (process.arch==='arm64'?'arm64':'x86_64')+'-apple-macos13.0',
      path.join(ROOT,'macos/DeepSeek.swift'),'-o',binary]);
    const icons = path.join(stage,'Harness.iconset');
    fs.mkdirSync(icons);
    run(binary,['--iconset',icons]);
    run('/usr/bin/iconutil',['-c','icns',icons,'-o',path.join(resources,'Harness.icns')]);
    run('/usr/bin/codesign',['--force','--sign','-',next]);
    run('/usr/bin/codesign',['--verify','--strict',next]);
    if (existing) fs.renameSync(app,previous);
    try { fs.renameSync(next,app); } catch(err) {
      if (existing) fs.renameSync(previous,app);
      throw err;
    }
    if (desktop) {
      const link = path.join(os.homedir(),'Desktop',appName);
      if (fs.existsSync(path.dirname(link)) && !fs.lstatSync(link,{throwIfNoEntry:false})) fs.symlinkSync(app,link);
    }
    console.log('已安装 ' + app);
  } finally {
    if (fs.existsSync(app) || !fs.existsSync(previous)) fs.rmSync(stage,{recursive:true,force:true});
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.platform !== 'darwin') throw Error('此命令适用于 macOS');
    const [mode, ...args] = process.argv.slice(2);
    if (mode === 'window') {
      if (process.stdout.isTTY || process.env.FORGE_DESKTOP_PIPE !== '1') throw Error('请从应用打开');
      console.log = () => {};
      const url = await desktopURL();
      process.stdout.write(url);
    } else if (mode === 'deploy' || mode === 'install' || mode === 'preview') {
      if (mode === 'deploy') await configure(args);
      if (!fs.existsSync(settings)) throw Error('请先运行 npm run deploy:macos-deepseek');
      install(mode === 'preview' ? path.join(ROOT,'.runtime','preview') : path.join(os.homedir(),'Applications'),mode !== 'preview');
    } else throw Error('使用 deploy 或 install');
  } catch(error) { console.error(error.message); process.exitCode = 1; }
}
