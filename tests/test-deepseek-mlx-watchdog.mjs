import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {setTimeout as wait} from 'node:timers/promises';
import {monitor,install} from '../src/harness/deepseek-mlx-watchdog.mjs';
import {MLX_KV4_MODEL} from '../deepseek-inference-fetch.mjs';
const headers={'Content-Type':'text/event-stream; charset=utf-8'};
const bytes=new TextEncoder();
const lines=[': keepalive 5','12/1024\r\n\n: keepalive 512/1024\n',': keepalive 2/1024\n: generated 6 tokens\n',
  'data: {"text":": generated 999 tokens"}\n: generated 5 tokens\n: keepalive 1024/1024\n: generated 9 tokens\n'];
const counts=[];
const s=monitor(new Response(ReadableStream.from(lines.map(x=>bytes.encode(x))),{headers}),(_,n)=>counts.push(n));
assert.equal(await s.text(),lines.join(''));
assert.deepEqual(counts,[512,6,9]);
const sdk=new URL('../.runtime/deepseek-harness/node_modules/@deepseek-ai/dsh-llm-pi-ai/lib/index.js',import.meta.url);
if(existsSync(sdk)){
  const {PiAiAdapter}=await import(sdk);
  const raw=globalThis.fetch;
  const original=PiAiAdapter.prototype.streamWithSnapshot;
  let moving=true;
  globalThis.fetch=async()=>new Response(ReadableStream.from((async function*(){
    const advances=moving;
    for(let i=1;i<=8;i++){
      await wait(30);
      yield bytes.encode(advances && i<=4 ? ': keepalive '+i+'/4\n\n' : ': generated '+(advances?i-4:1)+' tokens\n\n');
    }
  })()),{headers});
  const restore=await install(sdk.href);
  try {
    const instance=new PiAiAdapter({resolveApiKey:async()=>undefined});
    instance.profileOf=()=>({streamIdleTimeoutMs:120});
    instance.modelOf=()=>({id:MLX_KV4_MODEL,api:'openai-completions',contextWindow:131072});
    const models={async *streamSimple(_model,_context,{signal}){
      const read=(await fetch('http://127.0.0.1:3091/v1/chat/completions',{method:'POST'})).text();
      await Promise.race([read,new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}))]);
      yield {type:'text_delta',contentIndex:0,delta:'ok'};
    }};
    async function run(provider='ollamaforge-local-alt',signal){
      const iter=instance.streamWithSnapshot({provider,model:MLX_KV4_MODEL,messages:[],signal},{models});
      try{return (await iter.next()).value.text}finally{await iter.return()}
    }
    assert.deepEqual(await Promise.all([run(),assert.rejects(run('elsewhere'),/idle timeout/)]),['ok',undefined]);
    const aborter=new AbortController();
    const cancelled=run(undefined,aborter.signal);
    setTimeout(()=>aborter.abort(),45);
    await assert.rejects(cancelled,/aborted by caller/);
    moving=false;
    await assert.rejects(run(),/idle timeout/);
  }finally{restore();globalThis.fetch=raw}
  assert.equal(PiAiAdapter.prototype.streamWithSnapshot,original);
  console.log('Progress passes twice idle deadline. Repeated counter and other provider expire.');
}
console.log('MLX SSE framing passed');
