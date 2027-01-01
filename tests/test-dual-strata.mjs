import assert from 'node:assert/strict';
import { buildHarnessPatch, discoverConnection, resolveHarnessOptions } from '../deepseek-harness.mjs';
import { isDualStrata, strataAdmission } from '../deepseek-dual-strata.mjs';

const flash = 'http://127.0.0.1:8080/v1';
const compact = 'http://127.0.0.1:8084/v1';
const primary = 'qwen3.8-flash-next-iq3_s';
const extra = 'qwen4-35b-a3b-compact';
const settings = { baseURL: flash, model: primary, contextWindow: 131072, api: 'openai-completions',
  additionalModels: [{ baseURL: compact, model: extra, contextWindow: 131072 }] };
const options = resolveHarnessOptions({}, settings);
const health = url => ({ service: 'strata', model: url.includes(':8084') ? extra : primary,
  loaded: false, max_context: 131072, images: url.includes(':8080') });
const read = async url => url.endsWith('/models') ? { data: [] } : health(url);
const saved = await discoverConnection(options, read);
assert.ok(isDualStrata(saved));
assert.ok(!isDualStrata({ ...saved, additionalModels: [] }));
await assert.rejects(discoverConnection(options, async url => url.endsWith('8084/health')
  ? { ...health(url), max_context: 4096 } : read(url)), /Unexpected Compact/);
const patch = buildHarnessPatch(saved);
const providers = patch[0].config.providers;
assert.equal(patch[1].config.model, primary);
assert.equal(patch[1].config.provider, 'ollamaforge-local');
for (const [id, model, url, inputs] of [
  ['ollamaforge-local', primary, flash, ['text', 'image']],
  ['ollamaforge-local-alt', extra, compact, ['text']],
]) {
  assert.equal(providers[id].baseURL, url);
  assert.equal(providers[id].models[0].id, model);
  assert.equal(providers[id].models[0].contextWindow, 131072);
  assert.deepEqual(providers[id].models[0].input, inputs);
  assert.ok(patch.find(x => x.id === 'compaction-basic').config.modelPolicies.some(p => p.provider === id && p.model === model));
}
for (const id of ['ollamaforge-computer-driver', 'ollamaforge-chrome', 'ollamaforge-strata-tools'])
  assert.ok(patch.some(x => x.insert?.some(p => p.id === id)));

for (const [target, peer, model] of [[compact, flash, primary], [flash, compact, extra]]) {
  let loaded = true;
  const events = [];
  const admit = strataAdmission(async (url, opts) => {
    assert.equal(new URL(url).origin, new URL(peer).origin);
    if (url.endsWith('/health')) return Response.json({ ...health(url), loaded });
    if (url.endsWith('/metrics')) return Response.json({ live: { state: loaded ? 'idle' : 'unloaded', queued: 0 } });
    assert.equal(url, peer + '/unload?wait=0');
    assert.equal(JSON.parse(opts.body).model, model);
    loaded = false;
    events.push('released');
    return Response.json({ status: 'unloaded' });
  }, () => false);
  await admit(target, () => events.push('started'));
  assert.deepEqual(events, ['released', 'started']);
}
const refuse = () => assert.fail('Must not start or unload');
await assert.rejects(strataAdmission(refuse, () => true)(flash, refuse), /游戏/);
await assert.rejects(strataAdmission(async () => Response.json({}), () => false)(flash, refuse), /Unexpected/);
for (const live of [{ state: 'generating', queued: 0 }, { state: 'idle', queued: 1 }]) {
  const controller = new AbortController();
  const gate = strataAdmission(async url => {
    if (url.endsWith('/health')) return Response.json({ ...health(url), loaded: true });
    assert.ok(url.endsWith('/metrics'));
    controller.abort();
    return Response.json({ live });
  }, () => false);
  await assert.rejects(gate(flash, refuse, controller.signal), { name: 'AbortError' });
}
console.log('PASS: dual 128K discovery, saved settings, tools, game pause, both switches and active-task protection.');
