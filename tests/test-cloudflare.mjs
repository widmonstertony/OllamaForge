import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash,randomBytes } from 'node:crypto';
import { registerHooks } from 'node:module';
import { question, reserved } from '../src/cloudflare/protocol.mjs';

const hooks=registerHooks({
  load(url,ctx,next){
    if(url.endsWith('/cloudflare/chat.html')){
      return {format:'module',shortCircuit:true,source:'export default '+JSON.stringify(readFileSync(new URL(url),'utf8'))};
    }
    return next(url,ctx);
  }
});
const {default:worker,Relay}=await import('../src/cloudflare/worker.mjs');
hooks.deregister();
const req=(path,token,body)=>new Request('https://example.org'+path,{
  headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},
  method:body?'POST':'GET',body:JSON.stringify(body)
});
const token=randomBytes(32).toString('base64url');
const hash=s=>createHash('sha256').update(s).digest('hex');
const env={CLIENT_HASH:hash(token),BRIDGE_HASH:hash('different')};
const input={messages:[{role:'user',content:'example'}]};
test('only plain bounded text can reach the model',()=>{
  assert.equal(question(input).max_tokens,384);
  for(const extra of [{stream:true},{max_tokens:513},{tools:[]},{url:'https://example.org'},
    {messages:[{role:'system',content:'x'}]},{messages:[{role:'user',content:['x']}]},
    {messages:[{role:'user',content:'x'.repeat(6001)}]}]){
    assert.equal(question({...input,...extra}),undefined);
  }
});
test('protect the morning window in local time',()=>{
  for(const [h,m,v] of [[7,49,false],[7,50,true],[8,0,true],[8,59,true],[9,0,false]])
    assert.equal(reserved(new Date(2026,0,1,h,m)),v);
});
test('public HTML has no credential and a working CSP nonce',async()=>{
  const r=await worker.fetch(req('/'),env);
  const html=await r.text();
  const nonce=r.headers.get('Content-Security-Policy').match(/script-src 'nonce-([^']+)/)[1];
  assert.ok(html.includes('<script nonce="'+nonce+'">'));
  assert.ok(!html.includes(token));
  assert.equal(r.headers.get('Cache-Control'),'no-store');
});
test('separate credentials, no OpenClaw API or arbitrary proxy',async()=>{
  for(const [path,t,code] of [['/status',null,401],['/connector',token,401],['/v1/models',token,200],
    ['/status?key=demo',null,400],['/tools/invoke',token,404],['/api/chat',token,404]]){
    assert.equal((await worker.fetch(req(path,t),env)).status,code);
  }
  assert.equal((await worker.fetch(req('/v1/chat/completions',null,input),env)).status,401);
});
test('single flight, stale reply rejection, disconnection and recovery',async()=>{
  let payload;
  const socket={readyState:1,send(text){payload=JSON.parse(text)}};
  const relay=new Relay({getWebSockets:()=>[socket]});
  const request=()=>relay.fetch(req('/ask',null,input));
  const first=request();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal((await request()).status,409);
  relay.webSocketMessage(socket,JSON.stringify({id:'wrong',status:200,text:'stale'}));
  relay.webSocketMessage(socket,JSON.stringify({id:payload.id,status:200,text:'correct'}));
  assert.equal((await (await first).json()).choices[0].message.content,'correct');
  const second=request();
  await new Promise(resolve=>setImmediate(resolve));
  relay.webSocketClose(socket);
  assert.equal((await second).status,503);
  socket.readyState=3;
  assert.equal((await request()).status,503);
  socket.readyState=1;
  const recovered=request();
  await new Promise(resolve=>setImmediate(resolve));
  relay.webSocketMessage(socket,JSON.stringify({id:payload.id,status:429}));
  assert.equal((await recovered).status,429);
});

const cloudId='@cf/openai/gpt-oss-20b';
test('cloud is opt in and the model list requires authorization',async()=>{
  const ai={...env,AI:{run:async()=>assert.fail('unexpected cloud turn')}};
  assert.equal((await worker.fetch(req('/v1/models'),ai)).status,401);
  const res=await worker.fetch(req('/v1/models',token),ai);
  assert.deepEqual((await res.json()).data.map(x=>x.id),['ollamaforge-local']);
  assert.equal((await worker.fetch(req('/v1/chat/completions',token,{...input,model:cloudId}),ai)).status,400);
});
test('only selected cloud models run without the Mac and never return reasoning',async()=>{
  let calls=0;
  const ai={...env,CLOUD_CHAT:'on',AI:{run:async(id,body)=>{
    calls++;
    assert.equal(id,cloudId);
    assert.deepEqual(body.messages,input.messages);
    assert.equal(body.stream,false);
    return {choices:[{message:{reasoning_content:'hidden',content:'ok'}}]};
  }}};
  const post=extra=>worker.fetch(req('/v1/chat/completions',token,{...input,model:cloudId,...extra}),ai);
  for(const extra of [{model:'@cf/other/model'},{tools:[]},{system:'x'},{messages:[{role:'system',content:'secret'}]}])
    assert.equal((await post(extra)).status,400);
  const result=await (await post({})).json();
  assert.equal(result.model,cloudId);
  assert.deepEqual(result.choices[0].message,{role:'assistant',content:'ok'});
  assert.equal(calls,1);
  ai.AI.run=async()=>{throw Error('429 confidential upstream details')};
  const failure=await post({});
  assert.equal(failure.status,429);
  assert.doesNotMatch(await failure.text(),/confidential/);
});
test('offline local relay does not trigger cloud inference',async()=>{
  let calls=0;
  const ai={...env,CLOUD_CHAT:'on',AI:{run:async()=>{calls++}},
    RELAY:{idFromName:()=>0,get:()=>({fetch:async()=>new Response(null,{status:503})})}};
  const result=await worker.fetch(req('/v1/chat/completions',token,input),ai);
  assert.equal(result.status,503);
  assert.equal(calls,0);
});

test('backups require a separate binding and a valid client credential',async()=>{
  const act={model:'ollamaforge-local',action:'read'};
  const call=(extra,auth=token,body=act)=>worker.fetch(req('/v1/archive',auth,body),{...env,...extra});
  assert.equal((await call({})).status,404);
  assert.equal((await call({CHAT_DB:{},CHAT_BUCKET:{}})).status,404);
  assert.equal((await call({CHAT_DB:{}},'different')).status,401);
  for(const more of [{action:'save',box:'plaintext'},{model:cloudId},{model:'other'},{key:token},{sql:'bad'},{action:'remove'}]){
    assert.equal((await call({CHAT_DB:{}},token,{...act,...more})).status,400);
  }
  const bad=await call({CHAT_BUCKET:{get(){throw Error('sensitive')}}});
  assert.equal(bad.status,503);
  assert.doesNotMatch(await bad.text(),/sensitive/);
});
test('browser snapshot crypto isolates models and rejects a wrong key or modified data',async()=>{
  const html=readFileSync(new URL('../src/cloudflare/chat.html',import.meta.url),'utf8');
  const cipher=new Function(html.slice(html.indexOf('const encodeBytes='),html.indexOf('for(const button of archiveDialog'))+';return archiveCipher')();
  const raw=randomBytes(32).toString('hex');
  const model='ollamaforge-local';
  const items=[...input.messages,{role:'assistant',content:'sample answer'}];
  const box=await cipher(raw,model,items);
  assert.notEqual(box,await cipher(raw,model,items));
  assert.deepEqual(await cipher(raw,model,null,box),items);
  await assert.rejects(cipher(raw,cloudId,null,box));
  await assert.rejects(cipher(randomBytes(32).toString('hex'),model,null,box));
  await assert.rejects(cipher(raw,model,null,box.slice(0,22)+(box[22]==='A'?'B':'A')+box.slice(23)));
  const objects=new Map();
  const storage={...env,CHAT_BUCKET:{put:(k,v)=>objects.set(k,v),get:k=>objects.has(k)?{text:()=>objects.get(k)}:null,delete:k=>objects.delete(k)}};
  const call=(action,extra)=>worker.fetch(req('/v1/archive',token,{model,action,...extra}),storage);
  assert.equal((await call('save',{box})).status,200);
  assert.deepEqual(await (await call('read')).json(),{box});
  assert.equal((await call('delete')).status,200);
  assert.equal((await call('read')).status,404);
});

import {createHmac} from 'node:crypto';
import {approval,action,parseRequest} from '../src/cloudflare/voice-lamp.mjs';
import {VoiceRelay} from '../src/cloudflare/voice-relay.mjs';

test('voice disabled by default and bridge credentials are separate',async()=>{
  const live={...env,LIVE:'on'};
  assert.equal((await worker.fetch(req('/v1/live',token,{}),env)).status,404);
  assert.equal((await worker.fetch(req('/v1/live','wrong',{}),live)).status,401);
  const socket=path=>new Request('https://example.org'+path,{headers:{Upgrade:'websocket',Authorization:'Bearer '+token}});
  for(const path of ['/voice-connector','/v1/live'])assert.equal((await worker.fetch(socket(path),live)).status,401);
  assert.equal((await worker.fetch(req('/v1/live',token,{}),{...live,RELAY:{
    idFromName:n=>n,get:n=>{assert.equal(n,'live-v1');return {fetch:()=>new Response(null,{status:503})}}
  }})).status,503);
});

test('voice packets and actions cannot cross sessions',()=>{
  const sockets={},sent=[];
  for(const role of ['mac','phone'])sockets[role]={readyState:1,deserializeAttachment:()=>({role,id:'a'.repeat(36)}),send:data=>sent.push(data)};
  const relay=new VoiceRelay({getWebSockets:tag=>[sockets[tag]]});
  relay.message(sockets.mac,JSON.stringify({id:'old',type:'end'}));
  relay.message(sockets.mac,new Uint8Array(38).buffer);
  relay.message(sockets.phone,JSON.stringify({type:'start',model:'unknown'}));
  assert.equal(sent.length,0);
  relay.message(sockets.phone,new Uint8Array([1,2]).buffer);
  assert.equal(sent[0].byteLength,38);
  relay.message(sockets.mac,sent[0]);
  assert.deepEqual([...new Uint8Array(sent[1])],[1,2]);
});

test('a lamp proposal requires a fresh signature for the exact action and call',async()=>{
  const key=randomBytes(32).toString('base64url'),id='test';
  let proposal,writes=0;
  const gate=approval(id,key,m=>proposal=m,async()=>{writes++;return {verified:true}});
  const sign=()=>({id,type:'approve',nonce:proposal.nonce,key:createHmac('sha256',key)
    .update(JSON.stringify([id,proposal.nonce,proposal.args])).digest('hex')});
  assert.deepEqual(parseRequest('请把灯调到百分之八十'),['on','80']);
  assert.deepEqual(parseRequest('LAMP on 80'),['on','80']);
  assert.equal(action({action:'on',brightness_pct:101}),undefined);
  assert.equal(action({action:'shell'}),undefined);
  const first=gate.ask(['on','80']),old=sign();
  await gate.answer({...old,key:'00'});
  assert.ok((await first).error);
  const second=gate.ask(['off']),fresh=sign();
  await gate.answer(old);await gate.answer({...fresh,id:'old'});
  assert.equal(writes,0);
  await Promise.all([gate.answer(fresh),gate.answer(fresh)]);
  assert.equal((await second).verified,true);
  assert.equal(writes,1);
});
