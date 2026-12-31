import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {regions,install,register} from '../src/harness/deepseek-working-context.mjs';
const route={provider:'ollamaforge-local-alt',model:'huihui-qwen3.8-27b-abliterated-mlx-kv4-128k'};
const calls=[];
const events=[];
function append(type,data){ events.push({type,data,seq:events.length}); }
const user=kind=>append('user/message',{source:{kind}});
function pair(name='read') {
  append('assistant/message',{turn:1,message:{content:[{type:'tool-call',name}]}});
  append('tool/result',{get message(){throw Error('planner must not inspect results')}});
}
append('system/message',{});
user('user');
for(let i=0;i<10;i++)pair();
user('compact-checkpoint');
for(let i=0;i<10;i++)pair();
pair('write');
user('user');
for(let i=0;i<8;i++)pair();
const session={id:'demo',surface:{nodes:events.map(x=>x.seq)},eventAt:i=>events[i],requestHeader:()=>({config:route})};
const measure=()=>({totalTokens:85000,surfaceTokens:60000,nodes:events.map(({seq})=>({seq,tokens:1000}))});
const balanced=(_,i)=>events[i].type!=='assistant/message';
const list=regions(session,measure(),balanced);
assert.equal(list.length,3);
for(const r of list){
  assert.ok(events.slice(r.start,r.end+1).every(e=>['assistant/message','tool/result'].includes(e.type)));
  assert.ok(balanced(session,r.end));
  assert.ok(events.slice(r.start,r.end+1).every(e=>e.type!=='assistant/message'||e.data.message.content[0].name!=='write'));
  assert.ok(r.end<events.length-5);
}
const agent={session};
let before;
const ctx={on:(k,h)=>{if(k==='agent/pre-step')before=h},agents:{get:()=>agent},tokenMeter:{measure}};
install(ctx,{sessionId:'demo'},{compactRegion:async(start,end)=>{calls.push([start,end]);return {shadowedTokenCount:10000}}},balanced);
const run=(a,step=1)=>before({agent:a,step,turn:1,signal:new AbortController().signal},()=>42);
assert.equal(await run({...agent,session:{...session,id:'elsewhere'}}),42);
assert.equal(await run({session:{...session,requestHeader:()=>({config:{...route,model:'other'}})}}),42);
assert.equal(calls.length,0);
assert.equal(await run(agent),42);
assert.equal(calls.length,3);
await run(agent,2);
assert.equal(calls.length,3);
console.log('PASS: user constraints, previous checkpoint, last edit, tail, session isolation, no tool data and bounded cadence');

const base='./.runtime/deepseek-harness/node_modules/@deepseek-ai';
if(existsSync(base+'/dsh-session/lib/index.js')){
 const sdk=name=>import(base+'/'+name+'/lib/index.js');
 const sessionAPI=await sdk('dsh-session');
 const {createUserMessage,createAssistantMessage,createToolResultMessage}=await sdk('dsh-llm');
 async function example(){
   if (sessionAPI.Session?.create) return sessionAPI.Session.create('demo');
   const {Session}=await sdk('dsh-session-store');
   const {ArraySessionData}=await sdk('dsh-session-data');
   const log=sessionAPI.checkSessionLog('demo',sessionAPI.buildSessionHeader('demo'),undefined,undefined,'snapshot');
   // The fixture uses one full header and no incremental header patches.
   const state={getState(data,key){
     assert.equal(key,'requestHeader');
     return {meta:{},value:data.snapshotEvents().findLast(e=>e.type==='request/header')?.data.header};
   }};
   return Session.fromData(new ArraySessionData(log,state),{mode:'create'});
 }
 const s=await example();
 s.append('turn/start',{turn:1});
 s.append('request/header',{header:{config:route},reason:'initial'});
 const add=(type,data)=>s.append(type,data,{surfaceOp:'append'}).seq;
 const orig=add('user/message',createUserMessage({source:{kind:'user'},content:[{type:'text',text:'synthetic instruction'}]}));
 const pairs=[];
 for(let i=0;i<40;i++){
   if(i===20)add('user/message',createUserMessage({source:{kind:'user'},content:[{type:'text',text:'second instruction'}]}));
   const id='test-'+i, name=i===18?'write':'grep';
   const a=add('assistant/message',{turn:1,step:i+1,message:createAssistantMessage({source:route,content:[{type:'tool-call',id,name,arguments:'{}'}]})});
   const b=add('tool/result',{turn:1,step:i+1,message:createToolResultMessage({callId:id,content:[{type:'text',text:'SYNTHETIC_OUTPUT'}],isError:false})});
   pairs.push([a,b]);
 }
 const fixture={session:s};
 const local={...ctx,agents:{get:()=>fixture},tokenMeter:{measure:()=>({totalTokens:72000,surfaceTokens:65000,nodes:s.surface.nodes.map(seq=>({seq,tokens:900,heuristicTokens:900}))}),estimateMessage:()=>120}};
 const notes=[]; local.balance=(await sdk('dsh-compaction')).toolPairingBalancedAfter;
 await register({isolate:()=>({plugin:(Type,options)=>{
   assert.equal(options.auto,false);
   const engine=Object.create(Type.prototype);
   Object.defineProperty(engine,'ctx',{value:local});
   install(local,{sessionId:'demo'},engine,local.balance,n=>notes.push(n));
 }})},{sessionId:'demo'},process.cwd(),()=>{});
 await run(fixture);
 assert.equal(notes.at(-1).phase,'compacted');
 assert.ok(s.surface.nodes.length<30);
 assert.ok(s.surface.nodes.includes(orig)&&s.surface.nodes.includes(pairs[18][0]));
 for (const [a,b] of pairs)assert.equal(s.surface.nodes.includes(a),s.surface.nodes.includes(b));
 assert.equal(s.eventAt(pairs[0][1]).type,'tool/result');
 console.log('PASS: native DSH session, balanced multi-region compaction, original events preserved');
}

// A long running task must not lose its prefix again on its ninth step.
const boundary=[];
let onStep;
install({...ctx, agents:{get:()=>undefined}, on:(key,handler)=>{if(key==='agent/pre-step')onStep=handler}},
  {sessionId:'demo',turnStartOnly:true},
  {compactRegion:async(start,end)=>{boundary.push([start,end]);return {shadowedTokenCount:9000}}},balanced);
const simulate=(step,turn)=>onStep({agent,step,turn,signal:new AbortController().signal},async()=>true);
await simulate(9,4);
assert.equal(boundary.length,0);
await simulate(1,5);
assert.ok(boundary.length);
const n=boundary.length;
await simulate(9,5);
assert.equal(boundary.length,n);
console.log('PASS: optional pruning only at a new turn, never on an active step');
const originalFetch=globalThis.fetch;
const cold=[];
try{
  let info;
  globalThis.fetch=async (url,init)=>{
    assert.equal(url,'http://127.0.0.1:3091/health');
    assert.equal(init.redirect,'error');
    return Response.json(info);
  };
  install({...ctx,agents:{get:()=>undefined},on:(key,fn)=>{if(key==='agent/pre-step')onStep=fn}},
    {sessionId:'demo',turnStartOnly:true,coldOnly:true},
    {compactRegion:async(start,end)=>{cold.push([start,end]);return {shadowedTokenCount:9000}}},balanced);
  for(const sample of [{},{worker_loaded:true,busy:false,model:route.model},{worker_loaded:false,busy:true,model:route.model},{worker_loaded:false,busy:false,model:'wrong'}]){
    info=sample;
    await simulate(1,7);
    assert.equal(cold.length,0);
  }
  info={worker_loaded:false,busy:false,model:route.model};
  await simulate(1,8);
  assert.ok(cold.length>0);
  console.log('PASS: confirmed idle cold worker only, preserve warm or uncertain cache');
} finally {globalThis.fetch=originalFetch}
