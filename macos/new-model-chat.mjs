import { execFileSync } from 'node:child_process';
import path from 'node:path';
import flash from './flash-next.json' with { type: 'json' };
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { connectCodex } from '../src/codex/codex-app-server.mjs';

const executable = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex';
const choices = new Map([
  ['flash', { model: flash.selector.id, provider: 'ollamaforge_local', title: flash.selector.name }],
  ['qwen4', { model: 'qwen4-35b-a3b-abliterated-mlx-4bit-128k:latest', provider: 'ollamaforge_local', title: '本地 Qwen4 35B · MLX INT4 + MTP · 128K' }],
  ['astra', { model: 'gpt-6.3-astra', provider: 'openai', title: 'GPT-6.3 Astra' }],
  ['qwen', { model: 'qwen4-35b-a3b-4bit-abliterated', provider: 'ollamaforge_qwen', title: '本地千问 35B · 128K' }],
]);

async function verifyRoute(client, choice, cwd) {
  const { config } = await client.request('config/read', { cwd, includeLayers: false });
  if (choice.provider === 'openai') {
    if (config.openai_base_url || process.env.OPENAI_BASE_URL) {
      throw new Error('检测到自定义 OpenAI 地址，已停止创建云端对话。');
    }
  } else {
    const local = config.model_providers?.[choice.provider];
    const sushi = choice.provider === 'ollamaforge_local';
    const endpoint = sushi ? 'http://127.0.0.1:11441/v1' : 'http://127.0.0.1:3081/v1';
    const catalog = sushi ? 'http://127.0.0.1:11440/models' : 'http://127.0.0.1:3081/codex/models';
    if (local?.base_url !== endpoint || local.model_catalog_url !== catalog ||
        local.requires_openai_auth || local.env_key || local.auth || local.gateway_oauth) {
      throw new Error('请检查千问提供商是否仍指向 ' + endpoint);
    }
  }
  let cursor = null;
  do {
    const page = await client.request('model/list', {
      modelProvider: choice.provider, includeHidden: false, limit: 100, cursor,
    });
    if (page.data.some(entry => entry.id === choice.model)) return;
    cursor = page.nextCursor;
  } while (cursor);
  throw new Error(`${choice.title} 当前未列在所选提供商的模型目录中。`);
}

function verifyThread(thread, choice, cwd) {
  if (thread?.modelProvider !== choice.provider || thread.model !== choice.model || thread.cwd !== cwd) {
    throw new Error('对话的模型、提供商或项目路径不匹配，已停止打开。');
  }
}

// Provider identity belongs to the thread. A new, empty chat keeps prior history
// with its original provider. No prompt or API credential is handled here.
export async function newModelChat(key, cwd = process.cwd()) {
  const choice = choices.get(key);
  if (!choice) throw new Error('请选择 astra、qwen、qwen4 或 flash。');
  const options = { executable, experimentalApi: true, timeoutMs: 30000 };
  const client = await connectCodex(options);
  let threadId;
  try {
    await verifyRoute(client, choice, cwd);
    const local = choice.provider !== 'openai';
    const result = await client.request('thread/start', {
      cwd, model: choice.model, modelProvider: choice.provider,
      allowProviderModelFallback: false, ephemeral: false,
      ...(local ? { config: { model_reasoning_effort: 'none' } } : {}),
    });
    verifyThread(result, choice, cwd);
    threadId = result.thread.id;
    if (!/^[0-9a-f-]{36}$/i.test(threadId)) throw new Error('对话 ID 无效。');
    // An unnamed empty thread is transient. Persist its title, then its model
    // selection so a desktop resume does not substitute the global default.
    await client.request('thread/name/set', { threadId, name: choice.title });
    await client.request('thread/settings/update', {
      threadId, model: choice.model, ...(local ? { effort: 'none' } : {}),
    });
    const deadline = Date.now() + 5000;
    while (true) {
      const { thread } = await client.request('thread/read', { threadId, includeTurns: false });
      if (thread.model === choice.model && (!local || thread.reasoningEffort === 'none')) break;
      if (Date.now() >= deadline) throw new Error('Codex 尚未确认模型设置。');
      await delay(100);
    }
  } finally {
    await client.close();
  }
  const verifier = await connectCodex(options);
  try {
    const { thread } = await verifier.request('thread/read', { threadId, includeTurns: false });
    verifyThread(thread, choice, cwd);
  } finally {
    await verifier.close();
  }
  return threadId;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const id = await newModelChat(process.argv[2]);
    execFileSync('/usr/bin/open', ['-b', 'com.openai.codex', 'codex://threads/' + id]);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
