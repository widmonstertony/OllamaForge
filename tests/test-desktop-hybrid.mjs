import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { agent, editConfig, install } from '../src/codex/hybrid-startup.mjs';
import { buildCatalog, startDesktop, isLocal } from '../desktop-hybrid.mjs';
import { createHybridGateway, startHybridGateway } from '../src/codex/codex-hybrid-gateway.mjs';
import { STRATA_MODEL, startBridge } from '../src/strata/strata-codex-bridge.mjs';

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'of hybrid 用户 '));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const flash = 'swift-1.5-qwen3.8-flash-next-abliterated-sushi-2.75bpw-128k';
const mlx = 'qwen4-35b-a3b-abliterated-mlx-4bit-128k:latest';
const catalog = () => buildCatalog({ strata: true, mac: [{ slug: flash }, { slug: mlx }],
  tags: [{ name: mlx }, { name: 'qwen:latest' }, { name: 'gpt-future' }, { name: 'a:cloud' },
    { name: 'other', remote_host: 'external' }] });

test('known aliases, Mac managed routing and namespaced Ollama models cannot shadow GPT', () => {
  const { models, routes } = catalog();
  assert.deepEqual(models.map(m => m.slug), [STRATA_MODEL, flash, mlx, 'qwen', 'of-local/gpt-future']);
  assert.equal(routes[mlx].backend, 'mac');
  assert.equal(routes['of-local/gpt-future'].model, 'gpt-future');
  assert.throws(() => buildCatalog({ mac: [{ slug: 'gpt-future' }] }));
  assert.throws(() => createHybridGateway({ localTargets: { rogue: { url: 'http://localhost' } } }));
  assert.throws(() => createHybridGateway({ localModelAliases: ['a'], localTargets: { a: { url: 'https://example.net' } } }));
});

test('login binds only loopback, no catalog, inference or preloading', async t => {
  const configDir = fixture(t);
  const file = path.join(configDir, 'local.json');
  fs.writeFileSync(file, JSON.stringify({ ...catalog(), configDir, instance: 'test' }));
  const runtime = await startDesktop(file, 0);
  try {
    const { address, port } = runtime.gateway.server.address();
    assert.equal(address, '127.0.0.1');
    const health = await (await fetch('http://127.0.0.1:' + port + '/v1/health')).json();
    assert.equal(health.instance, 'test');
    assert.equal(health.requests.local + health.requests.cloud, 0);
    assert.equal(health.catalog.source, 'none');
  } finally { await runtime.close(); }
});

test('only a Strata request starts the engine, sharing one cold start', async () => {
  let starts = 0;
  const engine = http.createServer((req, res) => {
    req.resume();
    res.end(JSON.stringify({ model: STRATA_MODEL, max_context: 131072 }));
  });
  engine.listen(0, '127.0.0.1');
  await once(engine, 'listening');
  const enginePort = engine.address().port;
  await new Promise(resolve => engine.close(resolve));
  const bridge = startBridge({ port: 0, strataBase: 'http://127.0.0.1:' + enginePort,
    startOnDemand: async () => {
      starts++;
      await new Promise(resolve => setTimeout(resolve, 80));
      engine.listen(enginePort, '127.0.0.1');
      await once(engine, 'listening');
    } });
  try {
    await once(bridge, 'listening');
    const url = 'http://127.0.0.1:' + bridge.address().port;
    await (await fetch(url + '/health')).json();
    assert.equal(starts, 0);
    await Promise.all([1, 2].map(async () => {
      const r = await fetch(url + '/api/codex/v1/responses', { method: 'POST',
        body: JSON.stringify({ model: STRATA_MODEL, input: 'test' }) });
      assert.equal(r.status, 200);
      await r.json();
    }));
    assert.equal(starts, 1);
  } finally {
    bridge.closeAllConnections();
    bridge.close();
    engine.closeAllConnections();
    engine.close();
  }
});

test('cloud refresh, compressed local calls, no credentials and no cloud fallback', async t => {
  const dir = fixture(t);
  const file = path.join(dir, 'local.json');
  fs.writeFileSync(file, JSON.stringify(catalog()));
  const calls = [];
  // Real account catalogs can be unsorted, contain hidden entries, and gain
  // a new default while the gateway stays up. Local templates use negative ranks.
  const previous = { slug: 'gpt-original', priority: 10, visibility: 'list' };
  const hidden = { slug: 'gpt-hidden', priority: 80, visibility: 'hide' };
  const next = { slug: 'gpt-new', priority: 1, visibility: 'list', newField: { supported: true } };
  let cloudModels;
  const fake = http.createServer(async (req, res) => {
    if (req.url === '/official/models?client_version=test') {
      return res.end(JSON.stringify({ models: cloudModels }));
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    calls.push({ url: req.url, headers: req.headers, body: Buffer.concat(chunks) });
    res.end('ok');
  }).listen(0, '127.0.0.1');
  await once(fake, 'listening');
  const host = 'http://127.0.0.1:' + fake.address().port;
  const { routes } = catalog();
  const gateway = await startHybridGateway({ port: 0, allowTestUpstreams: true, cloudBaseUrl: host + '/official',
    localCatalogPath: file, localModelAliases: Object.keys(routes), isReservedLocal: isLocal,
    localTargets: Object.fromEntries(Object.entries(routes).map(([slug, r]) =>
      [slug, { url: host + '/' + r.backend, model: r.model }])) });
  try {
    const base = 'http://127.0.0.1:' + gateway.server.address().port + '/v1';
    for (const [models, expectedDefault, firstLocalPriority] of [
      [[previous], previous.slug, 11],
      [[hidden, previous, next], next.slug, 81],
    ]) {
      cloudModels = models;
      const list = await (await fetch(base + '/models?client_version=test')).json();
      assert.deepEqual(list.models.slice(0, models.length), models);
      const locals = list.models.slice(models.length);
      assert.deepEqual(locals.map(m => m.slug), Object.keys(routes));
      assert.deepEqual(locals.map(m => m.priority), locals.map((_, i) => firstLocalPriority + i));
      const visible = list.models.filter(m => m.visibility !== 'hide').sort((a, b) => a.priority - b.priority);
      assert.equal(visible[0].slug, expectedDefault);
    }
    assert.equal(calls.length, 0);
    async function send(model) {
      const body = zlib.zstdCompressSync(Buffer.from(JSON.stringify({ model, input: 'hello' })));
      const response = await fetch(base + '/responses', { method: 'POST', body,
        headers: { authorization: 'Bearer fake', cookie: 'test', 'chatgpt-account-id': 'fake', 'content-encoding': 'zstd' } });
      await response.text();
      return { body, status: response.status };
    }
    for (const [alias, route] of Object.entries(routes)) {
      assert.equal((await send(alias)).status, 200);
      const call = calls.at(-1);
      assert.equal(call.url, '/' + route.backend + '/responses');
      assert.equal(JSON.parse(call.body).model, route.model);
      for (const h of ['cookie', 'authorization', 'chatgpt-account-id', 'content-encoding']) assert.equal(call.headers[h], undefined);
    }
    const cloud = await send('gpt-future');
    assert.deepEqual(calls.at(-1).body, cloud.body);
    assert.equal(calls.at(-1).headers.authorization, 'Bearer fake');
    const count = calls.length;
    assert.equal((await send('of-local/gone')).status, 404);
    assert.equal(calls.length, count);
    fake.closeAllConnections();
    await new Promise(resolve => fake.close(resolve));
    assert.equal((await send(flash)).status, 502);
    assert.equal(gateway.getHealth().requests.cloud, 3);
  } finally { await gateway.close(); fake.close(); }
});

test('install is reversible and refuses conflicting user settings or an unready service', async t => {
  const configDir = fixture(t);
  const config = path.join(configDir, 'config.toml');
  const file = path.join(configDir, 'local.json');
  const original = '\uFEFFmodel = "gpt-original"\r\nmodel_provider = "openai"\r\n[plugins.test]\r\nenabled = true\r\n';
  fs.writeFileSync(config, original);
  const actions = [];
  const options = { configDir, file, catalog, register: mode => actions.push(mode),
    check: async () => {}, wait: async () => {}, enable: true };
  await assert.rejects(install({ ...options, check: () => { throw Error('busy'); } }), /busy/);
  assert.deepEqual(actions, []);
  await assert.rejects(install({ ...options, wait: () => { throw Error('not ready'); } }), /not ready/);
  assert.deepEqual(actions, ['enable', 'disable']);
  assert.equal(fs.readFileSync(config, 'utf8'), original);
  assert.equal(fs.existsSync(file), false);
  await install(options);
  await install(options);
  assert.deepEqual(actions, ['enable', 'disable', 'enable']);
  assert.match(fs.readFileSync(config, 'utf8'), /openai_base_url = "http:\/\/127.0.0.1:11439\/v1"/);
  fs.appendFileSync(config, '# kept\r\n');
  await install({ ...options, enable: false });
  assert.equal(fs.readFileSync(config, 'utf8'), original + '# kept\r\n');
  for (const line of ['model_provider = "company"', 'openai_base_url = "https://example.org"', "model_catalog_json = 'x'"]) {
    assert.throws(() => editConfig(line, true));
  }
});

test('LaunchAgent uses escaped argv and no terminal; Windows registers the GUI host at login', t => {
  const dir = fixture(t);
  const body = agent('/opt/A & B/node', dir);
  assert.match(body, /A &amp; B/);
  assert.match(body, /RunAtLoad/);
  assert.match(body, /KeepAlive/);
  assert.doesNotMatch(body, /Terminal|osascript/);
  if (process.platform === 'darwin') {
    const plist = path.join(dir, 'test.plist');
    fs.writeFileSync(plist, body);
    assert.equal(spawnSync('/usr/bin/plutil', ['-lint', plist]).status, 0);
  }
  const ps = fs.readFileSync(new URL('../windows/Hybrid-Startup.ps1', import.meta.url), 'utf8');
  for (const token of ['-AtLogOn', 'Get-OllamaForgeBackgroundAction', 'Test-OllamaForgeBackgroundTask', '-RunLevel Limited']) {
    assert.ok(ps.includes(token));
  }
});
