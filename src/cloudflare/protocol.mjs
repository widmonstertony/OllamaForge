// Shared allowlist. Never forward a caller's URL, tool definitions or headers.
export const MODEL = 'ollamaforge-local';
export const cloudModels = [
  '@cf/qwen/qwen3.8-27b',
  '@cf/openai/gpt-oss-20b',
  '@cf/openai/gpt-oss-120b'
];
export const MAX_BYTES = 32768;
export const errors = {
  400: '请发送简短的文字对话',
  401: '请检查个人访问码',
  404: '没有这个接口',
  409: '当前已有一条提问正在处理',
  413: '对话过长 请新建对话',
  429: '本机任务正在使用模型 请稍后再试',
  502: '本地模型没有返回有效答案',
  503: '本机连接暂时不可用',
  504: '等待本地模型超时 请稍后再试'
};

export function question(body) {
  if (!body || typeof body !== 'object' ||
      Object.keys(body).some(k => !['messages', 'model', 'max_tokens', 'stream'].includes(k)) ||
      (body.model ?? MODEL) !== MODEL || (body.stream ?? false) !== false) return;
  const { messages, max_tokens = 384 } = body;
  if (!Array.isArray(messages) || !messages.length || messages.length > 16 ||
      !Number.isInteger(max_tokens) || max_tokens < 1 || max_tokens > 512 ||
      messages.at(-1)?.role !== 'user') return;
  let chars = 0;
  const safe = [];
  for (const m of messages) {
    if (!m || !['user','assistant'].includes(m.role) ||
        typeof m.content !== 'string' || !m.content.trim() ||
        Object.keys(m).some(k => !['role','content'].includes(k))) return;
    chars += m.content.length;
    if (chars > 6000) return;
    safe.push({role:m.role, content:m.content});
  }
  return {messages:safe, max_tokens};
}

export function reserved(date) {
  const minutes = date.getHours() * 60 + date.getMinutes();
  return minutes >= 470 && minutes < 540;
}
