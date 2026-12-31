import path from 'node:path';
import { randomBytes } from 'node:crypto';

const local = (base) => {
  const u = new URL(base);
  if (u.protocol !== 'http:' || !['127.0.0.1','localhost'].includes(u.hostname) ||
      !u.port || u.username || u.password || u.search || u.hash || !/^\/v1\/?$/.test(u.pathname))
    throw Error('仅支持本机 http://127.0.0.1:端口/v1 模型服务。');
  return 'http://127.0.0.1:' + u.port + '/v1';
};

export function savedModel(source) {
  const primary = source?.agents?.defaults?.model;
  const id = typeof primary === 'string' ? primary : primary?.primary;
  if (!id || typeof id !== 'string') return;
  const slash = id.indexOf('/');
  if (slash < 1) return;
  const provider = source.models?.providers?.[id.slice(0, slash)];
  if (provider?.api !== 'openai-completions') return;
  const m = provider.models?.find(m => m.id === id.slice(slash+1));
  if (!m) return;
  let baseUrl;
  try { baseUrl = local(provider.baseUrl); } catch { return; }
  // Do not copy provider headers, apiKey, agents, tools or channel config.
  return {baseUrl, id:m.id, context:m.contextWindow ?? m.contextTokens,
    maxTokens:m.maxTokens, vision:m.input?.includes('image') === true, reasoning:m.reasoning === true};
}

async function get(url) {
  const response = await fetch(url, {redirect:'error', signal:AbortSignal.timeout(5000)});
  if (!response.ok) throw Error('模型服务 HTTP ' + response.status);
  return response.json();
}
export async function selectModel(source, options = {}, read = get) {
  const saved = savedModel(source);
  const baseUrl = local(options.base ?? saved?.baseUrl ?? 'http://127.0.0.1:11434/v1');
  const same = baseUrl === saved?.baseUrl;
  const requested = options.model ?? (same ? saved.id : undefined);
  let models;
  try { models = await read(baseUrl + '/models'); }
  catch { throw Error('无法读取 ' + baseUrl + '/models，请先启动本地推理服务。'); }
  const ids = (models.data ?? []).map(m=>m.id).filter(id=>typeof id === 'string' && !/[-:]cloud($|[-:])/i.test(id));
  const id = requested ?? (ids.length === 1 ? ids[0] : undefined);
  if (!id || !ids.includes(id) || !/^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,199}$/.test(id))
    throw Error('模型不可用或有多个选项。请用 --model 指定已安装的本地模型。');
  const prior = same && id === saved.id ? saved : {};
  const context = Number(options.context ?? prior.context ?? 32768);
  if (!Number.isSafeInteger(context) || context < 16384 || context > 2097152) throw Error('上下文长度不合法。');
  return {baseUrl, id, context, maxTokens:Math.min(context/2 | 0, Number.isSafeInteger(prior.maxTokens) && prior.maxTokens > 0 ? prior.maxTokens : 4096),
    vision:!!prior.vision, reasoning:!!prior.reasoning};
}

export async function checkIdle(model) {
  let status;
  try { status = await get(new URL('/health',model.baseUrl)); }
  catch {
    if (model.baseUrl.endsWith(':3081/v1')) throw Error('无法确认本机推理服务空闲，未运行推理。');
    return; // Ollama has no standard /health busy signal.
  }
  if (status.busy || Number(status.queued) > 0) throw Error('模型正忙，已跳过推理，稍后重试。');
}

export function createProfile(model, home, port) {
  const entry = {
    id:model.id, name:model.id, contextWindow:model.context, maxTokens:model.maxTokens,
    input:model.vision ? ['text','image'] : ['text'], reasoning:model.reasoning,
    compat:{supportsDeveloperRole:false, supportsStore:false, maxTokensField:'max_tokens'},
  };
  return {
    gateway:{mode:'local', bind:'loopback', port, auth:{mode:'token', token:randomBytes(32).toString('hex')}},
    models:{mode:'replace',providers:{ollamaforge:{
      baseUrl:local(model.baseUrl),api:'openai-completions',apiKey:'local-no-auth',models:[entry],
    }}},
    agents:{defaults:{model:{primary:'ollamaforge/'+model.id,fallbacks:[]},
      workspace:path.join(home,'workspace'),thinkingDefault:'off',
      skipBootstrap:true,maxConcurrent:1}},
    tools:{profile:'minimal',deny:['group:fs','group:runtime','group:automation','group:ui','group:messaging','group:sessions','nodes']},
    cron:{enabled:false},browser:{enabled:false},skills:{allowBundled:[],load:{watch:false}},
    discovery:{mdns:{mode:'off'}}, channels:{},
  };
}

export const channels = {
  qq:{name:'QQ',channel:'qqbot',plugin:'openclaw-qqbot',pkg:'@tencent-connect/openclaw-qqbot@2.0.4'},
  wechat:{name:'微信 ClawBot',channel:'openclaw-weixin',plugin:'openclaw-weixin',pkg:'@tencent-weixin/openclaw-weixin@2.4.10'},
};
export function channelPresent(config, item) {
  return Boolean(config?.channels?.[item.channel] || config?.plugins?.entries?.[item.plugin]?.enabled);
}
export function validatePort(port, existing = 18789) {
  if (!Number.isInteger(port) || port < 1024 || port > 65400 || Math.abs(port-existing)<120)
    throw Error('独立网关与现有网关需间隔至少 120 个端口。');
  return port;
}

// Tencent stores named accounts independently of the top-level QQ policy.
export function privateQQ(qq) {
  const restrict = account => {
    if (!Array.isArray(account.allowFrom) || !account.allowFrom.length ||
        account.allowFrom.some(id => typeof id !== 'string' || !id.trim() || id.includes('*')))
      throw Error('QQ 扫码未返回明确的私聊白名单，未启动此账号。');
    return {...account, dmPolicy:'allowlist', groupPolicy:'disabled'};
  };
  const named = Object.entries(qq?.accounts ?? {});
  if (!qq) throw Error('未检测到 QQ 登录配置。');
  const result = qq.appId || !named.length ? restrict(qq) : {...qq, groupPolicy:'disabled'};
  if (named.length) result.accounts = Object.fromEntries(named.map(([id,a])=>[id,restrict(a)]));
  return result;
}

export function channelStatus(config, report) {
  return Object.values(channels).map(item => {
    const info = report?.channels?.[item.channel];
    const status = info?.connected === true ? '已连接' : info?.connected === false ? '未连接'
      : info?.running ? '运行中' : info?.configured || config?.channels?.[item.channel] ? '已配置，未确认在线'
      : channelPresent(config,item) ? '插件已启用，未确认绑定' : '未配置';
    return item.name+' '+status;
  }).join(' · ');
}
