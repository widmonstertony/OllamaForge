import assert from 'node:assert/strict';
import test from 'node:test';
import {setTimeout as wait} from 'node:timers/promises';
import {createServer} from 'node:net';
import {once} from 'node:events';
import {withModelSlot} from '../src/harness/model-slot.mjs';
import {discoverMacModels, macAdmission} from '../macos/deepseek-models.mjs';
import {discoverOllama} from '../macos/deepseek-desktop.mjs';
import {buildHarnessPatch, discoverConnection} from '../deepseek-harness.mjs';

const a = 'http://127.0.0.1:3081/v1', b = 'http://127.0.0.1:3091/v1';
const info = (url) => ({service:url.includes('3081')?'ollamaforge-qwen4':'ollamaforge-mlx-kv4',
  model:url.includes('3081')?'first':'second',context_window:url.includes('3081')?65536:131072,
  busy:false,worker_loaded:false});
const read = async url => url.endsWith('/health') ? info(url) : {data:[{id:info(url).model}]};
const refused = () => {throw Error('offline',{cause:{code:'ECONNREFUSED'}})};

test('new Mac discovers real context windows and preserves provider identity', async()=>{
  const found = await discoverMacModels(read);
  const connection = await discoverConnection(found,read);
  const patch = buildHarnessPatch({...connection, defaultModel:'second'});
  assert.equal(patch[1].config.model,'second');
  assert.equal(connection.contextWindow,65536);
  assert.equal(connection.additionalModels[0].contextWindow,131072);
  assert.equal((await discoverMacModels(url=>url.includes('3081')?refused():read(url))).model,'second');
  assert.equal(await discoverMacModels(refused),null);
  await assert.rejects(discoverMacModels(async()=>({service:'unknown'})),/不匹配/);
  await assert.rejects(discoverMacModels(url=>url.endsWith('/models')?{data:[]}:read(url)),/不符/);
});
test('Ollama fallback excludes cloud and embedding models and caps both contexts', async()=>{
  const result = await discoverOllama({}, async (url,body)=>body?
    {model_info:{'demo.context_length':body.model==='qwen-small'?8192:131072}}:
    {models:['remote:cloud','embed-only','local','qwen-small'].map(name=>({name}))});
  assert.equal(result.model,'qwen-small');
  assert.equal(result.context,8192);
  assert.equal(result['extra-model'],'local');
  assert.equal(result['extra-context'],32768);
});
test('independent callers serialize and blocked requests cancel without taking the next slot',async()=>{
  const socket=createServer().listen(0,'127.0.0.1');
  await once(socket,'listening');
  const port=socket.address().port;
  await new Promise(resolve=>socket.close(resolve));
  let active=0, peak=0;
  const job=async()=>{peak=Math.max(peak,++active);await wait(40);--active};
  await Promise.all([withModelSlot(port,job),withModelSlot(port,job)]);
  assert.equal(peak,1);
  await withModelSlot(port,async()=>{
    await assert.rejects(withModelSlot(port,job,AbortSignal.timeout(15)),{name:'AbortError'});
    await assert.rejects(withModelSlot(port,job,undefined,0),/调度端口/);
  });
  await assert.rejects(withModelSlot(port,()=>{throw Error('fixture')}),/fixture/);
  await withModelSlot(port,job);
});
test('busy peer waits and an idle resident is allowed to hand off without forced unload',async()=>{
  const cfg=await discoverConnection(await discoverMacModels(read),read);
  assert.equal(macAdmission({...cfg,additionalModels:[]}),null);
  let reads=0,started=0;
  const gate=macAdmission(cfg, async url=>({...info(url),worker_loaded:url.includes('3091'),busy:url.includes('3091') && reads++===0}),0);
  await gate(a,()=>++started);
  assert.equal(started,1);
  assert.equal(reads,2);
  const bad=macAdmission(cfg,async url=>({...info(url),model:'unexpected'}),0);
  await assert.rejects(bad(b,()=>++started),/上下文/);
  assert.equal(started,1);
});

test('Hermes uses the same advertised models and accepts only its own local client',async t=>{
  const {localHermes}=await import('../macos/hermes-local.mjs');
  const cfg=await discoverConnection(await discoverMacModels(read),read);
  const key='x'.repeat(36);
  const service=localHermes(cfg,key).listen(0,'127.0.0.1');
  t.after(()=>{service.close();service.closeAllConnections()});
  await once(service,'listening');
  const url='http://127.0.0.1:'+service.address().port+'/v1/models';
  assert.equal((await fetch(url)).status,403);
  const {data}=await (await fetch(url,{headers:{Authorization:'Bearer '+key}})).json();
  assert.deepEqual(data.map(m=>[m.id,m.context_length]),[['first',65536],['second',131072]]);
});

test('legacy private helpers resolve moved source files without changing user files',async()=>{
  const {installLegacyHelperPaths}=await import('../deepseek-inference-fetch.mjs');
  const fs=await import('node:fs');
  const {pathToFileURL}=await import('node:url');
  const base=new URL('../.runtime/',import.meta.url);
  fs.mkdirSync(base,{recursive:true});
  const dir=fs.mkdtempSync(new URL('legacy-fixture-',base));
  const file=pathToFileURL(dir+'/helper.mjs');
  const hook=installLegacyHelperPaths();
  try {
    const fixture="export {register} from '../../deepseek-working-context.mjs';export {install} from '../../deepseek-mlx-watchdog.mjs?v=2';export {apply} from '../../deepseek-silent-progress.mjs';";
    fs.writeFileSync(file,fixture);
    const helper=await import(file);
    for(const name of ['register','install','apply'])assert.equal(typeof helper[name],'function');
    assert.equal(fs.readFileSync(file,'utf8'),fixture);
  }finally{hook.deregister();fs.rmSync(dir,{recursive:true,force:true})}
});
