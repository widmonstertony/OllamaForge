import WebSocket from 'ws';
import {readFileSync,writeFileSync,existsSync} from 'node:fs';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {question,reserved} from './protocol.mjs';

const {host,secret,cron,peer,model} = JSON.parse(readFileSync(new URL('bridge.json',import.meta.url)));
if(!/^[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev$/.test(host)) throw Error('Invalid worker host');
const forge = model === 'forge';
const local = forge ? 'http://127.0.0.1:3081' : 'http://127.0.0.1:11434';
const run = promisify(execFile);
let working=false, failures=0, stage='idle';
function report(status, reason=''){
  const info={at:new Date().toISOString(),stage,status,reason};
  try {writeFileSync(new URL('last.json',import.meta.url),JSON.stringify(info),{mode:0o600})}catch{}
}

async function health(url) {
  const r = await fetch(url+'/health',{signal:AbortSignal.timeout(2500),redirect:'error'});
  if(!r.ok) throw Error('No health response');
  return r.json();
}

async function occupied(){
  if(cron && reserved(new Date())) return true;
  if(cron){
    stage='cron';
    const db=process.env.HOME+'/.openclaw/state/openclaw.sqlite';
    if(existsSync(db)){
      // Query only numeric scheduling fields, never the job payload.
      const sql="SELECT count(*),max(json_extract(state_json,'$.runningAtMs') IS NOT NULL OR "+
        "coalesce(abs(json_extract(state_json,'$.nextRunAtMs')-"+Date.now()+")<330000,0)) FROM cron_jobs WHERE enabled=1";
      const {stdout}=await run('/usr/bin/sqlite3',['-readonly','-init','/dev/null',db,sql],{timeout:2500});
      if(!/^[1-9][0-9]*[|]0$/.test(stdout.trim()))return true;
    }else{
      const {stdout}=await run(cron,['cron','list','--json','--timeout','6000'],{
        timeout:14000,maxBuffer:2097152,cwd:process.env.HOME
      });
      const data=JSON.parse(stdout);
      const jobs=data.jobs ?? data.automations;
      if(!Array.isArray(jobs)||jobs.some(j=>j.state?.runningAtMs || (j.enabled && j.state?.nextRunAtMs &&
          Math.abs(j.state.nextRunAtMs-Date.now())<330000))) return true;
    }
  }
  if(peer){
    stage='peer';
    const other=await health('http://127.0.0.1:3091');
    if(other.busy!==false || other.worker_loaded) return true;
  }
  return cron && reserved(new Date());
}

async function ask(raw){
  const input=question(raw);
  if(!input) return {status:400};
  if(await occupied()) return {status:429};
  stage='health';
  const messages=[{role:'system',content:'Answer in the user language. You have no tools.'},...input.messages];
  let body;
  if(forge){
    const state=await health(local);
    if(state.busy!==false || typeof state.model!=='string') return {status:429};
    body={...input,model:state.model,stream:false,reasoning_effort:'none',messages};
  }else{
    const res=await fetch(local+'/api/tags',{redirect:'error',signal:AbortSignal.timeout(3000)});
    const entry=(await res.json()).models?.find(m=>m.name===model || m.name===model+':latest');
    if(!res.ok||!entry||entry.remote_model||entry.remote_host)return {status:503};
    body={model:entry.name,stream:false,messages,options:{num_predict:input.max_tokens}};
  }
  stage='model';
  const response=await fetch(local+(forge?'/v1/chat/completions':'/api/chat'),{
    method:'POST',headers:{'Content-Type':'application/json'},redirect:'error',
    body:JSON.stringify(body),signal:AbortSignal.timeout(300000)
  });
  if(!response.ok) return {status:response.status===429?429:502};
  stage='answer';
  const data=await response.json();
  const choice=forge ? data.choices?.[0] : data;
  const text=choice?.message?.content;
  if(typeof text!=='string'|| !text.trim() || text.length>16000) return {status:502};
  return {status:200,text:text.trim(),limited:(choice.finish_reason??choice.done_reason)==='length'};
}

function connect(){
  const ws=new WebSocket('wss://'+host+'/connector',{
    handshakeTimeout:12000,perMessageDeflate:false,maxPayload:65536,
    headers:{Authorization:'Bearer '+secret}
  });
  let alive=true;
  const ping=setInterval(()=>{
    if(!alive) return ws.terminate();
    alive=false;
    if(ws.readyState===WebSocket.OPEN) ws.ping();
  },30000);
  ws.on('pong',()=>{alive=true; failures=0;});
  function connection(state, code=''){
    try{writeFileSync(new URL('link.json',import.meta.url),JSON.stringify({at:new Date().toISOString(),state,code}),{mode:0o600})}catch{}
  }
  ws.on('open',()=>connection('connected'));
  ws.on('error',e=>{connection('error',e.code || e.message.match(/response: ([0-9]+)/)?.[1] || e.name);ws.terminate()});
  ws.on('close',()=>{
    clearInterval(ping);
    setTimeout(connect, Math.min(60000,1500*2**Math.min(failures++,6))+Math.random()*1000);
  });
  ws.on('message',async bytes=>{
    let job;
    try{job=JSON.parse(bytes.toString())}catch{return}
    if(typeof job?.id!=='string'||job.id.length>64) return;
    let result={status:429};
    if(!working){
      working=true;
      try{stage='admission';result=await ask(job.input);report(result.status)}
      catch(e){result={status:e.name==='TimeoutError'?504:503};report(result.status,[e.name,e.code,e.signal,e.cause?.code].join(' '))}
      finally{working=false}
    }
    if(ws.readyState===WebSocket.OPEN)ws.send(JSON.stringify({id:job.id,...result}));
  });
}
connect();
