// Only the local MLX route sends these progress frames. They aren't model output.
import {registerHooks} from 'node:module';
import {randomUUID} from 'node:crypto';
import {MLX_KV4_MODEL} from '../../deepseek-inference-fetch.mjs';

export function monitor(response, pulse) {
  if (!response.ok || !response.body ||
      !/^text\/event-stream(?:;|$)/i.test(response.headers.get('content-type') ?? '')) return response;
  let prefix='', skip=false, prefill=0, generated=0;
  const body = response.body.pipeThrough(new TransformStream({
    transform(bytes, controller) {
      // Parse only bounded ASCII comments. Never decode or retain data lines.
      for (const b of bytes) {
        if (b===10) {
          if (!skip) {
            const input=/^: keepalive (\d+)\/(\d+)\r?$/.exec(prefix);
            const output=/^: generated (\d+) tokens\r?$/.exec(prefix);
            if (input && !generated && +input[1]>prefill && +input[1]<=+input[2] && +input[2]<=131072) {
              prefill=+input[1]; pulse('prefill',prefill);
            }
            if (output && +output[1]>generated && +output[1]<=131072) {
              generated=+output[1]; pulse('decode',generated);
            }
          }
          prefix=''; skip=false;
        } else if (!skip) {
          if ((!prefix && b!==58) || prefix.length>=64) skip=true;
          else prefix+=String.fromCharCode(b);
        }
      }
      controller.enqueue(bytes);
    }
  }));
  return new Response(body,{status:response.status,statusText:response.statusText,headers:response.headers});
}

// Give the HTTP request access to its own SDK watchdog. The adapter constructs
// that object privately. Load an isolated in-memory variant, matching exactly
// one call site, with no writes to vendor files or changes to timer globals.
export async function install(sdkURL, record=()=>{}) {
  const {PiAiAdapter}=await import(sdkURL);
  const proto=PiAiAdapter.prototype, original=proto.streamWithSnapshot;
  const target=sdkURL+'?mlxProgress='+randomUUID();
  const begin='toStreamChunks(snapshot.models.streamSimple(model, context, {';
  // Match precisely one known SDK signature, including the 0.3.0-rc.4
  // response callback. Preserve all arguments of the original iterator.
  const ends=['',', digest, () => lastResponse'].map(extra =>
    '}), model.contextWindow, options.signal, model.id' + extra + ')[Symbol.asyncIterator]()');
  const step='await watchdog.next(iterator)';
  const hook=registerHooks({load(url,context,next){
    const loaded=next(url,context);
    if(url!==target)return loaded;
    const source=Buffer.from(loaded.source).toString();
    const matches=ends.filter(part=>source.includes(part));
    const [end]=matches;
    if(matches.length!==1||source.split(begin).length!==2||source.split(end).length!==2||source.split(step).length!==2)
      throw Error('Unrecognized pi-ai streaming implementation');
    return {...loaded,source:source.replace(begin,begin.replace('snapshot.models','mlxScope.run(watchdog, () => snapshot.models'))
      .replace(end,end.replace('})','}))'))
      .replace(step,'await mlxScope.run(watchdog, () => watchdog.next(iterator))')+
      "\nimport {AsyncLocalStorage as MlxStorage} from 'node:async_hooks'; export const mlxScope=new MlxStorage();\n"};
  }});
  let variant;
  try {variant=await import(target)} finally {hook.deregister()}
  const scope=variant.mlxScope;
  if (!scope)throw Error('MLX request scope unavailable');
  const enhanced=variant.PiAiAdapter.prototype.streamWithSnapshot;
  const previous=globalThis.fetch;
  function stream(options,snapshot) {
    if (options.provider!=='ollamaforge-local-alt'||options.model!==MLX_KV4_MODEL)
      return original.call(this,options,snapshot);
    record({phase:'adapter'});
    return enhanced.call(this,options,snapshot);
  }
  function fetchProgress(input,init) {
    const watchdog=scope.getStore();
    const request=previous.call(this,input,init);
    const url=typeof input==='string'?input:input?.href??input?.url;
    if(!watchdog || url!=='http://127.0.0.1:3091/v1/chat/completions' ||
      (init?.method??input.method)!=='POST')return request;
    record({phase:'wire'});
    return request.then(response=>monitor(response,(phase,count)=>{
      watchdog.pulse();
      record({phase,count});
    }));
  }
  globalThis.fetch=fetchProgress;
  proto.streamWithSnapshot=stream;
  return ()=>{
    if(globalThis.fetch===fetchProgress) globalThis.fetch=previous;
    if(proto.streamWithSnapshot===stream)proto.streamWithSnapshot=original;
  };
}
