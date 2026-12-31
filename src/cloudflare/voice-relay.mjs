// Runs in a dedicated instance of Relay. Keep credentials out of socket URLs.
const deny = status => new Response(null, {status});
export class VoiceRelay {
  constructor(ctx) { this.ctx = ctx; }
  find(tag) { return this.ctx.getWebSockets(tag).find(s => s.readyState === 1); }
  connect(role, id, headers={}) {
    const [client,server]=Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server,[role]);
    server.serializeAttachment({id,role});
    return new Response(null,{status:101,webSocket:client,headers});
  }
  async fetch(req) {
    const path=new URL(req.url).pathname;
    const mac=this.find('mac'), phone=this.find('phone');
    if(path==='/voice-connector') {
      phone?.close(1000,'reconnected');
      mac?.close(1000,'reconnected');
      this.ticket=null;
      return this.connect('mac',crypto.randomUUID());
    }
    if(!mac) return deny(503);
    if(phone) return deny(409);
    if(req.method==='POST'){
      const model=req.headers.get('Model');
      if(!['gpt','gemini'].includes(model))return deny(400);
      const id=crypto.randomUUID();
      this.ticket={id,model,until:Date.now()+15000};
      // Keep the short ticket in memory only until handshake or expiry.
      setTimeout(()=>{if(this.ticket?.id===id)this.ticket=null},15000);
      return Response.json({ticket:id},{headers:{'Cache-Control':'no-store'}});
    }
    const t=this.ticket;
    if(!t || t.until<=Date.now() || req.headers.get('Ticket')!==t.id)return deny(401);
    this.ticket=null;
    const id=crypto.randomUUID();
    const response=this.connect('phone',id,{'Sec-WebSocket-Protocol':'forge-live'});
    mac.send(JSON.stringify({type:'start',id,model:t.model}));
    return response;
  }
  message(socket,data) {
    const {id,role}=socket.deserializeAttachment();
    if(this.find(role)!==socket)return;
    const mac=this.find('mac'),phone=this.find('phone');
    if(!mac||!phone)return;
    if(role==='mac'){
      // Prefix each audio packet with the call id to discard late audio.
      const current=phone.deserializeAttachment().id;
      if(typeof data==='string'){
        if(data.length>8192)return;
        let event;
        try{event=JSON.parse(data)}catch{return}
        if(event?.id!==current)return;
        phone.send(data);
        if(event.type==='end')phone.close(1000,'ended');
      }else if(data.byteLength>36 && data.byteLength<=65536 &&
        new TextDecoder().decode(data.slice(0,36))===current)phone.send(data.slice(36));
      return;
    }
    if(typeof data!=='string'){
      if(data.byteLength<2 || data.byteLength>8192 || data.byteLength%2)return phone.close(1008,'audio');
      const packet=new Uint8Array(36+data.byteLength);
      packet.set(new TextEncoder().encode(id));packet.set(new Uint8Array(data),36);
      mac.send(packet.buffer);return;
    }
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
    return relay().fetch('https://relay/v1/live',{method:'POST',headers:{Model:request.headers.get('X-Voice-Model')||''}});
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
