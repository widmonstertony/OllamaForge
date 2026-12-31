// Per-session MLX replay projection. Never mutate the journal or frozen SDK requests.
import {AsyncLocalStorage} from 'node:async_hooks';
import {createHash} from 'node:crypto';
const scope=new AsyncLocalStorage();
const model='huihui-qwen3.8-27b-abliterated-mlx-kv4-128k';
const route='http://127.0.0.1:3091/v1/chat/completions';
const digest=s=>createHash('sha256').update(s).digest('hex');
const plain=c=>typeof c==='string'?c:Array.isArray(c)&&c.every(p=>p.type==='text')?c.map(p=>p.text).join(''):null;
const notices=new Set(['time-context','repeat-tool-reminder','ollamaforge-silent-progress','ollamaforge-checkpoint','ollamaforge-single-step-guard']);
const hasCall=(m,id)=>m.role==='assistant'&&Array.isArray(m.content)&&m.content.some(c=>c.type==='tool-call'&&c.id===id);
// A native prune changes previously cached tokens in the middle of the turn.
// Pick a complete batch boundary, keeping at least the latest tool response.
function afterPrune(messages,anchorId,pivot){
  const start=messages.findIndex(m=>pivot?hasCall(m,pivot):m.id===anchorId);
  const calls=messages.slice(Math.max(0,start)).filter(m=>m.role==='tool'&&m.toolCallId);
  if(calls.length<10)return;
  let bytes=0,first;
  for(const m of calls.slice(-4).reverse()){
    bytes+=Buffer.byteLength(JSON.stringify(m.content??[]));
    if(first&&bytes>18000)break;
    first=m.toolCallId;
  }
  return first;
}
function plan(messages,anchorId,pivot){
  const edge=messages.findIndex(m=>pivot?hasCall(m,pivot):m.id===anchorId);
  if(edge<=0)return;
  const prior=messages.slice(0,edge), anchor=pivot??plain(messages[edge].content);
  if(!pivot&&(!anchor?.trim()||messages[edge].role!=='user'||messages[edge].source?.kind!=='user'))return;
  const obsolete=new Set(), protectedText=new Set([digest(anchor)]);
  let lastCheckpoint, lastTime, lastEdit, writes=0, failures=0;
  const edits=new Map();
  for(const m of prior){
    if(m.role==='assistant'){
      for(const c of m.content??[])if(c.type==='tool-call'&&['edit','write','apply_patch'].includes(c.name)){
        let args=c.arguments;
        if(typeof args==='string')try{args=JSON.parse(args)}catch{args=null}
        const file=args?.file_path;
        edits.set(c.id, typeof file==='string'&&/^[\w. -]{1,90}$/.test(file.split('/').pop()) ? file.split('/').pop():'');
      }
    }else if(m.role==='tool'){
      if(m.isError)failures++;
      else if(edits.has(m.toolCallId)){writes++;lastEdit=edits.get(m.toolCallId);}
    }else if(m.role==='user'){
      const text=plain(m.content); if(!text)continue;
      const key=digest(text), kind=m.source?.kind;
      if(kind==='compact-checkpoint'){
        if(!text.includes('Older tool activity is archived in this session.'))lastCheckpoint=key;
        obsolete.add(key);
      }else if(notices.has(kind)){
        if(kind==='time-context')lastTime=key;
        obsolete.add(key);
      }else protectedText.add(key);
    }
  }
  if(lastCheckpoint) protectedText.add(lastCheckpoint);
  if(lastTime)protectedText.add(lastTime);
  for(const key of protectedText)obsolete.delete(key);
  const matches=messages.slice(edge).filter(m=>m.role==='user'&&plain(m.content)===anchor).length;
  // Keep interactive work fully equipped from its first step. For code tasks
  // defer the large native GUI schemas until the first app/window inventory.
  const gui=m=>m.role==='assistant' && Array.isArray(m.content) && m.content.some(c=>c.type==='tool-call'&&c.name?.startsWith('cua_driver_native__'));
  const desktop=prior.slice(-6).some(gui)||messages.slice(edge).some(m=>gui(m)||
    (m.role==='user'&&m.source?.kind==='user'&&/浏览器|网页|桌面|点击|窗口|屏幕|截图|鼠标|键盘|按键|迅雷|打开应用|控制电脑|操作电脑|chrome|safari|browser|desktop|window|screenshot|click|GUI/i.test(plain(m.content)??'')));
  return {pivot,anchor:digest(anchor),matches,obsolete,writes,failures,lastEdit,desktop};
}
export function shorten(messages,p){
  if(!p||!Array.isArray(messages))return;
  let boundary=-1, n=p.matches;
  for(let i=messages.length-1;i>=0;i--){
    const m=messages[i];
    if(p.pivot){
      if(m.role==='assistant'&&m.tool_calls?.some(c=>c.id===p.pivot)){boundary=i;break}
      continue;
    }
    if(m.role==='user'&&digest(plain(m.content)??'')===p.anchor&&--n===0){boundary=i;break}
  }
  if(boundary<1)return;
  const history=messages.slice(0,boundary),tail=messages.slice(boundary);
  // An assistant can report progress and issue a tool call in the same
  // response. Retain its public text independently of the archived call.
  const preserve=new Set(history.filter(m=>m.role==='assistant'&&plain(m.content)?.trim()&&
    !/<think>|<tool_call>/i.test(plain(m.content))).slice(-2));
  // A previous turn can end between a tool result and its prose report.
  // Retain the latest completed batch in that case, without orphaning calls.
  const last=history.findLastIndex(m=>m.role==='assistant');
  let recent=boundary;
  if(last!==-1 && history[last].tool_calls?.length){
    const pending=new Set(history[last].tool_calls.map(call=>call.id));
    for(const m of history.slice(last+1))if(m.role==='tool')pending.delete(m.tool_call_id);
    if(!pending.size && JSON.stringify(history.slice(last)).length<=6000)recent=last;
  }
  let omitted=0;
  const kept=[];
  for(const m of history.slice(0,recent)){
    if(m.role==='user'&&p.obsolete.has(digest(plain(m.content)??'')))continue;
    if(m.role==='tool'||m.role==='function'){omitted++;continue}
    if(m.role==='assistant'){
      if(!preserve.has(m))continue;
      kept.push({role:'assistant',content:m.content});
    }else kept.push(m);
  }
  if(!omitted)return;
  const summary='[历史进度] 旧工具回执保存在原会话。当前可见历史中成功编辑 '+p.writes+' 次'+(p.lastEdit?'，最近文件 '+p.lastEdit:'')+'，工具错误 '+p.failures+' 次。编辑回执不代表验收通过。保留此前约束和已完成工作，先参考最近结论，缺少依据时只核对相关文件，勿重复有副作用的操作。';
  return [...kept,{role:'assistant',content:summary},...history.slice(recent),...tail];
}
export function projectColdHistory(url,body){
  const store=scope.getStore();
  if(!store||url!==route||typeof body!=='string')return body;
  try{
    const request=JSON.parse(body);
    if(request.model!==model||!Array.isArray(request.messages))return body;
    const messages=shorten(request.messages,store.plan);
    if(!messages)return body;
    if(!store.plan.desktop&&Array.isArray(request.tools)){
      const tools=request.tools.filter(t=>{
        const name=t.function?.name??t.name;
        return !name?.startsWith('cua_driver_native__') || /__(list_apps|list_windows)$/.test(name);
      });
      if(tools.length<request.tools.length && tools.some(t=>/__(list_apps|list_windows)$/.test(t.function?.name??t.name)) &&
         (!request.tool_choice || ['auto','none'].includes(request.tool_choice))){
        request.tools=tools;
        const marker=messages.findLast(m=>m.role==='assistant'&&typeof m.content==='string'&&m.content.startsWith('[历史进度]'));
        if(marker && !request.messages.includes(marker))marker.content+=' 仅在用户授权的桌面操作确有需要时，先调用应用或窗口列表工具，下一步将自动提供其余桌面工具。';
      }
    }
    const result=JSON.stringify({...request,messages});
    if(result.length>=body.length)return body;
    store.stats({phase:'projected',before:request.messages.length,after:messages.length,bytesBefore:Buffer.byteLength(body),bytesAfter:Buffer.byteLength(result)});
    return result;
  }catch{return body}
}
function inScope(next,s){
  return (async function*(){
    const source=scope.run(s,()=>next()[Symbol.asyncIterator]());
    try{while(true){const r=await scope.run(s,()=>source.next());if(r.done)return;yield r.value}}
    finally{await scope.run(s,()=>source.return?.());}
  })();
}
export function installColdView(ctx,{sessionId,bootstrap=false},record=()=>{}){
  if(!sessionId)throw Error('Explicit session required');
  let anchorId,pivot,pruned=0;
  ctx.on('session/event',(session,event)=>{
    if(session?.id!==sessionId)return;
    if(event.type==='compaction/prune'&&Number.isSafeInteger(event.data?.shadowedTokenCount))
      pruned+=event.data.shadowedTokenCount;
    if(event.type==='turn/end'||event.type==='turn/start')pruned=0;
  });
  const stats=m=>{try{record(m)}catch{}};
  ctx.on('agent/pre-step',async({agent,signal,step,messages,modelSelection},next)=>{
    if(agent.session?.id!==sessionId||step!==1||signal.aborted)return next();
    const target=modelSelection??agent.session.requestHeader()?.config;
    if(target?.model!==model||target.provider!=='ollamaforge-local-alt'){anchorId=pivot=undefined;pruned=0;return next()}
    const human=messages.find(m=>m.role==='user'&&m.source?.kind==='user'&&plain(m.content)?.trim());
    if(human?.id)try{
      const size=ctx.tokenMeter.measure(agent.session);
      if(size.totalTokens>18000){
        // A new server has no trustworthy per-session cache ownership yet.
        // Select the outgoing view before a queued request, independently of
        // the previous request's worker lease. Never modify that live request.
        if(bootstrap&&!anchorId&&!pivot){
          anchorId=human.id;
          pruned=0;
          stats({phase:'bootstrap-view',prior:size.totalTokens});
        }else{
          const r=await fetch('http://127.0.0.1:3091/health',{signal:AbortSignal.any([signal,AbortSignal.timeout(1200)]),redirect:'error'});
          const info=await r.json();
          if(r.ok&&info.model===model&&((info.busy===false&&info.worker_loaded===false)||(bootstrap&&info.busy===true))){
            anchorId=human.id;pivot=undefined;pruned=0;
            stats({phase:info.busy?'queued-view':'cold-view',prior:size.totalTokens});
          }
        }
      }
    }catch(err){stats({phase:'view-check-skipped',kind:err.name})}
    return next();
  });
  ctx.on('llm/stream',(options,next)=>{
    if(options.sessionId!==sessionId||options.provider!=='ollamaforge-local-alt'||options.model!==model||options.purpose)return next();
    let selected;
    try{
      if(pruned>=4096){
        const candidate=afterPrune(options.messages,anchorId,pivot);
        if(candidate && plan(options.messages,anchorId,candidate)){
          pivot=candidate;
          stats({phase:'post-prune-view',pruned});
        }
      }
      pruned=0;
      if(!anchorId&&!pivot)return next();
      selected=plan(options.messages,anchorId,pivot);
      if(!selected && pivot){pivot=undefined;selected=plan(options.messages,anchorId)}
    }catch{return next()}
    if(!selected){
      if(!options.messages.some(m=>m.id===anchorId))anchorId=undefined;
      return next();
    }
    return inScope(next,{plan:selected,stats});
  });
}
