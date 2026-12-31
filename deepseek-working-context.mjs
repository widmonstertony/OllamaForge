import {installColdView} from './deepseek-cold-view.mjs';
// Reduce replay on the local 27B route at a completed step boundary.
// Never edit a session file. DSH owns pairing, journaling and commit/rollback.
import {pathToFileURL} from 'node:url';
import {resolve} from 'node:path';
export const name='ollamaforge-working-context';
export const inject=['agents','tokenMeter','llm','sessions'];
const model='huihui-qwen3.8-27b-abliterated-mlx-kv4-128k';
const transient=new Set(['repeat-tool-reminder','time-context','ollamaforge-single-step-guard','runtime-context','skill-catalog']);
export function regions(session,measurement,balanced,keep=5500) {
  const nodes=measurement.nodes;
  if (!nodes.length || nodes.length!==session.surface.nodes.length ||
      nodes.some((n,i)=>n.seq!==session.surface.nodes[i])) return [];
  let edge=nodes.length,tokens=0;
  while(edge && tokens<keep)tokens+=nodes[--edge].tokens;
  // Retain recent work, actual user messages, prior checkpoints, instructions,
  // the last prose reply of each turn and the most recent code change.
  const pin=new Set(), prose=new Map();
  let lastWrite;
  for(let i=0;i<nodes.length;i++){
    const e=session.eventAt(nodes[i].seq), d=e.data;
    if (e.type==='assistant/message') {
      const content=d.message.content;
      if(content.some(x=>x.type==='text'))prose.set(d.turn,i);
      if(content.some(x=>x.type==='tool-call'&&['write','edit','apply_patch'].includes(x.name)))lastWrite=i;
    }else if(e.type==='tool/result')continue;
    else if(e.type!=='user/message'||!transient.has(d.source?.kind))pin.add(i);
  }
  if(lastWrite!==undefined)pin.add(lastWrite);
  for(const i of prose.values())pin.add(i);
  let first=0, cost=0, protectedPair=false;
  const spans=[];
  // Boundaries are only legal after all tools in the current step settled.
  let start, end, price=0, count=0;
  function flush(){
    if(start!==undefined && price>=2000 && count>=4)spans.push({start,end,price,count});
    start=undefined;price=count=0;
  }
  for (let i=0;i<nodes.length;i++){
    const n=nodes[i];
    cost+=n.tokens;
    protectedPair ||= pin.has(i) || i>=edge;
    if(!balanced(session,n.seq))continue;
    if(protectedPair)flush();
    else{
      start??=nodes[first].seq;
      end=n.seq;
      price+=cost;
      count+=i-first+1;
    }
    first=i+1;
    cost=0;protectedPair=false;
  }
  flush();
  return spans.sort((a,b)=>b.price-a.price).slice(0,8);
}

export function install(ctx,config,engine,balanced,record=()=>{}){
  const states=new WeakMap();
  const target=agent=>config.sessionId && agent?.session.id===config.sessionId &&
    agent.session.requestHeader()?.config?.model===model &&
    agent.session.requestHeader()?.config?.provider==='ollamaforge-local-alt';
  function plan(agent){
    const session=agent.session, measure=ctx.tokenMeter.measure(session);
    if(measure.totalTokens<49152 || measure.surfaceTokens<24000)return [];
    const list=regions(session,measure,balanced);
    if(list.reduce((s,v)=>s+v.price,0)<14000)return [];
    return list;
  }
  ctx.on('agent/pre-step',async({agent,signal,step,turn},next)=>{
    // Avoid invalidating an active MLX prefix cache between tool calls.
    if(!target(agent)||signal.aborted||(config.turnStartOnly && step!==1))return next();
    const state=states.get(agent);
    if(state && state.turn===turn && step<state.step+8)return next();
    try{
      if(config.coldOnly){
        // Keep a live cache intact. A missing or ambiguous health response is
        // not enough evidence to rewrite the next request's prefix.
        const health=await fetch('http://127.0.0.1:3091/health',{
          redirect:'error',signal:AbortSignal.any([signal,AbortSignal.timeout(1200)])
        });
        if(!health.ok){await health.body?.cancel();return next();}
        const info=await health.json();
        if(info?.model!==model || info.worker_loaded!==false || info.busy!==false)return next();
        signal.throwIfAborted();
      }
      const list=plan(agent);
      if(list.length){
        states.set(agent,{step,turn});
        let saved=0;
        for(const {start,end} of list){
          signal.throwIfAborted();
          const result=await engine.compactRegion(start,end,agent,signal);
          saved+=result.shadowedTokenCount;
        }
        record({phase:'compacted',turn,step,regions:list.length,shadowed:saved});
      }
    }catch(err){
      if(signal.aborted)throw err;
      record({phase:'deferred',turn,step,error:err?.name});
    }
    return next();
  });
  const a=ctx.agents.get(config.sessionId);
  if(a&&target(a)){
    const list=plan(a);
    record({phase:'ready',running:a.status==='running',regions:list.length,estimatedOldTokens:list.reduce((s,x)=>s+x.price,0)});
  }
}
export async function register(ctx,config,root,record){
  if(!config?.sessionId)throw Error('An explicit session is required');
  if(config.turnStartOnly && config.coldOnly){
    installColdView(ctx,{sessionId:config.sessionId,bootstrap:true},record);
  }
  const sdk=dir=>import(pathToFileURL(resolve(root,'.runtime/deepseek-harness/node_modules/@deepseek-ai',dir,'lib/index.js')).href);
  const {BasicCompactionEngine}=await sdk('dsh-compaction-basic');
  const {toolPairingBalancedAfter}=await sdk('dsh-compaction');
  class WorkingContext extends BasicCompactionEngine{
    constructor(child){
      super(child,{auto:false});
      install(child,config,this,toolPairingBalancedAfter,record);
    }
    async summarize(input,agent,signal){
      signal.throwIfAborted();
      const route=agent.session.requestHeader().config;
      if(route.model!==model||route.provider!=='ollamaforge-local-alt')throw Error('route changed');
      const counts=new Map();
      for(const m of input.messages){
        if(m.role==='user'&&!transient.has(m.source?.kind)) throw Error('protected input');
        if(m.role!=='assistant')continue;
        for(const part of m.content)if(part.type==='tool-call'){
          const k=['read','grep','glob','write','edit','bash'].includes(part.name)?part.name:'other';
          counts.set(k,(counts.get(k)??0)+1);
        }
      }
      const text='Older tool activity is archived in this session. Invocation counts: '+JSON.stringify(Object.fromEntries(counts))+
        '. These counts do not imply success. Use retained instructions and recent results. Do not repeat old probes just to reconstruct history.';
      return {provider:route.provider,model:route.model,summary:[{type:'text',text}]};
    }
  }
  await ctx.isolate('compaction').plugin(WorkingContext,{auto:false});
}
