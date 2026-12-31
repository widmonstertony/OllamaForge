import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {runInNewContext} from 'node:vm'
import {installColdView,projectColdHistory} from '../src/harness/deepseek-cold-view.mjs'
let client
runInNewContext(readFileSync(new URL('../deepseek-progress/client.js',import.meta.url),'utf8'),{window:{__ModuleLoader__:{load(b){client=b.factory(()=>({}))}}}})
const entries=[]
const event=(type,data)=>entries.push({event:{seq:entries.length,time:5*entries.length,type,data}})
for(const [count,tokens] of [[44,9071],[22,8893],[5,4828],[6,4186],[6,2697],[4,2016]]){
 const compactionId='c'+entries.length
 event('compaction/start',{compactionId})
 event('compaction/summary',{compactionId,shadowedSeqs:Array(count).fill(1),shadowedTokenCount:tokens})
 event('user/message',{source:{kind:'compact-checkpoint',compactionId}})
 event('compaction/end',{compactionId})
}
const [g]=client.reductionBatches(entries)
assert.equal(g.items,87);assert.equal(g.tokens,31691);assert.equal(g.seqs.length,6)
assert.equal(client.reductionBatches(entries.slice(0,4)).length,0)
assert.equal(client.reductionBatches([...entries.slice(0,4),{event:{type:'turn/start'}},...entries.slice(4,8)]).length,0)
const h={},sessionId='fixture',model='huihui-qwen3.8-27b-abliterated-mlx-kv4-128k'
const url='http://127.0.0.1:3091/v1/chat/completions'
const agent={session:{id:sessionId}}, signal=new AbortController().signal
const messages=[
 {role:'system',content:'retain system'}, {role:'user',content:'retain user',source:{kind:'user'}},
 {role:'assistant',tool_calls:[{id:'old'}],content:'reported with a call'},{role:'tool',tool_call_id:'old',content:'archive '.repeat(500)},
 {role:'assistant',content:'verified file changes'}, {role:'user',id:'a',content:'continue',source:{kind:'user'}},
 {role:'assistant',tool_calls:[{id:'current'}],content:''},{role:'tool',tool_call_id:'current',content:'keep current'}
]
const tools=['read','edit','cua_driver_native__list_apps','cua_driver_native__click'].map(name=>({type:'function',function:{name}}))
const raw=JSON.stringify({model,messages,tools})
const options={provider:'ollamaforge-local-alt',model,sessionId,messages}
const next=async function*(){yield projectColdHistory(url,raw)}
const read=async o=>(await Array.fromAsync(h['llm/stream'](o,next)))[0]
installColdView({on(k,f){h[k]=f},tokenMeter:{measure:()=>({totalTokens:80000})}},{sessionId})
const step=()=>h['agent/pre-step']({agent,signal,step:1,messages:[messages[5]],modelSelection:options},async()=>42)
const original=globalThis.fetch
try{
 for(const loaded of [true,false]){
  globalThis.fetch=async()=>Response.json({model,busy:false,worker_loaded:loaded})
  await step()
  if(loaded)assert.equal(await read(options),raw)
 }
}finally{globalThis.fetch=original}
const [live,other,summary]=await Promise.all([read(options),read({...options,sessionId:'other'}),read({...options,purpose:'compaction'})])
assert.equal(other,raw);assert.equal(summary,raw)
const out=JSON.parse(live)
assert.ok(!live.includes('archive '));assert.ok(live.includes('verified file changes'))
assert.deepEqual(out.messages.slice(0,2),messages.slice(0,2))
assert.deepEqual(out.messages.slice(-3),messages.slice(-3))
assert.equal(out.tools.length,3)
assert.deepEqual(out.messages[2],{role:'assistant',content:'reported with a call'})
const gui=JSON.parse(await read({...options,messages:[...messages,{role:'assistant',content:[{type:'tool-call',name:tools[2].function.name}]}]}))
assert.deepEqual(gui.tools,tools)
console.log('PASS: batch rollup, warm prefix, session isolation, cold projection, recent progress, tool pairs and desktop expansion')
const savedFetch=globalThis.fetch
try{
 const steps=[]
 installColdView({on(k,f){h[k]=f},tokenMeter:{measure:()=>({totalTokens:80000})}},{sessionId,bootstrap:true},e=>steps.push(e.phase))
 globalThis.fetch=async()=>Response.json({model,busy:true,worker_loaded:true})
 await step();assert.equal(await read(options),live)
 await step();assert.equal(await read(options),live)
 assert.equal(steps.filter(s=>s==='queued-view').length,1)
 globalThis.fetch=async()=>Response.json({model,busy:false,worker_loaded:true})
 await step();assert.equal(await read(options),live)
 await step();assert.equal(await read(options),live)
 assert.equal(steps.filter(s=>s==='bootstrap-view').length,1)
 const previous=[...messages.slice(0,5),...messages.slice(-2),messages[5]]
 const projected=await Array.fromAsync(h['llm/stream']({...options,messages:previous},async function*(){
   yield projectColdHistory(url,JSON.stringify({model,messages:previous,tools}))
 }))
 assert.deepEqual(JSON.parse(projected[0]).messages.slice(-3),previous.slice(-3))
}finally{globalThis.fetch=savedFetch}
console.log('PASS: idle bootstrap, stable same-worker boundary, unfinished tool pair')
const trace=[messages[0],messages[5]],wire=trace.slice()
function pair(i){
 const id='call_'+i
 trace.push({role:'assistant',content:[{type:'tool-call',id,name:'read'}]},{role:'tool',toolCallId:id,content:[{type:'text',text:'safe'}]})
 wire.push({role:'assistant',tool_calls:[{id}],content:null},{role:'tool',tool_call_id:id,content:'safe'})
}
for(let i=0;i<30;i++)pair(i)
const replay=async()=>JSON.parse((await Array.fromAsync(h['llm/stream']({...options,messages:trace},async function*(){
 yield projectColdHistory(url,JSON.stringify({model,messages:wire,tools}))
})))[0]).messages
const prune={type:'compaction/prune',data:{shadowedTokenCount:5075}}
h['session/event']({id:'other'},prune)
assert.deepEqual(await replay(),wire)
h['session/event']({id:sessionId},prune)
const bounded=await replay()
assert.deepEqual(bounded.slice(-8),wire.slice(-8))
assert.deepEqual(bounded.slice(0,2),wire.slice(0,2))
assert.ok(bounded.length<15)
pair(30)
assert.deepEqual((await replay()).slice(0,-2),bounded)
console.log('PASS: scoped in-turn SDK prune, paired recent results, stable subsequent prefix')
