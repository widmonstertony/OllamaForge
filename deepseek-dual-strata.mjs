import fs from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

const flash = 'http://127.0.0.1:8080/v1';
const compact = 'http://127.0.0.1:8084/v1';
const models = new Map([[flash, 'qwen3.8-flash-next-iq3_s'], [compact, 'qwen4-35b-a3b-compact']]);

export function isDualStrata(config) {
  const extra = config.additionalModels?.[0];
  return config.baseURL === flash && config.model === models.get(flash)
    && config.contextWindow === 131072 && config.additionalModels?.length === 1
    && extra.baseURL === compact && extra.model === models.get(compact) && extra.contextWindow === 131072;
}

function gamePaused() {
  const lease = fs.statSync(new URL('./.runtime/strata-game.pause', import.meta.url), { throwIfNoEntry: false });
  return lease && Date.now() - lease.mtimeMs < 30000;
}

// Serialize admission up to response headers. Strata owns the queue and
// checks for active work again under its own lock on wait=0 unload.
export function strataAdmission(request, paused = gamePaused) {
  let tail = Promise.resolve();
  return async (target, start, signal) => {
    if (!models.has(target)) return start();
    const peer = target === compact ? flash : compact;
    const previous = tail;
    let release;
    tail = new Promise(resolve => { release = resolve; });
    const json = async (route, options = {}) => {
      const timeout = AbortSignal.timeout(30000);
      const response = await request(new URL(route, peer).href, {
        redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout, ...options,
      });
      if (!response.ok) throw Error('Strata ' + route + ' HTTP ' + response.status);
      return response.json();
    };
    try {
      await previous;
      const until = Date.now() + 540000;
      while (true) {
        signal?.throwIfAborted();
        if (paused()) throw Error('游戏运行期间已暂停本地模型。');
        if (Date.now() >= until) throw Error('另一个本地模型仍在处理中，请稍后重试。');
        let health;
        try { health = await json('/health'); }
        catch (error) {
          if (error.cause?.code === 'ECONNREFUSED') break;
          throw error;
        }
        if (health.service !== 'strata' || health.model !== models.get(peer) || health.max_context !== 131072)
          throw Error('Unexpected Strata peer. No model was unloaded.');
        const { live } = await json('/metrics');
        if (live?.queued === 0 && ['unloaded', 'idle'].includes(live.state)) {
          if (health.loaded === false && live.state === 'unloaded') break;
          if (health.loaded === true) {
            await json('/v1/unload?wait=0', { method: 'POST', headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ model: health.model }) });
          } else if (health.loaded === false) break;
        }
        await delay(400, undefined, { signal });
      }
      signal?.throwIfAborted();
      return await start();
    } finally { release(); }
  };
}
