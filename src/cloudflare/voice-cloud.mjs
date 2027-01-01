// Provider sockets stay in the live Durable Object. No incoming model URL,
// headers, tool schemas or credentials are accepted from the browser.
export function available(env={}){
  if(env.LIVE!=='on'||env.CLOUD_LIVE!=='on')return [];
  return env.GEMINI_API_KEY?['gemini']:[];
}
const instructions='你是贾维斯 用简短的中文回答 日常对话直接回答 不要索取密钥 温控器查询和设置目标摄氏度只用 climate 工具 灯光操作使用 lamp 工具 target 填用户原话中的房间和灯名或灯组名 如客厅头灯 不要猜名字 必须等待网页确认和已验证回读才能报告成功 失败不要重试';
const tool={name:'lamp',description:'Ask for confirmation to read or control one light, a group or room. For brightness use on.',
  parameters:{type:'OBJECT',properties:{target:{type:'STRING',description:'Room and light or group as spoken in Chinese'},action:{type:'STRING',enum:['on','off','read']},brightness_pct:{type:'INTEGER'}},required:['action','target']}};
const climateTool={name:'climate',description:'Read thermostat or request a target in degrees Celsius. Never change mode.',
  parameters:{type:'OBJECT',properties:{action:{type:'STRING',enum:['read','set']},celsius:{type:'NUMBER'}},required:['action']}};
export function setup(model){
  if(model!=='gemini')throw Error('Cloud calls require Gemini');
  return {setup:{model:'models/gemini-live-1',generationConfig:{responseModalities:['AUDIO']},
    systemInstruction:{parts:[{text:instructions}]},inputAudioTranscription:{},outputAudioTranscription:{},
    tools:[{functionDeclarations:[tool,climateTool]}]}};
}
function encode(buf){
  return btoa(String.fromCharCode(...new Uint8Array(buf)));
}
// Downsample the continuous 24 kHz mono stream in groups of three samples.
// Keep the remainder between packets to avoid clock drift.
export function downsample(){
  let tail=[];
  return buf=>{
    const samples=tail.concat(Array.from(new Int16Array(buf)));
    const out=new Int16Array(2*Math.floor(samples.length/3));
    let i=0;
    for(let j=0;j<out.length;i+=3,j+=2){
      out[j]=(2*samples[i]+samples[i+1])/3;
      out[j+1]=(samples[i+1]+2*samples[i+2])/3;
    }
    tail=samples.slice(i);
    return out.buffer;
  };
}
export function cloudCall({env,model,notify,audio,finish,requestLamp,dial=fetch}){
  const convert=downsample();
  let ws,closed=false,ready=false,input='',output='',last=0;
  const deadline=setTimeout(()=>finish('通话已满十分钟'),600000);
  const startup=setTimeout(()=>finish('云端模型连接超时'),25000);
  const send=event=>{if(!closed&&ws?.readyState===1)ws.send(JSON.stringify(event))};
  const error=status=>finish('Gemini Live'+
    ({401:' 密钥验证失败',403:' 当前项目无访问权限',429:' 额度不足或请求受限'}[status]||' 连接失败 请重试或手动切换 Mac 备用'));
  function emit(data){
    if(data&&data.length<2000000)audio(Uint8Array.from(atob(data),c=>c.charCodeAt(0)).buffer);
  }
  function transcript(role,delta){
    if(!delta)return;
    if(role==='user'){
      if(Date.now()-last>1800)input='';
      input=(input+delta).slice(-500);last=Date.now();output='';
    }else output=(output+delta).slice(-500);
    notify({type:'transcript',role,text:role==='user'?input:output});
  }
  async function receive(raw){
    if(closed)return;
    const e=JSON.parse(typeof raw==='string'?raw:new TextDecoder().decode(raw));
    if(e.error)return error(e.error.code);
    if(!ready&&e.setupComplete){
      clearTimeout(startup);ready=true;
      notify({type:'ready',model,route:'cloud'});return;
    }
      const s=e.serverContent;
      if(s?.interrupted)notify({type:'clear'});
      transcript('user',s?.inputTranscription?.text);
      transcript('assistant',s?.outputTranscription?.text);
      for(const part of s?.modelTurn?.parts||[])if(part.inlineData?.mimeType?.startsWith('audio/pcm'))emit(part.inlineData.data);
      for(const call of e.toolCall?.functionCalls||[]){
        if(closed)return;
        const result=call.name==='lamp'?await requestLamp(call.args):call.name==='climate'?
          await requestLamp({action:'climate',mode:call.args?.action,celsius:call.args?.celsius}):{error:'不支持的操作'};
        send({toolResponse:{functionResponses:[{id:call.id,name:call.name,response:{result}}]}});
      }
  }
  async function connect(){
    const url='https://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';
    const headers={'x-goog-api-key':env.GEMINI_API_KEY};
    const res=await dial(url,{headers:{...headers,Upgrade:'websocket'},redirect:'manual'});
    ws=res.webSocket;
    if(!ws)return error(res.status);
    ws.binaryType='arraybuffer';ws.accept();
    if(closed){ws.close(1000,'ended');return}
    ws.addEventListener('message',e=>receive(e.data).catch(()=>error()));
    ws.addEventListener('error',()=>error());
    ws.addEventListener('close',()=>{if(!closed)finish('云端通话已断开')});
    send(setup(model));
  }
  connect().catch(()=>error());
  return {
    mic(buf){
      if(!ready||closed)return;
      const pcm=convert(buf);
      if(!pcm.byteLength)return;
      send({realtimeInput:{audio:{mimeType:'audio/pcm;rate=16000',data:encode(pcm)}}});
    },
    close(){
      if(closed)return;
      closed=true;clearTimeout(startup);clearTimeout(deadline);
      try{ws?.close(1000,'ended')}catch{}
    }
  };
}
