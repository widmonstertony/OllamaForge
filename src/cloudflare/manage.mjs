import {withConfig} from './archive-config.mjs';
import {MODEL, cloudModels} from './protocol.mjs';
import {createHash, randomBytes} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {homedir} from 'node:os';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {copyFileSync,readFileSync,writeFileSync,existsSync,mkdirSync} from 'node:fs';

process.umask(0o077);
if(process.platform!=='darwin') throw Error('This connector installer requires macOS');
const src=fileURLToPath(new URL('.',import.meta.url));
const dir=join(homedir(),'Library','Application Support','OllamaForge','cloudflare-example');
const file=join(dir,'bridge.json'), client=join(dir,'access.txt');
const action=process.argv[2];
const read=p=>readFileSync(p,'utf8').trim();
const key=()=>randomBytes(32).toString('base64url');
const digest=s=>createHash('sha256').update(s).digest('hex');
const run=(cmd,args,opts={})=>execFileSync(cmd,args,{stdio:'inherit',cwd:dir,...opts});
const label='com.ollamaforge.example-chat';
const plist=join(homedir(),'Library','LaunchAgents',label+'.plist');
const domain='gui/'+process.getuid();

if(action==='init'){
  const host=process.argv[3];
  if(!/^ollamaforge-relay\.[a-z0-9-]+\.workers\.dev$/.test(host))throw Error('Expected ollamaforge-relay.<subdomain>.workers.dev');
  mkdirSync(dir,{recursive:true,mode:0o700});
  if(existsSync(file)||existsSync(client))throw Error('Already configured');
  const model=process.argv[4];
  if(!/^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,127}$/.test(model||'') || model.includes('..') ||
      /cloud/i.test(model))throw Error('Supply a local Ollama model name or the forge keyword');
  const cron=process.argv.includes('--openclaw') ? execFileSync('/usr/bin/which',['openclaw'],{encoding:'utf8'}).trim() : null;
  const peer=process.argv.includes('--peer');
  writeFileSync(file,JSON.stringify({host,secret:key(),cron,peer,model}),{flag:'wx',mode:0o600});
  writeFileSync(client,key()+'\n',{flag:'wx',mode:0o600});
  console.log('Created private connector configuration and access.txt in',dir);
}else if(action==='stop'){
  run('launchctl',['bootout',domain+'/'+label]);
}else{
  const {host,secret}=JSON.parse(read(file));
  if(!/^ollamaforge-relay\.[a-z0-9-]+\.workers\.dev$/.test(host))throw Error('Invalid Worker host');
  const token=read(client);
  if(![token,secret].every(t=>/^[\w-]{43}$/.test(t))||token===secret)throw Error('Bad keys');
  const deployed=join(dir,'deployed-host.txt');
  if(['check','smoke','install'].includes(action) && (!existsSync(deployed)||read(deployed)!==host)){
    throw Error('Deploy and verify the Worker hostname first');
  }
  if(action==='deploy'||action==='build'){
    const wrangler=resolve(src,'.tools/node_modules/.bin/wrangler');
    const output=withConfig(src,dir,config=>run(wrangler,['deploy','--config',config,'--var','CLIENT_HASH:'+digest(token),
      '--var','BRIDGE_HASH:'+digest(secret),
      '--var','LIVE:'+((process.argv.includes('--live')||process.argv.includes('--cloud-live'))?'on':'off'),
      '--var','CLOUD_LIVE:'+(process.argv.includes('--cloud-live')?'on':'off'),
      '--var','CLOUD_CHAT:'+(process.argv.includes('--workers-ai')?'on':'off'),...(action==='build'?['--dry-run']:[])],
      {cwd:src,stdio:['inherit','pipe','inherit'],encoding:'utf8',env:{...process.env,NO_COLOR:'1',WRANGLER_SEND_METRICS:'false',WRANGLER_HIDE_BANNER:'true'}}));
    process.stdout.write(output);
    if(action==='deploy'){
      if(!output.split(/\r?\n/).some(line=>line.trim()==='https://'+host))
        throw Error('Worker hostname did not match the configured account. Verify the deployment before connecting.');
      writeFileSync(deployed,host,{mode:0o600});
    }
  }else if(action==='install'){
    for(const f of ['package.json','package-lock.json','connector.mjs','protocol.mjs'])copyFileSync(join(src,f),join(dir,f));
    run('npm',['ci','--ignore-scripts','--no-fund','--no-audit']);
    const xml=s=>s.replaceAll('&','&amp;').replaceAll('<','&lt;');
    const binary=join(dir,'connector.mjs');
    const path='/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin';
    const data='<?xml version="1.0" encoding="UTF-8"?>'+
      '<plist version="1.0"><dict><key>Label</key><string>'+label+'</string>'+
      '<key>ProgramArguments</key><array><string>'+xml(execFileSync('/usr/bin/which',['node'],{encoding:'utf8'}).trim())+'</string><string>'+xml(binary)+'</string></array>'+
      '<key>WorkingDirectory</key><string>'+xml(dir)+'</string>'+
      '<key>EnvironmentVariables</key><dict><key>PATH</key><string>'+path+'</string></dict>'+
      '<key>RunAtLoad</key><true/><key>KeepAlive</key><true/><key>ThrottleInterval</key><integer>30</integer>'+
      '<key>ProcessType</key><string>Background</string></dict></plist>';
    if(existsSync(plist)&&!read(plist).includes(xml(binary)))throw Error('Unexpected existing agent');
    writeFileSync(plist,data,{mode:0o600});
    run('plutil',['-lint',plist]);
    try{run('launchctl',['bootout',domain+'/'+label],{stdio:'ignore'});}catch{}
    for(let i=0;i<6;i++){
      try{run('launchctl',['bootstrap',domain,plist],{stdio:i===5?'inherit':'ignore'});break}
      catch(err){if(i===5)throw err;await new Promise(done=>setTimeout(done,1000))}
    }
  }else if(action==='smoke'){
    const hosted=process.argv.includes('--workers-ai');
    const models=hosted ? cloudModels : [MODEL];
    for(const model of models){
      const start=Date.now();
      const res=await fetch('https://'+host+'/v1/chat/completions',{
        method:'POST',redirect:'error',signal:AbortSignal.timeout(340000),
        headers:{Authorization:'Bearer '+token,'Content-Type':'application/json','X-OllamaForge-Wait':'1'},
        body:JSON.stringify({model,messages:[{role:'user',content:'Reply with only this text: relay-ready'}],max_tokens:hosted?256:64})
      });
      const answer=await res.json();
      if(!res.ok||answer.error||answer.model!==model||answer.choices?.[0]?.message?.content?.trim()!=='relay-ready'){
        throw Error(model+' smoke failed HTTP '+res.status+' '+(answer.error?.message||'Unexpected model or text'));
      }
      console.log('PASS relay-ready',model,Date.now()-start,'ms');
    }
  }else if(action==='check'){
    const url='https://'+host;
    const auth={Authorization:'Bearer '+token,'Content-Type':'application/json'};
    for(const [path,headers,status] of [['/',{},200],['/status',{},401],['/connector',auth,401],['/v1/models',auth,200],['/status',auth,200]]){
      const r=await fetch(url+path,{headers,redirect:'error',signal:AbortSignal.timeout(10000)});
      console.log(path,r.status);
      if(r.status!==status)throw Error('Unexpected HTTP status');
      if(path==='/status'&&status===200){
        const state=await r.json();
        console.log({online:state.online,busy:state.busy});
        if(!state.online)process.exitCode=1;
      }
    }
  }else throw Error('Use init, build, deploy, install, check, smoke or stop');
}
