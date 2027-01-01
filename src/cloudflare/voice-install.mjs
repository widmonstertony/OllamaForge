import {homedir} from 'node:os';
import {dirname,join,resolve} from 'node:path';
import {randomBytes} from 'node:crypto';
import {copyFileSync,existsSync,readFileSync,realpathSync,writeFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';

process.umask(0o077);
if(process.platform!=='darwin')throw Error('Requires macOS');
const dir=join(homedir(),'Library','Application Support','OllamaForge','cloudflare-example');
const label='com.ollamaforge.example-live';
const plist=join(homedir(),'Library','LaunchAgents',label+'.plist');
const domain='gui/'+process.getuid();
const binary=join(dir,'voice-host.mjs');
const xml=s=>s.replaceAll('&','&amp;').replaceAll('<','&lt;');
if(existsSync(plist)&&!readFileSync(plist,'utf8').includes(xml(binary)))throw Error('Unexpected existing agent');
const unload=()=>execFileSync('/bin/launchctl',['bootout',domain+'/'+label],{stdio:'ignore'});
if(process.argv[2]==='stop'){unload();process.exit(0)}
if(!existsSync(join(dir,'bridge.json'))||!existsSync(join(dir,'node_modules/ws')))throw Error('Install the text connector first');
const cli=execFileSync('/usr/bin/which',['openclaw'],{encoding:'utf8'}).trim();
const dist=join(dirname(realpathSync(cli)),'dist');
for(const p of ['openai','google']){
  if(!existsSync(join(dist,'extensions',p,'realtime-voice-provider.js')))throw Error('OpenClaw Live adapter unavailable');
}
const app=process.argv[2]==='--lamp'?realpathSync(resolve(process.argv[3])):null;
if(app){
  if(!app.endsWith('/JarvisLamp.app'))throw Error('Expected JarvisLamp.app');
  execFileSync('/usr/bin/codesign',['--verify','--deep','--strict',app]);
  const key=join(dir,'lamp-access.txt');
  if(!existsSync(key))writeFileSync(key,randomBytes(32).toString('base64url')+'\n',{mode:0o600,flag:'wx'});
}
for(const name of ['voice-host.mjs','voice-lamp.mjs'])copyFileSync(new URL(name,import.meta.url),join(dir,name));
writeFileSync(join(dir,'voice.json'),JSON.stringify({dist,app,climate:!!app&&process.argv.includes('--thermostat'),home:!!app&&process.argv.includes('--home-lights')}),{mode:0o600});
const args=[process.execPath,'--env-file-if-exists='+join(homedir(),'.openclaw','.env'),binary];
const data='<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict>'+
 '<key>Label</key><string>'+label+'</string><key>ProgramArguments</key><array>'+
 args.map(a=>'<string>'+xml(a)+'</string>').join('')+'</array>'+
 '<key>WorkingDirectory</key><string>'+xml(dir)+'</string>'+
 '<key>EnvironmentVariables</key><dict><key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string></dict>'+
 '<key>RunAtLoad</key><true/><key>KeepAlive</key><true/><key>ThrottleInterval</key><integer>30</integer></dict></plist>';
writeFileSync(plist,data,{mode:0o600});
execFileSync('/usr/bin/plutil',['-lint',plist]);
try{unload()}catch{}
for(let i=0;i<6;i++){
  try{execFileSync('/bin/launchctl',['bootstrap',domain,plist]);break}
  catch(err){if(i===5)throw err;await new Promise(done=>setTimeout(done,1000))}
}
console.log(app?'Voice installed with lamp approval':'Voice installed without lamp');
