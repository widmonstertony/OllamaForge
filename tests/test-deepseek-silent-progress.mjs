import assert from 'node:assert/strict';
import {apply} from '../src/harness/deepseek-silent-progress.mjs';
const h={},session={id:'fixture'},other={id:'other'}, agent={session};
apply({on(k,fn){h[k]=fn}},{sessionId:session.id});
const ev=(type,data={},s=session)=>h['session/event'](s,{type,data:{turn:1,...data}});
const result=(s=session,id='test',isError=false)=>ev('tool/result',{message:{toolCallId:id,isError,get content(){throw Error('inspected output')}}},s);
const step=(messages=[],kind='enter')=>h['agent/pre-step']({agent,turn:1,messages,signal:new AbortController().signal},async()=>({kind,messages}));
ev('turn/start');
for(let i=0;i<40;i++)result(other);
for(let i=0;i<10;i++)result(session,String(i+1));
for(const step of [3,4]){
  h['session/event'](session,{type:'compaction/prune',data:{turn:1}});
  h['session/event'](session,{type:'tool/result',surfaceOp:{op:'replace',startSeq:step,endSeq:step},data:{
    turn:1,step,message:{toolCallId:String(step),get content(){throw Error('read pruned output')}}
  }});
}
assert.equal((await step()).messages.length,0);
result(session,'11');
assert.equal((await step()).messages.length,0);
result();
assert.equal((await step([],'reject')).kind,'reject');
assert.match((await step()).messages[0].content[0].text,/12 次.*同一回复中继续调用必要工具/);
assert.equal((await step()).messages.length,0);
for(let i=0;i<12;i++)result();
assert.match((await step()).messages[0].content[0].text,/24 次.*不要继续调用工具/);
ev('assistant/message',{message:{content:[{type:'text',text:'status'}]}});
for(let i=0;i<11;i++)result();
ev('tool/call',{callId:'edit',name:'edit'});result(session,'edit');
assert.equal((await step()).messages.length,0);
for(let i=0;i<11;i++)result();
ev('tool/call',{callId:'fail',name:'edit'});result(session,'fail',true);
assert.match((await step()).messages[0].content[0].text,/12 次/);
for(let i=0;i<12;i++)result();
const user={source:{kind:'user'}};
assert.deepEqual((await step([user])).messages,[user]);
ev('turn/end');
assert.equal((await step()).messages.length,0);
console.log('PASS: per-session progress, 12 and 24, no output access, edit success, failure, user steering, turn boundaries');
