import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {router} from './strata.mjs';

const flash = 'qwen3.8-flash-next-iq3_s';
const compact = 'qwen4-35b-a3b-compact';
const key = 'x'.repeat(32);

async function fixture(t, options) {
  const server = router({key, ...options}).listen(0, '127.0.0.1');
  t.after(() => { server.close(); server.closeAllConnections(); });
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  return (model, extra={}, signal) => fetch(base + (model ? '/v1/chat/completions' : '/v1/models'), {
    signal, headers:{authorization:'Bearer '+key,...extra}, method:model?'POST':'GET',
    body:model?JSON.stringify({model, messages:[], tools:[{type:'function'}], stream:true}):undefined,
  });
}

test('discovery is lazy, unauthorized callers, foreign models and games cannot load either engine', async t => {
  let calls = 0;
  const send = await fixture(t,{paused:()=>true, request:async()=>{calls++;}});
  assert.deepEqual((await (await send()).json()).data.map(m=>m.id),[flash,compact]);
  assert.equal((await send(null,{authorization:'invalid'})).status,403);
  assert.equal((await send(flash,{origin:'http://unrelated.invalid'})).status,403);
  assert.equal((await send('other')).status,400);
  assert.equal((await send(compact)).status,503);
  assert.equal(calls,0);
});

test('switching waits for work, unloads only an idle peer, and forwards tools and SSE',async t=>{
  let busy=true, loaded=true;
  const events=[];
  const send=await fixture(t,{paused:()=>false, request:async (url,opts)=>{
    const {port,pathname,search}=new URL(url);
    events.push([port,pathname+search]);
    if(pathname==='/health') return Response.json({service:'strata',model:port==='8080'?flash:compact,max_context:131072,loaded});
    if(pathname==='/metrics') {
      const live=busy?{state:'busy',queued:1}:{state:loaded?'idle':'unloaded',queued:0};
      busy=false;
      return Response.json({live});
    }
    if(pathname==='/v1/unload'){ loaded=false; return Response.json({status:'unloaded'}); }
    assert.equal(opts.headers.authorization,undefined);
    assert.equal(JSON.parse(opts.body).tools[0].type,'function');
    return new Response('data: [DONE]\n\n',{headers:{'Content-Type':'text/event-stream'}});
  }});
  assert.equal(await (await send(compact)).text(),'data: [DONE]\n\n');
  assert.deepEqual(events.map(x=>x.join('')),['8080/health','8080/metrics','8080/health','8080/metrics','8080/v1/unload?wait=0','8080/health','8080/metrics','8084/health','8084/v1/chat/completions']);
});

test('a game started while the service was booting blocks inference', async t=>{
  let game = false;
  const send = await fixture(t,{paused:()=>game, ready:async()=>{game=true;}, request:async url=>{
    if(new URL(url).pathname==='/health')return Response.json({service:'strata',model:compact,max_context:131072,loaded:false});
    if(new URL(url).pathname==='/metrics')return Response.json({live:{state:'unloaded',queued:0}});
    throw Error('unexpected inference');
  }});
  const reply = await send(flash);
  assert.equal(reply.status,503);
  assert.match((await reply.json()).error.message,/游戏/);
});

test('pre-header cancellation releases admission for the next turn',async t=>{
  const started = Promise.withResolvers();
  let first=true;
  const send=await fixture(t,{paused:()=>false, ready:async()=>{}, request:async (url,opts)=>{
    if(new URL(url).pathname==='/health')return Response.json({service:'strata',model:compact,max_context:131072,loaded:false});
    if(new URL(url).pathname==='/metrics')return Response.json({live:{state:'unloaded',queued:0}});
    if(!first)return new Response('OK');
    first=false;
    started.resolve();
    return new Promise((_,reject)=>opts.signal.addEventListener('abort',()=>reject(opts.signal.reason),{once:true}));
  }});
  const ctrl=new AbortController();
  const pending=send(flash,{},ctrl.signal);
  await started.promise;
  ctrl.abort();
  await assert.rejects(pending);
  assert.equal(await (await send(flash,{},AbortSignal.timeout(5000))).text(),'OK');
});
