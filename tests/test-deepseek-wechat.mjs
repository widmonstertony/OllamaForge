// Offline by default. --contract reads only the real MCP catalog before
// switching to a mock peer. The live modes use fixed, read-only calls.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { buildLaunchPatch, RUNTIME } from '../deepseek-harness.mjs';
import { wechatTools, wantsWeChat } from '../src/harness/deepseek-wechat-mcp.mjs';

const readOnly = process.argv.includes('--live-readonly');
const contract = process.argv.includes('--contract');
const roundTrip = process.argv.includes('--model-roundtrip');
const live = process.argv.includes('--live-status') || readOnly || roundTrip;
assert.ok(!(readOnly && roundTrip));
const offline = process.argv.includes('--offline');
const ordinary = process.argv.includes('--ordinary');
assert.ok(!ordinary || (!offline && !live));
assert.ok(!(live && offline));
assert.ok(!contract || !(live || ordinary || offline));
// DSH resolves plugins relative to the patch file.
const root = fs.mkdtempSync(path.join(RUNTIME, 'test-mcp-'));
const file = name => path.join(root, name);
const prefix = 'mcp__wechat__';
const health = prefix + 'wechat_connection';
const connection = JSON.parse(fs.readFileSync(path.join(RUNTIME, 'connection.json')));
const entries = patch => patch.flatMap(row => row.insert ?? []);
const baseline = await buildLaunchPatch(connection, { wechatFile: null });
assert.equal(new Set(wechatTools).size, 25);
assert.equal(wantsWeChat({ messages:[{role:'system',content:'微信'},{role:'user',content:'read package.json'}] }),false);
assert.ok(wantsWeChat({ input:[{role:'user',content:[{type:'input_text',text:'朋友圈草稿'}]}] }));
assert.ok(wantsWeChat({ messages:[{role:'assistant',tool_calls:[{function:{name:health}}]},{role:'user',content:'再试一次'}] }));
const script = file('stdio_client.py');
fs.writeFileSync(script, '# inert path fixture');
const optIn = file('wechat-mcp.json');
fs.writeFileSync(optIn, JSON.stringify({ command: process.execPath, script }));
const patch = await buildLaunchPatch(connection, { platform: 'darwin', wechatFile: live || contract ? undefined : optIn });
const mcp = entries(patch).find(row => row.id === 'ollamaforge-wechat');
assert.ok(mcp, 'Requires the local-controls profile and an installed Harness');
assert.deepEqual(entries(patch).filter(row => row !== mcp), entries(baseline));
assert.equal(mcp.config.failOnStartupError, false);
assert.equal(mcp.config.toolLoading, 'eager');
assert.equal(mcp.config.serverName, 'wechat');
assert.equal(mcp.config.transport, 'stdio');
assert.ok(!entries(await buildLaunchPatch({ ...connection, toolProfile: undefined },
  { platform: 'darwin', wechatFile: optIn })).some(p => p.id === mcp.id));
const page = {offset:1000000,limit:1};
const probes = {
  wechat_connection: [{}, /"state"\s*:\s*"connected"/],
  wechat_status: [{}, /"live"\s*:\s*true/],
  wechat_check_test: [{}, /"testFound"\s*:\s*(true|false)/],
  wechat_official_status: [{}, /"channelCount"\s*:\s*\d+/],
  wechat_chat_list: [{...page,query:'forge-mcp-nonexistent-fixture-e7a802'}, /"chats"\s*:\s*\[\s*\]/],
  wechat_draft_list: [page, /"items"\s*:\s*\[\s*\]/],
  wechat_moments_list: [{...page,inspect:false}, /"items"\s*:\s*\[\s*\]/],
};
const samples = {
  wechat_share_ack:{shareId:'mock-share'}, wechat_chat_history:{contact:'mock-contact'},
  wechat_draft_create:{contact:'mock-contact',text:'fixture',syncNative:false},
  wechat_draft_confirm:{draftId:'mock-draft',mode:'cancel'},
  wechat_moments_edit:{text:'fixture',visibility:'private'},
  wechat_moments_confirm:{momentId:'mock-moment',action:'cancel'},
  wechat_official_configure:{channelId:'mock-channel',action:'remove'},
  wechat_official_send:{channelId:'mock-channel',dryRun:true},
  wechat_task_enqueue:{type:'share_sync',payload:{}},
  wechat_task_status:{taskId:'mock-task'}, wechat_task_cancel:{taskId:'mock-task'},
};
const requestArgs = name => readOnly ? probes[name][0] : contract ? (samples[name] ?? probes[name]?.[0] ?? {}) : {};
if (!live) {
  // Run the actual DSH MCP transport, replacing only the peer with a stub.
  const names = wechatTools.map(name => name.slice(prefix.length));
  const stub = name => ({name,description:name,inputSchema:{type:'object',properties:{}}});
  let catalog = names.map(stub);
  if (contract) {
    const require = createRequire(path.join(RUNTIME,'package.json'));
    const {Client} = require('@modelcontextprotocol/client');
    const {StdioClientTransport} = require('@modelcontextprotocol/client/stdio');
    const {scrubbedParentEnv} = require('@deepseek-ai/dsh-subprocess');
    const {command,args} = mcp.config;
    const client = new Client({name:'forge-catalog-test',version:'1.0'});
    try {
      await client.connect(new StdioClientTransport({command,args,env:scrubbedParentEnv(),stderr:'ignore'}));
      catalog = (await client.listTools()).tools;
      console.log('Catalog',client.getServerVersion().version,catalog.length);
    } finally { await client.close(); }
    assert.deepEqual(catalog.map(t=>t.name).sort(),[...names].sort());
    const ajv = new (require('ajv'))({strict:false});
    for (const t of catalog) {
      const validate = ajv.compile(t.inputSchema);
      assert.ok(validate(requestArgs(t.name)), t.name + ' ' + ajv.errorsText(validate.errors));
    }
  }
  catalog.push(stub('wechat_unknown'));
  const peer = file('peer.mjs');
  fs.writeFileSync(peer, `
    import {createInterface} from 'node:readline';
    import {isDeepStrictEqual} from 'node:util';
    const tools = ${JSON.stringify(catalog)};
    const args = ${JSON.stringify(Object.fromEntries(names.map(name=>[name,requestArgs(name)])))};
    for await (const line of createInterface({input:process.stdin})) {
      const {id,method,params} = JSON.parse(line);
      if (id == null) continue;
      const result = method === 'initialize' ? {protocolVersion:params.protocolVersion,
        capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1'}} :
        method === 'tools/list' ? {tools} : method === 'tools/call' ?
        {content:[{type:'text',text:isDeepStrictEqual(params.arguments,args[params.name]) ?
          'fixture-result-'+params.name : 'arguments-mismatch'}]} : {};
      console.log(JSON.stringify({jsonrpc:'2.0',id,result}));
    }`);
  mcp.config.command = process.execPath;
  mcp.config.args = offline ? ['-e', 'process.exit(1)'] : [peer];
}

function modelRoutes() {
  const endpoints = [connection,...(connection.additionalModels ?? [])];
  endpoints.sort((a,b) => Number(b.model === connection.defaultModel) - Number(a.model === connection.defaultModel));
  const only = process.argv.find(a=>a.startsWith('--port='))?.slice(7);
  const selected = endpoints.filter(e => /^http:\/\/127\.0\.0\.1:(3081|3091)\/v1$/.test(e.baseURL) &&
    (!only || new URL(e.baseURL).port === only));
  assert.ok(selected.length, 'No matching local inference service');
  return selected;
}

// Only send public declarations and the fixed status question to a model.
// Do not delegate any other command, even if the model emits multiple calls.
async function selectConnection(baseURL,model,schemas) {
  const r = await fetch(baseURL + '/chat/completions', {
    method:'POST', redirect:'error', headers:{'Content-Type':'application/json'},
    signal:AbortSignal.timeout(600000),
    body:JSON.stringify({model, tools:schemas, stream:true, temperature:0, max_tokens:128,
      chat_template_kwargs:{enable_thinking:false},
      messages:[{role:'user',content:'请只调用一次微信 MCP 的 wechat_connection 工具查询连接状态。不要读消息，不要调用其他工具。'}]}),
  });
  assert.ok(r.ok, model + ' HTTP ' + r.status);
  const calls = [];
  for (const line of (await r.text()).split(/\r?\n/)) {
    if (!line.startsWith('data:') || line.includes('[DONE]')) continue;
    const part = JSON.parse(line.slice(5));
    for (const c of part.choices?.[0]?.delta?.tool_calls ?? []) {
      const target = calls[c.index ?? 0] ??= {name:'',args:''};
      target.name += c.function?.name ?? '';
      target.args += c.function?.arguments ?? '';
    }
  }
  console.log(model,calls.map(c=>c.name));
  assert.deepEqual(calls.map(c=>c.name),[health]);
  assert.deepEqual(JSON.parse(calls[0].args),{});
  return calls[0].name;
}

const expected = readOnly ? Object.keys(probes).map(name=>prefix+name)
  : live ? [health] : offline || ordinary ? [] : wechatTools;
let visible = [], called = false, results = [], schemas = [];
const server = http.createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  const input = JSON.parse(body);
  const names = (input.tools ?? []).map(tool => tool.function.name);
  const send = !called && names.includes(health);
  if (names.length > visible.length) { visible = names; schemas = input.tools; }
  if (send) called = true;
  const replies = input.messages.filter(m => m.role === 'tool');
  if (replies.length > results.length) results = replies;
  let selected = expected;
  if (roundTrip && send) {
    try {
      const routes = modelRoutes();
      assert.equal(routes.length,1,'Select a single model using --port');
      const [{baseURL,model}] = routes;
      const tools = process.argv.includes('--wechat-only')
        ? input.tools.filter(t => t.function.name.startsWith(prefix)) : input.tools;
      selected = [await selectConnection(baseURL,model,tools)];
    } catch (error) {
      console.error('No connection call dispatched', error.name, error.message.slice(0,100));
      selected = [];
    }
  }
  const delta = send && selected.length ? { role: 'assistant', tool_calls: selected.map((name,index) => ({
    index, id: 'probe_' + index, type: 'function', function: { name, arguments: JSON.stringify(requestArgs(name.slice(prefix.length))) },
  })) } : { role: 'assistant', content: 'PROBE_FINISHED' };
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  for (const choice of [{delta,finish_reason:null},{delta:{},finish_reason:delta.tool_calls?'tool_calls':'stop'}]) {
    res.write('data: ' + JSON.stringify({id:'chatcmpl-test',object:'chat.completion.chunk',
      created:Math.floor(Date.now()/1000),model:input.model,choices:[{index:0,...choice}]}) + '\n\n');
  }
  res.end('data: [DONE]\n\n');
});
server.listen(0, '127.0.0.1');
await once(server,'listening');
try {
  const baseURL = 'http://127.0.0.1:' + server.address().port + '/v1';
  for (const provider of Object.values(patch.find(row => row.id === 'llm-pi-ai').config.providers))
    provider.baseURL = baseURL;
  fs.writeFileSync(file('patch.json'), JSON.stringify(patch));
  const adapter = new URL('../deepseek-inference-fetch.mjs', import.meta.url).href;
  const settings = pathToFileURL(path.join(RUNTIME,'package.json')).href;
  const preload = `import {localInferenceFetch} from ${JSON.stringify(adapter)};
    import {createRequire} from 'node:module';
    const transport=createRequire(${JSON.stringify(settings)})('undici');
    globalThis.fetch=localInferenceFetch(${JSON.stringify({baseURL})}, transport, globalThis.fetch);`;
  const child = spawn(process.execPath, ['--import','data:text/javascript,' + encodeURIComponent(preload),
    path.join(RUNTIME,'node_modules/@deepseek-ai/dsh/lib/bin.js'), 'headless',
    '--patch',file('patch.json'),'--patch',path.join(RUNTIME,'headless-guard.patch.yml'),
    '--json',ordinary ? 'Read package.json.' : 'Run the local WeChat connectivity fixture.'], {
    cwd:root, timeout:roundTrip?630000:45000, env:{PATH:process.env.PATH,HOME:live ? os.homedir() : root,
      DSH_HOME:file('home'),OLLAMAFORGE_LOCAL_DSH_KEY:'fixture'},
  });
  let errors = '';
  child.stdout.resume();
  child.stderr.on('data',chunk => errors += chunk);
  const [code] = await once(child,'close');
  if (code !== 0 && !live) console.error(errors.slice(0,1100));
  console.log({code, visible:visible.length, wechat:visible.filter(n=>n.startsWith(prefix)).length,
    replies:results.length, mode:roundTrip?'local model to real MCP':readOnly?'live read-only':contract?'real schemas, mock peer':live?'connection only':offline?'offline':ordinary?'ordinary':'mock'});
  assert.equal(code,0);
  assert.deepEqual(visible.filter(n=>n.startsWith(prefix)).sort(),offline || ordinary ? [] : [...wechatTools].sort());
  assert.ok(visible.includes('read') && visible.includes('bash'));
  assert.equal(results.length,expected.length);
  for (const [index,tool] of expected.entries()) {
    const result = results.find(r=>r.tool_call_id === 'probe_' + index);
    assert.ok(result,tool);
    const text = typeof result.content === 'string' ? result.content : result.content.map(p=>p.text).join('');
    const raw = tool.slice(prefix.length);
    const matched = (readOnly || roundTrip) ? probes[raw][1].test(text) :
      text.includes(live ? 'serviceEnabled' : 'fixture-result-' + raw);
    if (readOnly || roundTrip) console.log(raw, matched ? 'PASS' : 'unexpected response');
    assert.ok(matched,tool);
  }
  // Collect only the model's choice. Never run a model-generated command.
  if (live && process.argv.includes('--local-models')) {
    const selected = modelRoutes();
    const scoped = schemas.filter(t => t.function.name.startsWith(prefix));
    console.log('Declaration bytes', { full:Buffer.byteLength(JSON.stringify(schemas)), wechat:Buffer.byteLength(JSON.stringify(scoped)) });
    if (process.argv.includes('--wechat-only')) schemas = scoped;
    for (const {baseURL,model} of selected) {
      console.log('Checking',model);
      try {
        await selectConnection(baseURL,model,schemas);
      } catch (error) {
        console.error(model,error.name,error.message.slice(0,100));
        process.exitCode = 1;
      }
    }
  }
} finally {
  server.close();
  fs.rmSync(root,{recursive:true,force:true});
}
