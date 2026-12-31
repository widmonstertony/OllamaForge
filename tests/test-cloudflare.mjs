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
