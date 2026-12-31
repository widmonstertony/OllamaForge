import html from './chat.html';
import {question, errors, MODEL, MAX_BYTES} from './protocol.mjs';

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

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const route = request.method + ' ' + url.pathname;
    if (url.search || url.protocol !== 'https:') return fail(400);
    if (route === 'GET /') {
      const nonce = crypto.randomUUID();
      return new Response(html.replaceAll('__NONCE__',nonce), {headers:{...headers,
        'Content-Type':'text/html; charset=utf-8',
        'Content-Security-Policy':"default-src 'none'; connect-src 'self'; style-src 'nonce-"+nonce+"'; script-src 'nonce-"+nonce+"'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"}});
    }
    const bridge = route === 'GET /connector';
    if (!bridge && !['GET /status','GET /v1/models','POST /v1/chat/completions'].includes(route)) return fail(404);
    if (!await authenticated(request,bridge ? env.BRIDGE_HASH : env.CLIENT_HASH)) return fail(401);
    if (route === 'GET /v1/models') return reply({object:'list',data:[{id:MODEL,object:'model',owned_by:'local'}]});
    const relay = env.RELAY.get(env.RELAY.idFromName('private'));
    try {
      if (bridge) {
        if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') return fail(400);
        return await relay.fetch('https://relay/connector',{headers:{Upgrade:'websocket'}});
      }
      if (route === 'GET /status') return await relay.fetch('https://relay/status');
      if (!/^application\/json(?:;|$)/i.test(request.headers.get('Content-Type') || '')) return fail(400);
      let input;
      try { input = question(await readBody(request)); }
      catch (e) { return fail(e instanceof RangeError ? 413 : 400); }
      if (!input) return fail(400);
      const response = relay.fetch('https://relay/ask',{method:'POST',body:JSON.stringify(input)});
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
  constructor(ctx) { this.ctx = ctx; }
  async fetch(request) {
    const path = new URL(request.url).pathname;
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
    if (this.pending?.socket === socket) this.pending.finish(fail(503));
  }
  webSocketError(socket) { this.webSocketClose(socket); }
}
