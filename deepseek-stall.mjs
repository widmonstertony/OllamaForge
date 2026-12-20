import { setTimeout as delay } from 'node:timers/promises';
import { AsyncLocalStorage } from 'node:async_hooks';

// The preload and the Web plugin share one module in the Harness process.
// Only the HTTP request created by this model stream gets its cancellation signal.
const requests = new AsyncLocalStorage();
export const STALL_CODE = 'OLLAMAFORGE_STALL';
export const ROUTER_CODE = 'OLLAMAFORGE_ROUTER_RECOVERED';
export const BACKSTOP_MS = 60 * 60_000;

export function stallPolicy(tokens, kv4) {
  return {
    firstMs: (kv4 ? 40 : Number.isFinite(tokens) && tokens < 32_768 ? 10 : 20) * 60_000,
    idleMs: 180_000,
    graceMs: 30_000,
  };
}

export function webTimeoutPatch(providers) {
  return { id: 'llm-pi-ai', config: { providers: Object.fromEntries(Object.entries(providers).map(([id, profile]) => {
    const codes = profile.retryPolicy.retryableCodes ?? ['EMPTY_RESPONSE', 'RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT'];
    return [id, { ...profile, timeoutMs: BACKSTOP_MS, streamIdleTimeoutMs: BACKSTOP_MS,
      retryPolicy: { ...profile.retryPolicy, retryableCodes: [...codes, STALL_CODE, ROUTER_CODE] } }];
  })) } };
}

export function createMonitor(policy, signal) {
  const controller = new AbortController();
  let queueTimer, unavailable;
  let progress = 0;
  let timer, decoding = false, stopped = false;
  const counts = new Map();
  function stop() {
    stopped = true;
    clearTimeout(queueTimer);
    clearTimeout(timer);
    signal.removeEventListener('abort', stop);
  }
  function reset() {
    if (stopped || signal.aborted || controller.signal.aborted) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      // Recheck after a separate grace period, including after a sleeping Mac
      // wakes and network callbacks have not yet had a chance to run.
      timer = setTimeout(() => {
        if (!stopped && !signal.aborted) controller.abort(new Error('Local inference stalled'));
      }, policy.graceMs).unref();
    }, decoding ? policy.idleMs : policy.firstMs).unref();
  }
  signal.addEventListener('abort', stop, { once: true });
  return {
    signal: controller.signal, stop,
    start(queued) {
      reset();
      if (!queued) return;
      // The router can hang after the first token. Probe for the entire
      // request. Healthy slow models and queued requests keep their budgets.
      const interval = policy.probeMs ?? 15_000;
      let wasQueued = false, misses = 0, seen = progress;
      const inactive = () => stopped || signal.aborted || controller.signal.aborted;
      const check = async () => {
        if (inactive()) return;
        try {
          const waiting = await queued();
          if (inactive()) return;
          misses = 0;
          if (!decoding && (waiting || wasQueued)) reset();
          wasQueued = waiting;
        } catch {
          if (inactive()) return;
          misses = progress === seen ? misses + 1 : 0;
          if (misses >= 3) {
            unavailable = queued;
            controller.abort(Error('Local router unavailable'));
            return;
          }
        }
        seen = progress;
        queueTimer = setTimeout(check, interval).unref();
      };
      clearTimeout(queueTimer);
      queueTimer = setTimeout(check, interval).unref();
    },
    get routerLost() { return Boolean(unavailable); },
    async waitForRouter() {
      if (!unavailable) return true;
      const deadline = Date.now() + (policy.reconnectMs ?? 120_000);
      while (Date.now() < deadline) {
        signal.throwIfAborted();
        try { await unavailable(); return true; }
        catch { await delay(policy.recheckMs ?? 2500, undefined, { signal }); }
      }
      return false;
    },
    chunk(chunk) {
      const text = chunk.type === 'tool-call-delta' ? chunk.argumentsDelta
        : ['text-delta', 'reasoning-delta'].includes(chunk.type) ? chunk.text : undefined;
      if (typeof text === 'string' && text.length > 0) {
        progress++;
        decoding = true;
        reset();
      }
    },
    count(stage, value) {
      if (!Number.isSafeInteger(value) || value <= (counts.get(stage) ?? 0)) return;
      progress++;
      counts.set(stage, value);
      if (stage === 'generated') decoding = true;
      reset();
    },
  };
}

// Observe bounded SSE lines without changing the bytes seen by the adapter.
// Comments like ": ping", empty deltas and repeated counters are not progress.
function observeProgress(response, monitor) {
  if (!response.body || !response.headers.get('content-type')?.includes('text/event-stream')) return response;
  const decoder = new TextDecoder();
  let partial = '';
  const body = response.body.pipeThrough(new TransformStream({
    transform(bytes, sink) {
      const lines = (partial + decoder.decode(bytes, { stream: true })).split('\n');
      partial = lines.pop();
      if (partial.length > 4096) partial = '...';
      for (const line of lines) {
        const progress = /^:\s*(generated|prefill|processed)\s*:?\s*(\d+)\b/i.exec(line);
        if (progress) monitor.count(progress[1].toLowerCase(), Number(progress[2]));
        if (line.startsWith('data:') && line.length <= 4096 && line.includes('"prompt_progress"')) {
          try { monitor.count('prefill', JSON.parse(line.slice(5)).prompt_progress?.processed); }
          catch { /* The adapter is responsible for malformed frames. */ }
        }
      }
      sink.enqueue(bytes);
    },
  }));
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}

export function monitoredFetch(fetch, input, options, dispatcher, queued) {
  const monitor = requests.getStore();
  if (!monitor) return fetch(input, options);
  const signal = options.signal ? AbortSignal.any([options.signal, monitor.signal]) : monitor.signal;
  monitor.start(queued);
  return fetch(input, { ...options, dispatcher, signal }).then(response => observeProgress(response, monitor));
}

// Finish the failed attempt via the native Agent loop. It discards partial
// tokens/tool arguments and retries the current step, without replaying a turn.
export async function* monitoredStream(next, signal, policy, retry) {
  const monitor = createMonitor(policy, signal);
  let iterator;
  try {
    iterator = requests.run(monitor, () => next()[Symbol.asyncIterator]());
    while (true) {
      const item = await requests.run(monitor, () => iterator.next());
      signal.throwIfAborted();
      if (monitor.signal.aborted) break;
      if (item.done) return;
      monitor.chunk(item.value);
      yield item.value;
    }
  } catch (error) {
    signal.throwIfAborted();
    if (!monitor.signal.aborted) throw error;
  } finally {
    monitor.stop();
    await iterator?.return?.();
  }
  signal.throwIfAborted();
  // Release the dead HTTP connection before waiting. The independent
  // supervisor never replaces a router with live client connections.
  const ready = await monitor.waitForRouter();
  signal.throwIfAborted();
  const again = ready && retry();
  yield { type: 'finish', reason: { kind: 'error', failure: {
    code: again ? (monitor.routerLost ? ROUTER_CODE : STALL_CODE) : 'OLLAMAFORGE_STALL_STOPPED',
    message: !ready ? '本地路由未恢复，已保留会话，未继续提交请求。'
      : again && monitor.routerLost ? '本地路由已恢复，将重试当前推理步骤。'
      : again ? '本地模型长时间没有进展，将重试当前推理步骤。' : '本地模型长时间没有进展，已停止自动重试，保留当前会话。',
  } } };
}
