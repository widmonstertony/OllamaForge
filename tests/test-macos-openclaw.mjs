import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { isolatedEnv } from '../src/openclaw/macos-install.mjs';
import { createProfile, savedModel, selectModel, validatePort, channelStatus, channelPresent, channels, privateQQ } from '../src/openclaw/macos-profile.mjs';

const home = path.join(os.tmpdir(),'example home');
const previous = {agents:{defaults:{model:{primary:'private/local-35b'}}},
  models:{providers:{private:{api:'openai-completions',apiKey:'secret',headers:{private:'secret'},
    baseUrl:'http://localhost:3081/v1/',models:[{id:'local-35b',contextWindow:131072,maxTokens:8192,input:['text','image']}]}}},
  gateway:{auth:{token:'secret'}},channels:{qqbot:{appId:'secret'},'openclaw-weixin':{enabled:true}}};
const read = async url=>{
  assert.equal(url,'http://127.0.0.1:3081/v1/models');
  return {data:[{id:'local-35b'},{id:'second'}]};
};
const model = await selectModel(previous,{},read);
const config = createProfile(model,home,19789);
assert.deepEqual(savedModel(config),model);
assert.equal(model.context,131072);
assert.equal(model.vision,true);
assert.equal(JSON.stringify(config).includes('secret'),false);
assert.notEqual(config.gateway.auth.token,createProfile(model,home,19789).gateway.auth.token);
assert.deepEqual(config.channels,{});
assert.equal(config.gateway.bind,'loopback');
assert.deepEqual(config.agents.defaults.model.fallbacks,[]);
assert.equal(config.cron.enabled,false);
assert.equal(config.browser.enabled,false);
assert.ok(config.tools.deny.includes('group:runtime'));
assert.ok(!('heartbeat' in config.agents.defaults));
const env=isolatedEnv(home,19789);
assert.equal(env.OPENCLAW_CONFIG_PATH,path.join(home,'state','openclaw.json'));
assert.equal(env.OPENCLAW_GATEWAY_PORT,'19789');
assert.equal(env.OPENCLAW_GATEWAY_TOKEN,undefined);
assert.equal(env.HOME,home);
assert.equal(env.OPENAI_API_KEY,undefined);
for(const port of [NaN,500,18789,18800,65536]) assert.throws(()=>validatePort(port));
assert.equal(validatePort(19789),19789);
for(const base of ['https://example.com/v1','http://127.0.0.1:8080/private','http://a@localhost:8080/v1']) {
  await assert.rejects(selectModel(previous,{base},read),/仅支持本机/);
}
await assert.rejects(selectModel({}, {base:model.baseUrl},read),/多个选项/);
await assert.rejects(selectModel({}, {},async()=>({data:[{id:'remote:cloud'}]})),/模型不可用/);
await assert.rejects(selectModel(previous,{context:'8'},read),/上下文/);
assert.ok(channelPresent(previous,channels.qq));
assert.ok(channelPresent(previous,channels.wechat));
assert.equal(channelPresent(config,channels.qq),false);
assert.equal(channelStatus(previous,{channels:{qqbot:{connected:true},'openclaw-weixin':{running:true}}}),'QQ 已连接 · 微信 ClawBot 运行中');
assert.doesNotMatch(channelStatus(previous,{}),/已连接|运行中|secret/);
const account={appId:'x',allowFrom:['owner'],groupPolicy:'open'};
const restricted=privateQQ({...account,accounts:{other:account}});
assert.equal(restricted.accounts.other.groupPolicy,'disabled');
assert.equal(restricted.groupPolicy,'disabled');
assert.equal(restricted.dmPolicy,'allowlist');
assert.deepEqual(restricted.allowFrom,['owner']);
assert.equal(account.groupPolicy,'open');
assert.deepEqual(privateQQ(restricted),restricted);
for(const allowFrom of [[],['*'],undefined,['qqbot:*']]) assert.throws(()=>privateQQ({allowFrom}));
console.log('PASS: macOS OpenClaw profile isolation, local-only selection and channel controls.');
