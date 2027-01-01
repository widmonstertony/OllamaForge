import {available,cloudCall} from './voice-cloud.mjs';
// Runs in a dedicated instance of Relay. Keep credentials out of socket URLs.
const deny = status => new Response(null, {status});
export class VoiceRelay {
  constructor(ctx,env) { this.ctx = ctx; this.env=env; }
  find(tag) { return this.ctx.getWebSockets(tag).find(s => s.readyState === 1); }
  connect(role, id, headers={},route='mac') {
    const [client,server]=Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server,[role]);
    server.serializeAttachment({id,role,route});
    return new Response(null,{status:101,webSocket:client,headers});
  }
  async fetch(req) {
    const path=new URL(req.url).pathname;
    const mac=this.find('mac'), phone=this.find('phone');
    if(path==='/voice-connector') {
      if(phone?.deserializeAttachment().route!=='cloud')phone?.close(1000,'reconnected');
      else this.direct?.lost();
      mac?.close(1000,'reconnected');
      if(this.ticket?.route!=='cloud')this.ticket=null;
      return this.connect('mac',crypto.randomUUID());
    }
    if(phone) return deny(409);
    if(req.method==='POST'){
      const model=req.headers.get('Model');
      if(!['gpt','gemini'].includes(model))return deny(400);
      const route=req.headers.get('Route')||'mac';
      if(!['cloud','mac'].includes(route))return deny(400);
      if(route==='mac'&&!mac)return deny(503);
      if(route==='cloud'&&!available(this.env).includes(model))return deny(412);
      const id=crypto.randomUUID();
      this.ticket={id,model,route,until:Date.now()+15000};
      // Keep the short ticket in memory only until handshake or expiry.
      const timer=setTimeout(()=>{if(this.ticket?.id===id)this.ticket=null},15000);
      timer.unref?.();
      return Response.json({ticket:id},{headers:{'Cache-Control':'no-store'}});
    }
    const t=this.ticket;
    if(!t || t.until<=Date.now() || req.headers.get('Ticket')!==t.id)return deny(401);
    this.ticket=null;
    const id=crypto.randomUUID();
    if(t.route==='mac'&&!mac)return deny(503);
    const response=this.connect('phone',id,{'Sec-WebSocket-Protocol':'forge-live'},t.route);
    if(t.route==='cloud')this.openCloud(id,t.model);
    else mac.send(JSON.stringify({type:'start',id,model:t.model}));
    return response;
  }
  openCloud(id,model){
    const phone=this.find('phone');
    let call,pending,usingLamp=false,ended=false;
    const notify=event=>{
      if(!ended&&phone.readyState===1)phone.send(JSON.stringify({...event,id}));
    };
    function resolve(result){
      if(!pending)return;
      clearTimeout(pending.timer);
      pending.done(result);
      pending=null;
    }
    const lost=()=>{
      usingLamp=false;
      if(!pending)return;
      const result={error:'家庭 Mac 已离线 语音可以继续'};
      notify({type:'result',...result});resolve(result);
    };
    const requestLamp=args=>{
      if(args?.action==='climate'){
        if(!((args.mode==='read'&&args.celsius===undefined)||(args.mode==='set'&&Number.isFinite(args.celsius)&&args.celsius>=16&&args.celsius<=30&&Number.isInteger(args.celsius*2))))return {error:'请使用十六到三十摄氏度'};
      }else if(!args||(args.target!==undefined&&(typeof args.target!=='string'||args.target.length>72))||!['on','off','read'].includes(args.action)||
         (args.brightness_pct!==undefined&&(args.action!=='on'||!Number.isInteger(args.brightness_pct)||
          args.brightness_pct<1||args.brightness_pct>100)))return {error:'灯控请求不明确'};
      if(pending)return {error:'请等待上一次操作'};
      return new Promise(done=>{
        pending={done,timer:setTimeout(()=>{
          const result={error:'家庭操作未确认 请查看家庭应用'};
          notify({type:'result',...result});resolve(result);
        },90000)};
        const mac=this.find('mac');
        if(!mac)return lost();
        usingLamp=true;
        mac.send(JSON.stringify({type:'lamp',id,args:args.action==='climate'?{action:'climate',mode:args.mode,celsius:args.celsius}:{action:args.action,brightness_pct:args.brightness_pct,target:args.target}}));
      });
    };
    const stop=()=>{
      if(ended)return;
      ended=true;call?.close();
      if(usingLamp)this.find('mac')?.send(JSON.stringify({type:'stop',id}));
      resolve({error:'通话结束'});
      if(this.direct?.id===id)this.direct=null;
    };
    const finish=reason=>{
      notify({type:'end',reason});stop();
      if(phone.readyState===1)phone.close(1000,'ended');
    };
    call=cloudCall({env:this.env,model,requestLamp,notify,finish,
      audio:bytes=>{if(!ended&&phone.readyState===1)phone.send(bytes)}});
    this.direct={id,stop,lost,mic:call.mic,
      accept:event=>{
        if(!pending)return;
        if(event.type==='prompt')notify(event);
        if(event.type==='result'){const {type,id,...result}=event;notify(event);resolve(result)}
      }};
  }
  message(socket,data) {
    const {id,role}=socket.deserializeAttachment();
    if(this.find(role)!==socket)return;
    const mac=this.find('mac'),phone=this.find('phone');
    if(!phone)return;
    const meta=phone.deserializeAttachment();
    const cloud=meta.route==='cloud';
    if(cloud&&this.direct?.id!==meta.id)return phone.close(1011,'retry');
    if(!cloud&&!mac)return;
    if(role==='mac'){
      // Prefix each audio packet with the call id to discard late audio.
      const current=phone.deserializeAttachment().id;
      if(typeof data==='string'){
        if(data.length>8192)return;
        let event;
        try{event=JSON.parse(data)}catch{return}
        if(event?.id!==current)return;
        if(cloud)return this.direct.accept(event);
        phone.send(data);
        if(event.type==='end')phone.close(1000,'ended');
      }else if(!cloud&&data.byteLength>36 && data.byteLength<=65536 &&
        new TextDecoder().decode(data.slice(0,36))===current)phone.send(data.slice(36));
      return;
    }
    if(typeof data!=='string'){
      if(data.byteLength<2 || data.byteLength>8192 || data.byteLength%2)return phone.close(1008,'audio');
      if(cloud)return this.direct.mic(data);
      const packet=new Uint8Array(36+data.byteLength);
      packet.set(new TextEncoder().encode(id));packet.set(new Uint8Array(data),36);
      mac.send(packet.buffer);return;
    }
    if(!mac)return;
    if(data.length>256)return phone.close(1008,'size');
    let msg;
    try{msg=JSON.parse(data)}catch{return}
    if(msg?.type==='approve'||msg?.type==='reject'){
      if(typeof msg.nonce==='string' && typeof msg.key==='string')
        mac.send(JSON.stringify({type:msg.type,nonce:msg.nonce,key:msg.key,id}));
    }
  }
  close(socket){
    const {id,role}=socket.deserializeAttachment();
    if(socket.readyState===2)socket.close(1000,'closed');
    if(role==='phone'&&socket.deserializeAttachment().route==='cloud'){
      if(this.direct?.id===id)this.direct.stop();
      return;
    }
    if(role==='mac'&&this.direct&&!this.find('mac'))return this.direct.lost();
    if(role==='phone')this.find('mac')?.send(JSON.stringify({type:'stop',id}));
    else if(!this.find('mac'))this.find('phone')?.close(1011,'offline');
  }
}

export async function voiceRoute(request,env,authenticated) {
  if(env.LIVE!=='on')return deny(404);
  const relay=()=>env.RELAY.get(env.RELAY.idFromName('live-v1'));
  const path=new URL(request.url).pathname;
  if(request.method==='POST' && path==='/v1/live'){
    if(!await authenticated(request,env.CLIENT_HASH))return deny(401);
    return relay().fetch('https://relay/v1/live',{method:'POST',headers:{Route:request.headers.get('X-Voice-Route')||'mac',Model:request.headers.get('X-Voice-Model')||''}});
  }
  if(request.method!=='GET'||request.headers.get('Upgrade')?.toLowerCase()!=='websocket')return deny(400);
  const headers={Upgrade:'websocket'};
  if(path==='/voice-connector'){
    if(!await authenticated(request,env.BRIDGE_HASH))return deny(401);
  }else{
    const parts=request.headers.get('Sec-WebSocket-Protocol')?.split(/,\s*/);
    if(parts?.length!==2||parts[0]!=='forge-live'||!/^[a-f0-9-]{36}$/.test(parts[1]))return deny(401);
    headers.Ticket=parts[1];
  }
  return relay().fetch('https://relay'+path,{headers});
}
