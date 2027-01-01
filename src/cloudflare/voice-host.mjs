import WebSocket from 'ws';
import {readFileSync,writeFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {parseRequest,action,approval,runLamp,proposal,temperature,runClimate} from './voice-lamp.mjs';

process.umask(0o077);
const local=name=>new URL(name,import.meta.url);
const read=name=>readFileSync(local(name),'utf8').trim();
const {host,secret}=JSON.parse(read('bridge.json'));
if(!/^[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev$/.test(host))throw Error('Unexpected host');
const {dist,app,home,climate}=JSON.parse(read('voice.json'));
const key=app?read('lamp-access.txt'):null;
if(app&&!/^[\w-]{43}$/.test(key))throw Error('Invalid lamp key');
const provider=name=>import(pathToFileURL(join(dist,'extensions',name,'realtime-voice-provider.js')));
const mark=status=>{
  try{writeFileSync(local('voice-status.json'),JSON.stringify({at:new Date(),status}),{mode:0o600})}catch{}
};
const climateTool={name:'climate',description:'Read or set target temperature in Celsius without changing mode',
  parameters:{type:'object',properties:{action:{type:'string',enum:['read','set']},celsius:{type:'number'}},required:['action']}};
const lightTool={name:'lamp',description:'Request a verified operation for a named light, group or room. Use on for brightness.',
  parameters:{type:'object',properties:{target:{type:'string',description:'Exact room and light or group name from speech'},action:{type:'string',enum:['on','off','read']},brightness_pct:{type:'integer'}},required:['action']}};
let current,busy=false;
async function execute(args,ids){
  if(busy)throw Error('Busy');
  busy=true;
  try{
    if(args[0]==='climate'&&climate)return await runClimate(app,args);
    return await runLamp(app,args,ids)}finally{busy=false}
}
// No voice adapter is loaded for cloud calls. Only structured lamp proposals
// reach this path and the existing owner signature gate remains mandatory.
function lampOnly(ws,{id,args}){
  if(current?.id!==id){
    current?.stop();
    const notify=event=>{if(current?.id===id&&ws.readyState===1)ws.send(JSON.stringify({...event,id}))};
    const gate=approval(id,key,notify,execute);
    current={id,answer:gate.answer,audio:()=>{},stop:()=>{gate.cancel();current=null},
      request:async args=>{
        const result=args?.action==='climate' ? await gate.ask(climate?temperature(args.mode,args.celsius):null) :
          await proposal(app,home,gate,action(args),args?.target);
        notify({type:'result',...result});
      }};
  }
  current.request?.(args);
}
function begin(ws,{id,model}){
  current?.stop();
  let bridge,ready=false,ended=false,last;
  const send=m=>{if(!ended&&ws.readyState===1)ws.send(JSON.stringify({...m,id}))};
  const gate=approval(id,key,send,execute);
  const stop=(reason='已结束')=>{
    if(ended)return;
    clearTimeout(deadline);clearTimeout(startup);
    gate.cancel();send({type:'end',reason});ended=true;
    if(current?.id===id)current=null;
    try{Promise.resolve(bridge?.close()).catch(()=>{})}catch{}
    mark('idle');
  };
  const deadline=setTimeout(()=>stop('通话已满十分钟 请重新连接'),600000);
  const startup=setTimeout(()=>stop('模型连接超时 请检查 Mac 上的授权'),30000);
  const fail=()=>stop(model==='gpt'?'GPT Live 连接失败 请检查 OpenClaw 登录和额度':'Gemini Live 连接失败 请检查 Google 密钥和额度');
  current={id,stop,answer:gate.answer,audio:buf=>{if(ready&&!ended)try{bridge.sendAudio(buf)}catch{fail()}}};
  function request(args,target){
    if(ended)return Promise.resolve({error:'会话已结束'});
    const signature=JSON.stringify([args,target]);
    if(last&&last.signature===signature&&last.until>Date.now())return last.result;
    if(last?.pending)return Promise.resolve({error:'请等待上一条确认'});
    const result=(args?.[0]==='climate'?gate.ask(climate?args:null):proposal(app,home,gate,args,target)).then(r=>{
      last.pending=false;
      send({type:'result',...r});
      return r;
    });
    last={signature,result,pending:true,until:Date.now()+5000};
    return result;
  }
  const options={
    audioFormat:{encoding:'pcm16',sampleRateHz:24000,channels:1},
    instructions:'你是贾维斯 用简短中文回应 不要索取密钥 '+(app?
      (climate?'温度查询委托 CLIMATE read 设置摄氏度委托 CLIMATE set 加数字 或使用 climate 工具 ':'')+'灯光操作 保留用户说的房间及灯名或灯组名 必须先委托并等待网页确认及回读 verified 才能报告结果 失败不要重试 '+
      (model==='gpt'?'委托格式为 LAMP read 或 LAMP off 或 LAMP on 或 LAMP on 加空格和整数亮度 最后加竖线及原话目标 如 LAMP on 75|客厅台灯 或 LAMP read|卧室全部灯':'使用 lamp 工具 target 填房间和灯名 查询用 read 调光用 on 和 brightness_pct'):
      '没有家庭控制权限'),
    onReady:()=>{if(!ended){clearTimeout(startup);ready=true;send({type:'ready',model});mark('active')}},
    onClose:()=>stop(),onError:fail,onClearAudio:()=>send({type:'clear'}),
    onTranscript:(role,text,final)=>{if(final&&typeof text==='string')send({type:'transcript',role,text:text.slice(0,900)})},
    onAudio:data=>{
      if(ended||ws.readyState!==1)return;
      for(let i=0;i<data.length;i+=24000){
        if(ws.bufferedAmount>512000)return stop('网络拥塞 请重连');
        ws.send(Buffer.concat([Buffer.from(id),data.subarray(i,i+24000)]));
      }
    }
  };
  async function start(){
    mark('connecting');
    if(model==='gpt'){
      const {buildOpenAIRealtimeVoiceProvider}=await provider('openai');
      if(ended)return;
      const cfg=JSON.parse(readFileSync(join(homedir(),'.openclaw/openclaw.json'),'utf8'));
      bridge=buildOpenAIRealtimeVoiceProvider().createBridge({...options,cfg,agentId:'main',
        providerConfig:{model:'gpt-live-1-codex',voice:'cove'},
        runAgentConsult:async({prompt})=>{
          const text=prompt.match(/<input>([\s\S]*?)<\/input>/)?.[1]??prompt;
          const t=text.trim().match(/^CLIMATE (read|set)(?: (\d+(?:\.\d+)?))?$/i);
          if(t||(/空调|温控器|室温/.test(text)&&/查询|多少|查看/.test(text)))return {text:JSON.stringify(await request(temperature(t?t[1].toLowerCase():'read',t?.[2]?Number(t[2]):undefined)))};
          const [cmd,target]=text.trim().split('|');
          return {text:JSON.stringify(await request(parseRequest(cmd),target?.trim()||text.trim()))};
        }});
      const resolve=bridge.config.resolveAuth;
      bridge.config.resolveAuth=async()=>{
        const auth=await resolve();
        if(auth.type!=='oauth')throw Error('Subscription login required');
        return auth;
      };
    }else{
      const {buildGoogleRealtimeVoiceProvider}=await provider('google');
      if(ended)return;
      bridge=buildGoogleRealtimeVoiceProvider().createBridge({...options,providerConfig:{model:'gemini-live-1'},
        tools:app?[lightTool,...(climate?[climateTool]:[])]:[],onToolCall:async call=>{
          const result=await request(call.name==='climate'?temperature(call.args?.action,call.args?.celsius):call.name==='lamp'?action(call.args):undefined,call.args?.target);
          if(!ended)try{await bridge.submitToolResult(call.callId,result)}catch{fail()}
        }});
    }
    await bridge.connect();
    if(ended)await bridge.close();
  }
  start().catch(fail);
}

let retry=1000;
function connect(){
  const ws=new WebSocket('wss://'+host+'/voice-connector',{headers:{Authorization:'Bearer '+secret},
    handshakeTimeout:12000,perMessageDeflate:false,maxPayload:16384});
  let alive=true;
  const heartbeat=setInterval(()=>{
    if(!alive)return ws.terminate();
    if(ws.readyState===1){alive=false;ws.ping()}
  },25000);
  ws.on('pong',()=>{alive=true});
  ws.on('open',()=>{mark('online');retry=1000});
  ws.on('error',()=>ws.terminate());
  ws.on('close',()=>{
    clearInterval(heartbeat);current?.stop();mark('offline');
    setTimeout(connect,retry);retry=Math.min(30000,retry*2);
  });
  ws.on('message',(data,binary)=>{
    if(binary){
      if(current&&data.subarray(0,36).toString()===current.id)current.audio(data.subarray(36));
      return;
    }
    let msg;
    try{msg=JSON.parse(data)}catch{return}
    if(!/^[a-f0-9-]{36}$/.test(msg?.id))return;
    if(msg.type==='lamp')lampOnly(ws,msg);
    else if(msg.type==='start'&&['gpt','gemini'].includes(msg.model))begin(ws,msg);
    else if(msg.id===current?.id){
      if(msg.type==='stop')current.stop();
      if(['approve','reject'].includes(msg.type))current.answer(msg).catch(()=>current?.stop());
    }
  });
}
connect();
