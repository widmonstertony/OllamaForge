// Opt-in per-session checkpoint. Only count event types and successful edit
// receipts. Never inspect shell arguments or tool output, or cancel a step.
import {randomUUID} from 'node:crypto';
export const name='ollamaforge-silent-progress';
const edits=new Set(['write','edit','apply_patch']);
export function apply(ctx,{sessionId}={}){
  if(!sessionId)throw Error('Explicit session required');
  let state;
  function reset(turn){
    state={turn, silent:0, next:12, pending:new Set()};
  }
  ctx.on('session/event',(session,event)=>{
    if(session.id!==sessionId)return;
    // DSH appends a replacement tool result when pruning an old one.
    // It is not a new call, even if the original preceded a progress reset.
    if(event.type==='tool/result' && event.surfaceOp?.op==='replace')return;
    const d=event.data;
    if(event.type==='turn/end'){state=undefined;return;}
    if(event.type==='turn/start'){reset(d.turn);return;}
    if(!state||d?.turn!==state.turn)return;
    if(event.type==='assistant/message'&&d.message?.content?.some(p=>p.type==='text'&&p.text?.trim())){
      reset(d.turn);
    }else if(event.type==='tool/call'&&d.callId&&edits.has(d.name)){
      state.pending.add(d.callId);
    }else if(event.type==='tool/result'){
      if(state.pending.delete(d.message?.toolCallId)&&!d.message?.isError){
        state.silent=0;state.next=12;
      }else state.silent++;
    }
  });
  ctx.on('agent/pre-step',async({agent,turn,messages,signal},next)=>{
    if(agent.session.id!==sessionId||signal.aborted)return next();
    if(!state||state.turn!==turn||messages.some(m=>m.source?.kind==='user'))reset(turn);
    const decision=await next();
    if(signal.aborted||decision.kind!=='enter'||state?.turn!==turn||state.silent<state.next)return decision;
    const n=state.silent;
    state.next=n+12;
    const text='连续 '+n+' 次工具返回没有文字汇报或成功编辑回执。'+
      (n>=24?'本步先暂停探查，直接用中文报告实际进展、具体阻塞和尚未验证的事项。不要继续调用工具。':
      '用一句中文汇报具体进度。若任务未完成且有可执行的下一步，请在同一回复中继续调用必要工具，不能只列计划就结束。复用已有结果，避免重复检索。若确实受阻，请说明卡点。')+
      '不要为了进度提示修改文件，不要把执行成功当作任务完成。';
    return {...decision,messages:[...decision.messages,{id:randomUUID(),role:'user',
      source:{kind:name,form:'notice',summary:'核对执行进度'},content:[{type:'text',text}]}]};
  });
}
