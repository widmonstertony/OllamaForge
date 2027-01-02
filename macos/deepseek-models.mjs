import {setTimeout as sleep} from 'node:timers/promises';
import {withModelSlot} from '../src/harness/model-slot.mjs';

// The two OllamaForge adapters publish the real model IDs and capacities.
// Port numbers alone never identify a worker. Custom endpoints remain opt-in.
const services = new Map([
  ['http://127.0.0.1:3081/v1', 'ollamaforge-qwen4'],
  ['http://127.0.0.1:3091/v1', 'ollamaforge-mlx-kv4'],
]);

export async function readLocal(url, signal) {
  const timeout = AbortSignal.timeout(3000);
  const res = await fetch(url, {redirect:'error', signal:signal ? AbortSignal.any([timeout, signal]) : timeout});
  if (!res.ok) throw Error('本机模型服务返回 HTTP ' + res.status);
  return res.json();
}

function validate(info, endpoint) {
  if (info?.service !== services.get(endpoint) || typeof info.model !== 'string' || !info.model.trim()
    || !Number.isSafeInteger(info.context_window) || info.context_window < 4096
    || typeof info.busy !== 'boolean' || typeof info.worker_loaded !== 'boolean')
    throw Error('模型端口与 OllamaForge 服务不匹配　' + endpoint);
  return info;
}

export async function discoverMacModels(read = readLocal) {
  const found = await Promise.all([...services.keys()].map(async baseURL => {
    let info;
    try { info = await read(new URL('/health', baseURL).href); }
    catch (err) { if (err.cause?.code === 'ECONNREFUSED') return null; throw err; }
    validate(info, baseURL);
    const listing = await read(baseURL + '/models');
    if (!listing.data?.some(m => m.id === info.model)) throw Error('模型清单与服务状态不符　' + baseURL);
    return {baseURL, model:info.model, contextWindow:info.context_window};
  }));
  const [first, extra] = found.filter(Boolean);
  if (!first) return null; // Fall back to the existing Ollama discovery.
  if (extra?.model === first.model) throw Error('两个本地模型名称重复');
  return {'base-url': first.baseURL, model:first.model, context:first.contextWindow, api:'openai-completions',
    ...(extra ? {'extra-base-url':extra.baseURL, 'extra-model':extra.model, 'extra-context':extra.contextWindow} : {})};
}

export function macAdmission(config, read = readLocal, slot = 39081, allowSingle = false) {
  const models = [config, ...(config.additionalModels ?? [])];
  if ((!allowSingle && models.length === 1) || models.length < 1 || models.length > 2 || new Set(models.map(m => m.baseURL)).size !== models.length
      || !models.every(m => services.has(m.baseURL) && m.model && Number.isSafeInteger(m.contextWindow))) return null;
  return async (target, start, signal) => {
    if (!services.has(target)) return start();
    return withModelSlot(slot, async () => {
      const until = Date.now() + 540000;
      for (;;) {
        signal?.throwIfAborted();
        const statuses = await Promise.all(models.map(async model => {
          const url = model.baseURL;
          let info;
          try { info = await read(new URL('/health', url).href, signal); }
          catch (err) {
            if (url !== target && err.cause?.code === 'ECONNREFUSED') return null;
            throw err;
          }
          if (validate(info, url).model !== model.model || info.context_window < model.contextWindow)
            throw Error('本机模型或上下文已变化　请重新连接 DeepSeek');
          return info;
        }));
        // Do not wait for an idle resident peer to disappear. The adapters
        // release their shared RAM lock when they see the incoming request.
        if (!statuses.some(item => item?.busy)) break;
        if (Date.now() >= until) throw Error('另一项推理仍在运行　已保留原任务');
        await sleep(350, undefined, {signal});
      }
      signal?.throwIfAborted();
      return start();
    }, signal);
  };
}
