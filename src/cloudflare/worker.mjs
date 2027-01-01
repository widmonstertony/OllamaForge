import {available} from './voice-cloud.mjs';
import {VoiceRelay,voiceRoute} from './voice-relay.mjs';
import {archive,backend} from './archive.mjs';
import html from './chat.html';
import {question, errors, MODEL, MAX_BYTES, cloudModels} from './protocol.mjs';

const headers = {'Cache-Control':'no-store', 'X-Content-Type-Options':'nosniff',
  'Referrer-Policy':'no-referrer', 'X-Frame-Options':'DENY'};
const reply = (body, status=200) => Response.json(body, {headers,status});
const fail = status => reply({error:{message:errors[status]}},status);
async function authenticated(request, digest) {
  const token = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(request.headers.get('Authorization') || '');
  if (!token || !digest) return false;
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token[1]));
  return Array.from(new Uint8Array(bytes), v=>v.toString(16).padStart(2,'0')).join('') === digest;
}

async function readBody(request) {
  if (Number(request.headers.get('Content-Length')) > MAX_BYTES) throw new RangeError();
  const reader = request.body.getReader();
  const bytes = new Uint8Array(MAX_BYTES);
  let n = 0;
  for (;;) {
    const {done,value} = await reader.read();
    if (done) break;
    if (n+value.length > MAX_BYTES) { void reader.cancel(); throw new RangeError(); }
    bytes.set(value,n);
    n += value.length;
  }
  return JSON.parse(new TextDecoder().decode(bytes.subarray(0,n)));
}

// A cloud turn must be explicitly selected. Never copy a local request on failure.
function cloudEnabled(env) {
  return env.CLOUD_CHAT === 'on' && typeof env.AI?.run === 'function';
}
async function cloudChat(env,model,input) {
  const error=(status,message)=>reply({error:{message}},status);
  try {
    const settings={...input,stream:false,reasoning_effort:'low'};
    const data=await env.AI.run(model,settings);
    const choice=data?.choices?.[0];
    const content=choice?.message?.content ?? data?.response ??
      data?.output?.find(item=>item.type==='message')?.content?.find(c=>c.type==='output_text')?.text;
    if(typeof content!=='string' || !content.trim())
      return error(502,'云端没有返回正文 请缩短问题或更换模型');
    return reply({id:'chatcmpl-'+crypto.randomUUID(),created:Math.floor(Date.now()/1000),
      object:'chat.completion',model,choices:[{index:0,message:{role:'assistant',content:content.trim()},
      finish_reason:choice?.finish_reason==='length'?'length':'stop'}]});
  } catch (e) {
    const limit=e?.status===429 || /quota|rate limit|neurons|exceeded|429/i.test(e?.message || '');
    return limit ? error(429,'云端额度或频率受限 请检查 Workers AI 用量 或手动切回本机')
                 : error(502,'云端模型暂时不可用 请稍后再试或选择其他模型');
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const route = request.method + ' ' + url.pathname;
    if (url.search || url.protocol !== 'https:') return fail(400);
    if (url.pathname === '/v1/live' || url.pathname === '/voice-connector') return voiceRoute(request,env,authenticated);
    if (route === 'GET /') {
      const nonce = crypto.randomUUID();
      return new Response(html.replaceAll('__NONCE__',nonce), {headers:{...headers,
        'Content-Type':'text/html; charset=utf-8',
        'Content-Security-Policy':"default-src 'none'; connect-src 'self' wss://"+url.host+"; style-src 'nonce-"+nonce+"'; script-src 'nonce-"+nonce+"'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"}});
    }
    const bridge = route === 'GET /connector';
    if (!bridge && !['GET /status','GET /v1/models','POST /v1/archive','POST /v1/chat/completions'].includes(route)) return fail(404);
    if (!await authenticated(request,bridge ? env.BRIDGE_HASH : env.CLIENT_HASH)) return fail(401);
    if (route === 'GET /v1/models') return reply({object:'list',live:env.LIVE==='on',cloudVoice:available(env),archive:backend(env),data:[
       {id:MODEL,object:'model',owned_by:'local'},
       ...(cloudEnabled(env)?cloudModels.map(id=>({id,object:'model',owned_by:'cloudflare'})):[])
     ]});
    const localRelay = () => env.RELAY.get(env.RELAY.idFromName('private'));
    try {
      if (bridge) {
        if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') return fail(400);
        return await localRelay().fetch('https://relay/connector',{headers:{Upgrade:'websocket'}});
      }
      if (route === 'GET /status') return await localRelay().fetch('https://relay/status');
      if (!/^application\/json(?:;|$)/i.test(request.headers.get('Content-Type') || '')) return fail(400);
      let input,model;
       try {
         const body=await readBody(request);
         if (route==='POST /v1/archive') {
           return archive(env,body,[MODEL,...(cloudEnabled(env)?cloudModels:[])],reply);
         }
         model=body?.model ?? MODEL;
         if (model !== MODEL && !(cloudEnabled(env) && cloudModels.includes(model))) return fail(400);
         input=question(model===MODEL ? body : {...body,model:MODEL});
       }
      catch (e) { return fail(e instanceof RangeError ? 413 : 400); }
      if (!input) return fail(400);
      if (model !== MODEL) return cloudChat(env,model,input);
      const response = localRelay().fetch('https://relay/ask',{method:'POST',body:JSON.stringify(input)});
      if (request.headers.get('X-OllamaForge-Wait') !== '1') return await response;
      // Whitespace keeps proxies alive during a cold start and is valid before JSON.
      const encoder = new TextEncoder();
      let timer;
      const stream = new ReadableStream({
        async start(controller) {
          const pulse = () => controller.enqueue(encoder.encode(' '));
          pulse();
          timer = setInterval(pulse,12000);
          try {
            const result = await response;
            controller.enqueue(new Uint8Array(await result.arrayBuffer()));
            controller.close();
          } catch { controller.error(new Error('Disconnected')); }
          finally { clearInterval(timer); }
        },
        cancel() { clearInterval(timer); }
      });
      return new Response(stream,{headers:{...headers,'Content-Type':'application/json'}});

    } catch { return fail(503); }
  }
};

// One private connector. No chat history in storage, logs or a background queue.
export class Relay {
  constructor(ctx,env) { this.ctx = ctx; this.voice = new VoiceRelay(ctx,env); }
  async fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === '/v1/live' || path === '/voice-connector') return this.voice.fetch(request);
    if (path === '/connector') {
      const [client, server] = Object.values(new WebSocketPair());
      for (const old of this.ctx.getWebSockets()) old.close(1000, 'reconnected');
      this.pending?.finish(fail(503));
      this.ctx.acceptWebSocket(server);
      return new Response(null,{status:101,webSocket:client});
    }
    const input = path === '/ask' ? await request.json() : null;
    const socket = this.ctx.getWebSockets().find(s=>s.readyState===1);
    if (!input) return reply({online:!!socket,busy:!!this.pending});
    if (!socket) return fail(503);
    if (this.pending) return fail(409);
    const id = crypto.randomUUID();
    return new Promise(resolve=>{
      const timer = setTimeout(()=>finish(fail(504)),325000);
      const finish = response=>{
        clearTimeout(timer);
        if (this.pending?.id === id) this.pending = undefined;
        resolve(response);
      };
      this.pending = {id,finish,socket};
      try { socket.send(JSON.stringify({id,input})); }
      catch { finish(fail(503)); }
    });
  }
  webSocketMessage(socket, data) {
    if (socket.deserializeAttachment?.()?.role) return this.voice.message(socket,data);
    const p = this.pending;
    if (!p || p.socket !== socket || typeof data !== 'string') return;
    let result;
    try { result = JSON.parse(data); } catch { return; }
    if (result?.id !== p.id) return;
    if (result.status !== 200 || typeof result.text !== 'string' || !result.text.trim())
      return p.finish(fail([429,503,504].includes(result.status) ? result.status : 502));
    p.finish(reply({id:'chatcmpl-'+p.id,created:Math.floor(Date.now()/1000),object:'chat.completion',
      model:MODEL, choices:[{index:0,message:{role:'assistant',content:result.text},
        finish_reason:result.limited ? 'length' : 'stop'}]}));
  }
  webSocketClose(socket) {
    if (socket.deserializeAttachment?.()?.role) return this.voice.close(socket);
    if (this.pending?.socket === socket) this.pending.finish(fail(503));
  }
  webSocketError(socket) { this.webSocketClose(socket); }
}
