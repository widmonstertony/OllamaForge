#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { parseArgs } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { appHome, installRuntime, isolatedEnv, privateDir, version } from '../src/openclaw/macos-install.mjs';
import { savedModel, selectModel, createProfile, validatePort, channels, channelPresent, checkIdle, privateQQ, channelStatus } from '../src/openclaw/macos-profile.mjs';
import { connectGateway, gatewayReply, loadGatewayIdentity } from '../src/openclaw/openclaw-gateway.mjs';

function json(file) {
  if (!fs.existsSync(file)) return {};
  try { return JSON.parse(fs.readFileSync(file,'utf8')); }
  catch { throw Error('无法安全读取 ' + path.basename(file) + '，没有覆盖。'); }
}
const sourcePath = process.env.OPENCLAW_STATE_DIR || path.join(process.env.OPENCLAW_HOME || os.homedir(), '.openclaw');
const managed = path.join(appHome,'profile');
function indexedWeChat(dir) {
  const index=path.join(dir,'openclaw-weixin','accounts.json');
  return fs.existsSync(index) && json(index).length>0;
}
function status(source) {
  const show = (label,config,exe,prefix,env,cwd) => {
    let report;
    if (Object.values(channels).some(item=>channelPresent(config,item))) {
      const r = spawnSync(exe,[...prefix,'channels','status','--json','--timeout','12000'],
        {env,cwd,encoding:'utf8',timeout:25000});
      try { if (r.status===0) report=JSON.parse(r.stdout); } catch {}
    }
    console.log(label+' · '+channelStatus(config,report));
  };
  show('原 OpenClaw',source,'openclaw',[],process.env,os.homedir());
  if (source.gateway) {
    const result=spawnSync('openclaw',['cron','list','--json','--timeout','12000'],
      {encoding:'utf8',timeout:25000,cwd:os.homedir()});
    try {
      const data=JSON.parse(result.stdout);
      for (const job of data.jobs ?? data.automations ?? []) {
        if (!/briefing|晨报/i.test(job.name ?? '')) continue;
        const state=job.state || {};
        const last=state.lastRunStatus ?? state.lastStatus;
        const next=job.enabled && state.nextRunAtMs ? new Date(state.nextRunAtMs).toLocaleString('zh-CN') : '';
        console.log('晨报 · '+(job.enabled?'已启用':'已停用')+(next?' · 下次 '+next:'')+
          (state.runningAtMs?' · 运行中':last==='ok'?' · 上次成功':last==='error'?' · 上次失败':''));
      }
    } catch { console.log('暂时无法确认原网关定时任务。'); }
  }
  const file = path.join(sourcePath,'wechat-bridge','forge-inbox.json');
  if (fs.existsSync(file) && fs.statSync(file).size < 5*1024*1024) {
    const {heartbeat,status,gap}=json(file);
    const online=status==='online' && Number.isFinite(heartbeat) && Math.abs(Date.now()-heartbeat)<120000;
    console.log('微信私人收件箱 · '+(online?'桥在线':'未确认在线')+(gap?' · 有断档标记':''));
  }
  const saved=json(path.join(managed,'state','openclaw.json'));
  if (saved.gateway) {
    const cli=path.join(appHome,'runtime-'+version,'node_modules','openclaw','openclaw.mjs');
    show('独立 OpenClaw',saved,process.execPath,[cli],isolatedEnv(managed,saved.gateway.port),managed);
  }
}
function existing() {
  return json(process.env.OPENCLAW_CONFIG_PATH || path.join(process.env.OPENCLAW_STATE_DIR || sourcePath, 'openclaw.json'));
}
function run(bin, args, env, cwd, interactive=false) {
  env={...env};
  if (interactive) delete env.OPENCLAW_NO_PROMPT;
  const result = spawnSync(process.execPath, [bin, ...args], {env, cwd,
    stdio:interactive ? 'inherit' : 'pipe', timeout: interactive ? 600000 : 90000});
  if (result.status !== 0) throw Error('OpenClaw ' + args.slice(0,2).join(' ') + ' 未完成。');
}
async function vacant(port) {
  const server = net.createServer();
  try {
    server.listen(port,'127.0.0.1');
    await once(server,'listening');
  } catch { throw Error('端口 ' + port + ' 正在使用，未停止已有进程。'); }
  finally { server.close(); }
}
function init(home, model, port) {
  const env = isolatedEnv(home,port);
  for (const dir of [env.OPENCLAW_STATE_DIR,env.TMPDIR,path.join(home,'workspace')]) privateDir(dir);
  const file = env.OPENCLAW_CONFIG_PATH;
  const config = json(file);
  if (fs.existsSync(file)) {
    const previous = savedModel(config);
    if (config.gateway?.port !== port || config.gateway?.bind !== 'loopback' || !previous ||
        previous.baseUrl !== model.baseUrl || previous.id !== model.id || previous.context !== model.context)
      throw Error('独立配置与所选模型或端口不符。已保留原文件，请检查独立设置。');
  } else {
    fs.writeFileSync(file,JSON.stringify(createProfile(model,home,port),null,2)+'\n',{mode:0o600,flag:'wx'});
  }
  return {env,config:json(file)};
}
async function gateway(bin, home, model, port, test, open) {
  const {env,config} = init(home,model,port);
  if (config.channels?.qqbot) {
    const qq=config.channels.qqbot;
    if (JSON.stringify(qq)!==JSON.stringify(privateQQ(qq)))
      throw Error('独立 QQ 账号未限制群聊或私聊白名单，未启动。');
  }
  run(bin,['config','validate'],env,home);
  const log = path.join(home,'gateway.log');
  const fd = fs.openSync(log,fs.constants.O_CREAT|fs.constants.O_TRUNC|fs.constants.O_WRONLY|fs.constants.O_NOFOLLOW,0o600);
  const started = Date.now();
  let child;
  try {
    child = spawn(process.execPath,[bin,'gateway','run','--bind','loopback','--port',String(port)],
      {env, cwd:home, stdio:['ignore',fd,fd]});
  } finally { fs.closeSync(fd); }
  const stopped = once(child,'exit');
  const stop = () => { if (child.exitCode===null && !child.signalCode) child.kill('SIGTERM'); };
  process.once('SIGINT',stop); process.once('SIGTERM',stop);
  let client;
  try {
    while (Date.now()-started < 120000) {
      if (child.exitCode !== null || child.signalCode) throw Error('独立网关提前退出，日志在 '+log);
      try {
        const r=await fetch('http://127.0.0.1:'+port+'/readyz',{redirect:'error',signal:AbortSignal.timeout(1800)});
        if (r.ok && (await r.json()).ready===true) break;
      } catch {}
      await sleep(700);
    }
    if (Date.now()-started>=120000) throw Error('独立网关未在两分钟内就绪。');
    client=await connectGateway({config,identity:loadGatewayIdentity(path.join(home,'identity.json')),clientVersion:version});
    console.log('独立网关认证成功，端口 '+port+'，启动耗时 '+(Date.now()-started)+' ms。');
    if (test) {
      await checkIdle(model);
      const marker = 'OF'+randomBytes(4).toString('hex').toUpperCase();
      console.log('已提交本机自测，冷启动可能需要数分钟。');
      const progress=setInterval(()=>console.log('正在等本地模型回复，网关启动后已过 '+Math.round((Date.now()-started)/1000)+' 秒。'),30000);
      const reply=await gatewayReply(client,{sessionKey:'agent:main:ollamaforge-isolation-check',
        message:'请只输出以下校验码，不调用工具，不解释。'+marker, marker,timeoutMs:600000}).finally(()=>clearInterval(progress));
      console.log(JSON.stringify({verified:true,exact:reply.text.trim()===marker,model:model.id,context:model.context,
        firstTextMs:reply.firstTextMs,totalMs:reply.settledMs,channels:Object.keys(config.channels || {}).length}));
    } else {
      client.close();
      console.log('按 Ctrl+C 关闭独立实例。');
      if (open) run(bin,['dashboard'],env,home);
      const [code, signal] = await stopped;
      if (code && !signal) throw Error('独立网关退出，请检查 '+log);
    }
  } finally {
    client?.close();
    stop();
    const timer = setTimeout(()=>{ if (child.exitCode===null && !child.signalCode) child.kill('SIGKILL'); },12000);
    try { await stopped; } finally {
      clearTimeout(timer);
      process.removeListener('SIGINT',stop); process.removeListener('SIGTERM',stop);
    }
  }
}
async function main() {
  if (process.platform!=='darwin') throw Error('请在 Mac 上运行此命令。');
  const {values:opts,positionals:[action]}=parseArgs({allowPositionals:true,options:{
    base:{type:'string'},model:{type:'string'},context:{type:'string'},port:{type:'string'},'no-open':{type:'boolean'},
  }});
  const source=existing();
  if (action==='status') return status(source);
  const item=Object.hasOwn(channels,action) ? channels[action] : undefined;
  if (item && (channelPresent(source,item) || (action==='wechat' && indexedWeChat(sourcePath)))) {
    console.log('已有 OpenClaw 配置了 '+item.name+'。保留原连接，不会重复扫码、登录或接管消息。');return;
  }
  if (!item && !['setup','launch','test'].includes(action)) throw Error('请选择 setup、launch、test、qq 或 wechat。');
  const [major,minor]=process.versions.node.split('.').map(Number);
  if (!(major===24 && minor>=16 || major===26 && minor>=1)) throw Error('请使用 Node.js 24.22.3 或更新的 24.x，或支持的 26.x。');
  const bin=installRuntime();
  const test=action==='test';
  const previous=json(path.join(managed,'state','openclaw.json'));
  const port=validatePort(Number(opts.port ?? (test ? 20789 : previous.gateway?.port ?? 19789)),source.gateway?.port);
  if (test) validatePort(port,previous.gateway?.port ?? 19789);
  const model=await selectModel(savedModel(previous) ? previous : source,opts);
  console.log('本机模型 '+model.id+'，上下文 '+model.context+'。');
  await vacant(port);
  if (test) {
    await checkIdle(model);
    const home=fs.mkdtempSync(path.join(appHome,'self-test-'));
    await gateway(bin,home,{...model,maxTokens:256},port,true,false);
    fs.rmSync(home,{recursive:true,force:true});
    return;
  }
  const home=privateDir(managed);
  if (action==='launch') return gateway(bin,home,model,port,false,!opts['no-open']);
  const {env,config}=init(home,model,port);
  if (item) {
    if (config.channels?.[item.channel] || (action==='wechat' && indexedWeChat(env.OPENCLAW_STATE_DIR))) throw Error('独立配置已有此渠道，已保留绑定。');
    if (!process.stdin.isTTY) throw Error('请在本机交互式终端扫码。');
    if (!config.plugins?.entries?.[item.plugin]) run(bin,['plugins','install','npm:'+item.pkg],env,home,true);
    run(bin,['plugins','enable',item.plugin],env,home,true);
    run(bin,['channels','login','--channel',item.channel],env,home,true);
    if (action==='qq') {
      // Keep credentials out of argv, stdout and process listings.
      const next=json(env.OPENCLAW_CONFIG_PATH);
      next.channels.qqbot=privateQQ(next.channels?.qqbot);
      const tmp=env.OPENCLAW_CONFIG_PATH+'.'+randomBytes(8).toString('hex');
      fs.writeFileSync(tmp,JSON.stringify(next,null,2)+'\n',{flag:'wx',mode:0o600});
      fs.renameSync(tmp,env.OPENCLAW_CONFIG_PATH);
    }
    run(bin,['config','validate'],env,home);
    console.log('请启动独立网关接收消息。运行 npm run status:macos-openclaw 核对。');
    return;
  }
  run(bin,['config','validate'],env,home);
  console.log('独立安装和配置已校验。运行 npm run launch:macos-openclaw 打开。');
}
main().catch(error=>{console.error(error.message);process.exitCode=1;});
