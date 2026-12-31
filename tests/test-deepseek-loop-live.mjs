// Integration test against the installed headless Harness. No production model,
// user session or network provider is used. Only a fixed fixture may execute.
import http from 'node:http';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {readFileSync,writeFileSync,mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import assert from 'node:assert/strict';
import {RUNTIME} from '../deepseek-harness.mjs';

for(const mode of ['repeat','empty','invalid','empty-stop']){
 const root=mkdtempSync(join(tmpdir(),'dsh-guard-'));
 const requests=[];
 const server=http.createServer(async(req,res)=>{
  let body='';
  for await(const chunk of req)body+=chunk;
  const input=JSON.parse(body);
  const n=requests.length+1;
  if(input.tools?.length || input.messages.some(m=>m.role==='tool')) requests.push({tools:input.tools?.length||0,notice:body.includes('工具格式')});
  const done=!input.tools?.length || n>6 || (mode==='empty-stop' && n===3);
  const blank=!done && mode.startsWith('empty') && n===2;
  const args=mode==='invalid'?{description:'Incomplete command'}:{description:'Print current folder '+n,command:'pwd'};
  const delta=done?{role:'assistant',content:'REPORT_OK'}:blank?{role:'assistant',content:''}:
    {role:'assistant',tool_calls:[{index:0,id:'test_'+n,type:'function',function:{name:'bash',arguments:JSON.stringify(args)}}]};
  res.writeHead(200,{'Content-Type':'text/event-stream'});
  for(const c of [{delta,finish_reason:null},{delta:{},finish_reason:done||blank&&mode==='empty-stop'?'stop':'tool_calls'}]){
    res.write('data: '+JSON.stringify({id:'chatcmpl-test',object:'chat.completion.chunk',created:Date.now()/1000|0,model:input.model,choices:[{index:0,...c}]})+'\n\n');
  }
  res.end('data: [DONE]\n\n');
 });
 server.listen(0,'127.0.0.1');
 await once(server,'listening');
 try{
  const patch=JSON.parse(readFileSync(join(RUNTIME,'ollamaforge.patch.yml'),'utf8'));
  for(const p of Object.values(patch.find(x=>x.id==='llm-pi-ai').config.providers)){
    if(p.retryPolicy?.retryableCodes)p.retryPolicy.retryableCodes=['RATE_LIMIT','EMPTY_RESPONSE'];
    p.baseURL='http://127.0.0.1:'+server.address().port+'/v1';
  }
  const guard=join(root,'guard.yml');
  writeFileSync(guard,readFileSync(join(RUNTIME,'headless-guard.patch.yml'),'utf8').replace('    - ollamaforgeNativeReady',''));
  const file=join(root,'fixture.json');
  writeFileSync(file,JSON.stringify(patch.filter(x=>!x.insert)));
  // Run the same transport layer as the actual launcher, against the
  // loopback fixture only. DSH 0.3 no longer allows mutating assembly.tools.
  const adapter=new URL('../deepseek-inference-fetch.mjs',import.meta.url).href;
  const config=JSON.stringify({baseURL:'http://127.0.0.1:'+server.address().port+'/v1'});
  const preload=`import {localInferenceFetch} from ${JSON.stringify(adapter)};
    import {createRequire} from 'node:module';
    const transport=createRequire(${JSON.stringify(pathToFileURL(join(RUNTIME,'package.json')).href)})('undici');
    globalThis.fetch=localInferenceFetch(${config},transport,globalThis.fetch);`;
  const child=spawn(process.execPath,['--import','data:text/javascript,'+encodeURIComponent(preload),join(RUNTIME,'node_modules/@deepseek-ai/dsh/lib/bin.js'),'headless','--patch',file,'--patch',guard,'--json','Run pwd for a test and report.'],{cwd:root,env:{PATH:process.env.PATH,HOME:root,DSH_HOME:join(root,'home'),OLLAMAFORGE_LOCAL_DSH_KEY:'fixture'},timeout:30000});
  let output='',errors='';
  child.stdout.on('data',s=>output+=s);
  child.stderr.on('data',s=>errors+=s);
  const [code]=await once(child,'close');
  console.log(mode,code,requests);
  const results=output.trim().split('\n').flatMap(l=>{try{return [JSON.parse(l)]}catch{return []}});
  if(!results.some(r=>r.type==='final'&&r.text?.includes('REPORT_OK')))console.log(errors.slice(-420),results.map(x=>x.type).slice(-16));
  assert.equal(code,0);
  assert.ok(results.some(r=>r.type==='final'&&r.text?.includes('REPORT_OK')));
  if(mode!=='empty-stop')assert.equal(requests.at(-1).tools,0);
  assert.ok(requests.length<=5 && requests.length>=3);
  if(mode==='invalid')assert.ok(requests.some(r=>r.notice));
 }finally{server.close();}
}
