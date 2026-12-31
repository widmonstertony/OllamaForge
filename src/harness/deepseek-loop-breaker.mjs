import {withToolView} from '../../deepseek-local-tools.mjs';
import {createHash,randomUUID} from 'node:crypto';

// Observe the DSH journal stream, including schema errors which never reach
// tools/execute. Hold only hashes, counters and field names for the live turn.
function key(data) {
  if (!['bash','read','grep','glob'].includes(data.name)) return;
  let args=data.arguments;
  if (typeof args==='string') {
    try { args=JSON.parse(args); } catch { return; }
  }
  if (!args || typeof args!=='object') return;
  if (data.name==='bash') {
    if(typeof args.command!=='string' || !args.command.trim())return;
    if(/\b(?:sleep|until|while|watch|wait)\b|\/(?:health|status|ready)\b|\btail\s+-[Ff]\b/.test(args.command))return;
  }
  const fields=Object.keys(args).filter(k=>k!=='description').sort().map(k=>[k,args[k]]);
  return createHash('sha256').update(JSON.stringify([data.name,fields])).digest('hex');
}
function notice(text) {
  return {id:randomUUID(),role:'user',source:{kind:'ollamaforge-loop-breaker',form:'notice',summary:'检查执行进度'},
    content:[{type:'text',text}]};
}
const report='这一步只用中文文字汇报，不要调用工具。说明完成了什么、卡在哪里、哪些未验证。不要将搜索成功说成任务完成。';
export function loopBreaker(ctx) {
  const states=new WeakMap();
  ctx.on('session/event',(session,event)=>{
    const d=event.data;
    if(event.type==='turn/start'){
      states.set(session,{turn:d.turn,streak:0,calls:0,errors:0,invalid:0,reports:0});
      return;
    }
    if(event.type==='turn/end'){states.delete(session);return;}
    const s=states.get(session);
    if(!s||!d||d.turn!==s.turn)return;
    if(event.type==='assistant/message'){
      const parts=d.message?.content;
      s.empty=Array.isArray(parts)&&parts.length===0;
    } else if(event.type==='tool/call'){
      s.calls++;
      const k=key(d);
      s.streak=k&&s.last===k?s.streak+1:k?1:0;
      s.last=k;
      s.bash=d.name==='bash';
      if(s.streak>=4)s.reason='同一条工具调用连续出现四次，重复执行已拦截。';
    } else if(event.type==='tool/result'){
      if(d.message?.isError){
        s.errors++;
        if(s.bash && d.message.content?.some(p=>p.type==='text'&&/^(?:INVALID_ARGS\b|Error: invalid arguments:)/i.test(p.text))) {
          s.invalid++;
          s.hint='运行命令参数无效。bash 需要非空字符串 command 和 description 两个字段，检查工具格式后再继续。';
          if(s.invalid>=3)s.reason='工具参数连续三次无效。';
        }
      } else s.invalid=0;
    }
  });
  ctx.on('agent/turn-stopping',({agent,turn,signal})=>{
    const s=states.get(agent.session);
    if(!s || s.turn!==turn || !s.calls || !s.empty || s.retried || signal.aborted || agent.inbox.hasPending)return;
    s.retried=true;
    s.reason='上一次模型没有返回文字，工具调用共 '+s.calls+' 次，其中失败 '+s.errors+' 次。';
    agent.send(notice(s.reason+report),'next-step',false);
  });
  // DSH 0.3 freezes tool declarations. Apply a report-only view at
  // the local transport for the exact session and turn being wrapped up.
  const reporting=new WeakMap();
  ctx.on('llm/stream',(options,next)=>{
    if(!options.purpose && options.sessionId && reporting.get(options.signal)===options.sessionId)
      return withToolView(next,()=>[]);
    return next();
  });
  return {
    before(exec){
      const s=states.get(exec.agent?.session);
      if(!s || exec.parent || !s.reason)return;
      return {kind:'deny',reason:s.reason+report};
    },
    async step({agent,turn,messages,signal},next){
      const s=states.get(agent.session);
      if(!s || s.turn!==turn)return next();
      if(messages.some(m=>m.source?.kind==='user')){
        reporting.delete(signal);
        s.reason=s.last=s.hint=undefined;
        s.reports=s.streak=s.invalid=0;
        s.retried=false;
        return next();
      }
      if(s.reason && signal)reporting.set(signal,agent.session.id);
      if(s.reason && ++s.reports>2)return {kind:'reject'};
      const decision=await next();
      if(decision.kind!=='enter')return decision;
      const info=s.reason?s.reason+report:s.hint || (s.streak===3
        ?'已连续三次执行同一调用。请复用已有结果，选择不同的可验证操作，或具体说明卡在哪里。':null);
      s.hint=undefined;
      if(!info || messages.some(m=>m.source?.kind==='ollamaforge-loop-breaker'))return decision;
      return {...decision,messages:[...decision.messages,notice(info)]};
    }
  };
}
