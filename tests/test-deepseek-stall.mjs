import assert from 'node:assert/strict';
import { mock } from 'node:test';
import { BACKSTOP_MS, createMonitor, monitoredStream, stallPolicy, STALL_CODE, ROUTER_CODE, webTimeoutPatch } from '../src/harness/deepseek-stall.mjs';
import { localInferenceFetch } from '../deepseek-inference-fetch.mjs';

const policy = stallPolicy(32_767, false);
assert.deepEqual(policy, { firstMs: 600_000, idleMs: 180_000, graceMs: 30_000 });
assert.equal(stallPolicy(32_768, false).firstMs, 1_200_000);
assert.equal(stallPolicy(undefined, false).firstMs, 1_200_000);
assert.equal(stallPolicy(131072, true).firstMs, 2_400_000);
const providers = { local: { retryPolicy: { maxRetries: 1 } },
  slow: { retryPolicy: { maxRetries: 1, retryableCodes: ['RATE_LIMIT'] } } };
const patch = webTimeoutPatch(providers).config.providers;
assert.equal(patch.local.streamIdleTimeoutMs, BACKSTOP_MS);
assert.equal(patch.local.retryPolicy.maxRetries, 1);
assert.ok(patch.local.retryPolicy.retryableCodes.includes(STALL_CODE));
assert.deepEqual(patch.slow.retryPolicy.retryableCodes, ['RATE_LIMIT', STALL_CODE, ROUTER_CODE]);
assert.equal(providers.local.retryPolicy.retryableCodes, undefined);

mock.timers.enable({ apis: ['setTimeout'] });
const tick = ms => mock.timers.tick(ms);
try {
  const parent = new AbortController();
  const queued = createMonitor(policy, parent.signal);
  let waiting = true;
  queued.start(async () => waiting);
  for (let i = 0; i < 45; ++i) {
    tick(15_000);
    await new Promise(resolve => setImmediate(resolve));
  }
  assert(!queued.signal.aborted, 'A request waiting behind another local task cannot expire.');
  waiting = false;
  tick(15_000);
  await new Promise(resolve => setImmediate(resolve));
  tick(600_000);
  tick(30_000);
  assert(queued.signal.aborted, 'After admission, normal deadlines apply.');
  queued.stop();
  const manual = new AbortController();
  const offline = createMonitor(policy, manual.signal);
  offline.start(async () => { throw Error('no response'); });
  const checkProbe = async () => { tick(15_000); await new Promise(resolve => setImmediate(resolve)); };
  for (let n = 0; n < 5; n++) {
    offline.chunk({ type: 'reasoning-delta', text: 'thinking' });
    await checkProbe();
    assert(!offline.signal.aborted, 'Active inference overrides failed health checks.');
  }
  await checkProbe();
  await checkProbe();
  assert(!offline.signal.aborted);
  await checkProbe();
  assert(offline.routerLost && offline.signal.aborted);
  offline.stop();
  const reconnect = offline.waitForRouter();
  manual.abort();
  await assert.rejects(reconnect, { name: 'AbortError' });
  const monitor = createMonitor(policy, parent.signal);
  monitor.start();
  tick(600_000);
  tick(29_999);
  monitor.count('prefill', 100);
  tick(599_999);
  assert(!monitor.signal.aborted, 'Prefill during grace preserves the full first-token budget.');
  for (const chunk of [
    { type: 'reasoning-delta', text: 'reasoning' },
    { type: 'tool-call-delta', argumentsDelta: '{"path":' },
    { type: 'text-delta', text: 'answer' },
  ]) {
    monitor.chunk(chunk);
    tick(180_000);
    tick(29_999);
    assert(!monitor.signal.aborted);
  }
  monitor.chunk({ type: 'text-delta', text: '' });
  monitor.chunk({ type: 'tool-call-delta', argumentsDelta: '' });
  monitor.count('prefill', 100);
  tick(1);
  assert(monitor.signal.aborted);
  assert(!parent.signal.aborted);
  monitor.stop();

  // Exercise the actual local fetch shim, including fragmented SSE, the
  // Responses route and independent abort signals for concurrent streams.
  const baseURL = 'http://127.0.0.1:12345/v1';
  const wire = new Map();
  const fetch = localInferenceFetch({ baseURL }, {
    Agent: class {},
    fetch: async (url, { signal }) => new Response(new ReadableStream({
      start(sink) {
        signal.addEventListener('abort', () => sink.error(signal.reason), { once: true });
        wire.set(url, { signal, sink });
      },
    }), { headers: { 'Content-Type': 'text/event-stream' } }),
  }, () => assert.fail('Expected local transport'));
  function attempt(route, allowRetry) {
    const url = baseURL + route;
    const turn = new AbortController();
    let retries = 0;
    const stream = monitoredStream(async function* () {
      const response = await fetch(url, { method: 'POST', signal: turn.signal });
      for await (const bytes of response.body) yield { type: 'wire', text: new TextDecoder().decode(bytes) };
    }, turn.signal, policy, () => { retries++; return allowRetry; });
    let result = stream.next();
    const { signal, sink } = wire.get(url);
    return {
      signal, turn, get retries() { return retries; }, get result() { return result; },
      async send(text) {
        sink.enqueue(new TextEncoder().encode(text));
        assert.deepEqual((await result).value, { type: 'wire', text });
        result = stream.next();
      },
      async finish() { sink.close(); assert((await result).done); },
    };
  }
  const stalled = attempt('/responses', true);
  const slow = attempt('/chat/completions', false);
  tick(599_999);
  await slow.send(': prefi');
  await slow.send('ll 128 tokens\n\n');
  tick(1);
  await stalled.send(': ping\n\n');
  tick(30_000);
  assert.equal((await stalled.result).value.reason.failure.code, STALL_CODE);
  assert.equal(stalled.retries, 1);
  assert(stalled.signal.aborted && !stalled.turn.signal.aborted);
  assert(!slow.signal.aborted);
  tick(560_000);
  await slow.send('data: {"prompt_progress":{"processed":256}}\n\n');
  tick(599_999);
  await slow.send(': generated 4 tokens\n\n');
  tick(180_000);
  await slow.send(': generated 4 tokens\n\n: generated 2 tokens\n\n');
  tick(30_000);
  assert.equal((await slow.result).value.reason.failure.code, 'OLLAMAFORGE_STALL_STOPPED');

  const cancelled = attempt('/responses', true);
  tick(600_000);
  cancelled.turn.abort();
  tick(30_000);
  await assert.rejects(cancelled.result, { name: 'AbortError' });
  assert.equal(cancelled.retries, 0);
  const finished = attempt('/responses', true);
  await finished.finish();
  tick(600_000);
  tick(30_000);
  assert(!finished.signal.aborted);
  assert.equal(finished.retries, 0);
} finally {
  mock.timers.reset();
}
console.log('PASS: Local stall deadlines, progress, request isolation, retry limits and cancellation.');
