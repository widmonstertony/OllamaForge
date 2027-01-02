// Optional foreground Hermes session. Reuse only the local model descriptors,
// never a Harness credential, history, or the user's existing Hermes home.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {randomBytes} from 'node:crypto';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {fileURLToPath} from 'node:url';
import {router} from '../hermes/strata.mjs';
import {macAdmission} from './deepseek-models.mjs';
import {ROOT,RUNTIME,validateLocalURL} from '../deepseek-harness.mjs';

export function localHermes(connection,key) {
  const items = [connection,...(connection.additionalModels??[])];
  const models = new Map(items.map(item=>[item.model,validateLocalURL(item.baseURL??connection.baseURL)]));
  if (models.size !== items.length || items.some(item=>!Number.isSafeInteger(item.contextWindow)))
    throw Error('请核对模型列表');
  const admission = macAdmission(connection,undefined,39081,true);
  if (!admission && ![...models.values()].every(url=>url==='http://127.0.0.1:11434/v1'))
    throw Error('需要已配置的 MLX 服务或本地 Ollama');
  return router({key,models,owner:'mac',context:id=>items.find(item=>item.model===id).contextWindow,
    paused:()=>false,ready:async()=>{},admission:admission??((_url,start)=>start())});
}

async function main() {
  const connection=JSON.parse(fs.readFileSync(path.join(RUNTIME,'connection.json')));
  const home=path.join(ROOT,'.runtime','hermes-mac');
  fs.mkdirSync(home,{recursive:true,mode:0o700});
  const key=randomBytes(32).toString('hex');
  const server=localHermes(connection,key);
  server.listen(8096,'127.0.0.1');
  await once(server,'listening');
  try {
    const items=[connection,...(connection.additionalModels??[])];
    const context_length=Math.min(...items.map(item=>item.contextWindow));
    const config={providers:{forge:{api:'http://127.0.0.1:8096/v1',transport:'openai_chat',
      key_env:'OLLAMAFORGE_HERMES_KEY',discover_models:false,models:items.map(item=>item.model),context_length}},
      model:{default:connection.defaultModel??connection.model,provider:'custom:forge',context_length,api_mode:'chat_completions'},
      display:{language:'zh'},terminal:{backend:'local',cwd:connection.workspace}};
    const file=path.join(home,'config.yaml');
    if(!fs.existsSync(file))fs.writeFileSync(file,JSON.stringify(config,null,2),{flag:'wx',mode:0o600});
    const bin=path.join(os.homedir(),'.local','bin','hermes');
    const child=spawn(fs.existsSync(bin)?bin:'hermes',process.argv.slice(2),{
      stdio:'inherit',cwd:connection.workspace,env:{...process.env,HERMES_HOME:home,OLLAMAFORGE_HERMES_KEY:key}});
    const [code]=await once(child,'exit');
    process.exitCode=code??1;
  } finally { server.close(); server.closeAllConnections(); }
}

if (process.argv[1] && fs.realpathSync(process.argv[1])===fileURLToPath(import.meta.url))
  main().catch(error=>{ console.error(error.message); process.exitCode=1; });
