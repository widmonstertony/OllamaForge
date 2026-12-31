import assert from 'node:assert/strict';
import { apply } from '../src/harness/deepseek-single-step-guard.mjs';
const events = new Map();
apply({on:(event, fn)=>events.set(event,fn)}, {sessionId:'chosen'});
const a = {session:{id:'chosen'}}, b = {session:{id:'other'}};
const cmd = 'cd "/tmp/fixture with spaces" && grep -r -n -E "alpha|beta" . | head -40';
function tool(agent, command, n, encoded = false) {
  const args={command, description:'attempt '+n};
  events.get('tools/result')({agent,name:'bash',arguments:encoded?JSON.stringify(args):args},
    {get content(){throw Error('must not read output')},get value(){throw Error('must not read value')}});
}
async function step(agent,n,count=1,command=cmd,messages=[],turn=1,decision='enter') {
  for(let i=0;i<count;i++) tool(agent,command,n,n%2===0);
  return events.get('agent/pre-step')({agent,step:n,turn,messages},async()=>({kind:decision,messages}));
}
for(let i=2;i<=28;i++){
  const d=await step(a,i);
  assert.equal(d.kind,'enter');
  assert.equal(d.messages.length,[4,6,10,18,26].includes(i)?1:0);
  assert.equal((await step(b,i)).messages.length,0);
}
assert.equal((await step(a,29,2)).messages.length,0);
assert.equal((await step(a,30)).messages.length,0);
assert.equal((await step(a,31)).messages.length,0);
assert.equal((await step(a,32,1,cmd+' ')).messages.length,0);
assert.equal((await step(a,33,1,cmd+' ')).messages.length,0);
const user=[{source:{kind:'user'}}];
assert.deepEqual((await step(a,34,1,cmd+' ',user)).messages,user);
await step(a,35); await step(a,36);
assert.equal((await step(a,37,1,cmd,[],2)).messages.length,0);
await step(a,38); await step(a,39);
assert.equal((await step(a,40,1,cmd,[],1,'reject')).kind,'reject');
events.get('agent/status')({agent:a,status:'idle'});
assert.equal((await step(a,41)).messages.length,0);
console.log('PASS: 27 repeated single commands, different operations, batches, messages, admission, session isolation and idle reset');
const pre = (command,kind='allow') => events.get('tools/pre-execute')(
  {agent:a,name:'bash',arguments:{command}},async()=>({kind}));
await step(a,42); await step(a,43);
assert.equal((await pre(cmd)).kind,'deny');
assert.equal((await pre(cmd,'ask')).kind,'ask');
assert.equal((await pre(cmd+' ')).kind,'allow');
await step(a,44,1,cmd,user);
assert.equal((await pre(cmd)).kind,'allow');
for (const command of ['echo hi > file','curl localhost','grep abc . | head -1; touch x',
  'grep abc . | head -2 > file','grep "$(date)" . | head -1','cd /tmp && grep abc . && echo foo | head -1']) {
  for (let n=2;n<=4;n++) await step(a,n,1,command);
  assert.equal((await pre(command)).kind,'allow');
}
console.log('PASS: skip fourth identical bounded search, preserve other commands and approvals');
const compound = "cd fixture && strings example.dat | grep -E 'alpha|beta' | grep -v 'gamma' | sort -u | head -30";
for (let n=2;n<=4;n++) await step(a,n,1,compound);
assert.equal((await pre(compound)).kind,'deny');
console.log('PASS: compound search with pipe inside quoted pattern');
const scheduled = [{source:{kind:'time-context'}},{source:{kind:'repeat-tool-reminder'}}];
for (let n=2;n<=4;n++) await step(a,n,1,compound,scheduled);
assert.equal((await pre(compound)).kind,'deny');
await step(a,5,1,compound,[{source:{kind:'user'}}]);
assert.equal((await pre(compound)).kind,'allow');
console.log('PASS: system time and reminders do not reset a run, user steering does');

const networkCmd = 'curl -s https://example.invalid/item | python3 -c "print(1)"';
const limitedHooks=new Map();
apply({on:(event,fn)=>limitedHooks.set(event,fn)}, {sessionId:'chosen',limitRepeatedNetwork:true});
const original = Object.freeze({tools:Object.freeze([{name:'bash'}])});
async function cycle(command, {agent=a,steer=false}={}) {
  const signal = new AbortController().signal;
  limitedHooks.get('agent/status')({agent,status:'idle'});
  const decisions=[];
  let surface, out;
  for (let i=1;i<=5;i++) {
    const exec={agent,name:'bash',arguments:{command,description:String(i)}};
    const decision=await limitedHooks.get('tools/pre-execute')(exec,async()=>({kind:'allow'}));
    decisions.push(decision.kind);
    limitedHooks.get('tools/result')(exec,{isError:decision.kind==='deny'});
    surface=await limitedHooks.get('system-prompt/assemble')(original,{agent,signal},async()=>original);
    const messages=i===5 && steer ? user : scheduled;
    out=await limitedHooks.get('agent/pre-step')({agent,step:i+1,turn:1,signal,messages},async()=>({kind:'enter',messages}));
    if(i<5)assert.equal(surface.tools.length,1);
  }
  assert.equal(original.tools.length,1);
  return {decisions,tools:surface.tools.length,notice:out.messages.at(-1)?.source?.summary};
}
const limited=await cycle(networkCmd);
assert.deepEqual(limited.decisions,['allow','allow','allow','deny','deny']);
assert.equal(limited.tools,0);
assert.match(limited.notice,/汇报/);
assert.equal((await cycle(networkCmd,{steer:true})).tools,1);
assert.equal((await cycle(networkCmd,{agent:b})).tools,1);
for(const c of ['curl localhost/health', 'sleep 1; curl localhost', 'xcodebuild -list', 'echo hi > file']) {
  const result=await cycle(c);
  assert.ok(result.decisions.every(x=>x==='allow'));
  assert.equal(result.tools,1);
}
console.log('PASS: opt-in network duplicate limit, one report step, steering, other sessions and polls');

apply({on:(event,fn)=>limitedHooks.set(event,fn)}, {sessionId:'chosen',limitRepeatedCommands:true});
const check = 'cd /tmp && git status 2>/dev/null | head -20';
assert.equal((await cycle(check)).tools,0);
assert.equal((await cycle(check,{steer:true})).tools,1);
assert.equal((await cycle(check,{agent:b})).tools,1);
for (const cmd of ['while sleep 2; do echo ready; done', 'wait 3456', 'curl localhost/status', 'tail -f logfile']) {
  assert.ok((await cycle(cmd)).decisions.every(x=>x==='allow'));
}
console.log('PASS: selected-session single-action breaker and explicit waits');

const model='huihui-qwen3.8-27b-abliterated-mlx-kv4-128k';
const request = (agent,turn,step,options)=>limitedHooks.get('agent/request')({agent,turn,step},async()=>Object.freeze(options));
await cycle(check);
assert.deepEqual(await request(a,1,6,{model,temperature:0.2}),{model,temperature:0.2});
assert.deepEqual(await request(a,1,6,{model:'other'}),{model:'other'});
assert.deepEqual(await request(b,1,6,{model}),{model});
const adjusted=await request(a,1,6,{model,maxTokens:8192});
assert.equal(adjusted.temperature,0.55);
limitedHooks.get('agent/status')({agent:a,status:'idle'});
assert.deepEqual(await request(a,2,1,adjusted),{model,maxTokens:8192});
await cycle('sleep 1');
assert.deepEqual(await request(a,1,6,{model}),{model});
console.log('PASS: scoped repeat recovery sampling, manual settings, new turn and model isolation');

// Replay a runtime that keeps tools available after a text report. A blocked
// action must not produce another report prompt, even with no assembly hook.
for (const redirect of [false,true]) {
  await cycle(check);
  const exec={agent:a,name:'bash',arguments:{command:check}};
  const decision=await limitedHooks.get('tools/pre-execute')(exec,async()=>({kind:'allow'}));
  assert.equal(decision.kind,'deny');
  limitedHooks.get('tools/result')(exec,{isError:true});
  const messages=redirect ? user : scheduled;
  const step=await limitedHooks.get('agent/pre-step')({agent:a,step:7,turn:1,messages},async()=>({kind:'enter',messages}));
  assert.equal(step.kind,redirect ? 'enter' : 'reject');
  assert.equal((await limitedHooks.get('tools/pre-execute')(exec,async()=>({kind:'allow'}))).kind,'allow');
}
console.log('PASS: a report plus a repeated action cannot cause another report loop');
