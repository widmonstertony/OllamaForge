import fs from 'node:fs';
import path from 'node:path';

// Only advertise the reviewed catalog. A server upgrade cannot silently
// expand the local model's tool view just by returning additional names.
export const wechatTools = Object.freeze([
  'status', 'check_test', 'connection', 'share_inbox', 'share_ack',
  'chat_list', 'chat_history', 'events_poll', 'events_filter', 'message_delivery',
  'draft_create', 'draft_list', 'draft_confirm', 'moments_edit', 'moments_list',
  'moments_confirm', 'moments_status', 'official_status', 'official_configure',
  'official_send', 'official_inbox', 'task_enqueue', 'task_status', 'task_list', 'task_cancel',
].map(suffix => 'mcp__wechat__wechat_' + suffix));

// Keep unrelated programming prompts at their original size. All 25 tools
// are registered eagerly. A WeChat conversation needs no tool-loading turn.
const mentionsWeChat = /微信|wechat|weixin|wxmcp|朋友圈|文件传输助手|公众号|聊天记录|未读消息|群聊|好友消息|发消息|收消息|聊天列表|聊天草稿|moments\b|official account|chat history|(?:哪些|可用|全部|所有|列出).{0,10}工具|(?:list|available|all) (?:mcp )?tools/i;
export function wantsWeChat(request) {
  if (request.tool_choice && !['auto','none'].includes(request.tool_choice)) return true;
  const history = request.messages ?? request.input;
  if (typeof history === 'string') return mentionsWeChat.test(history);
  if (!Array.isArray(history)) return true;
  let userText = false;
  for (const message of history) {
    if (message?.name?.startsWith('mcp__wechat__') ||
        message?.tool_calls?.some(call => call.function?.name?.startsWith('mcp__wechat__'))) return true;
    if (message?.role !== 'user') continue;
    const parts = Array.isArray(message.content) ? message.content : [message.content];
    for (const part of parts) {
      const text = typeof part === 'string' ? part : part?.text;
      if (typeof text !== 'string') continue;
      userText = true;
      if (mentionsWeChat.test(text)) return true;
    }
  }
  return !userText;
}

// Per-install opt-in. Leave endpoint selection and authentication in the
// already paired desktop client. No secrets or shell snippets in the patch.
export function wechatEntries(file) {
  if (!file || !fs.existsSync(file)) return [];
  try {
    const { command, script } = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (![command, script].every(p => typeof p === 'string' && path.isAbsolute(p) && fs.statSync(p).isFile())
      || path.basename(script) !== 'stdio_client.py') throw new Error('invalid client paths');
    fs.accessSync(command, fs.constants.X_OK);
    fs.accessSync(script, fs.constants.R_OK);
    return [{
      id: 'ollamaforge-wechat', name: '@deepseek-ai/dsh-mcp-client',
      config: {
        serverName: 'wechat', transport: 'stdio', command, args: ['-B', script],
        toolLoading: 'eager', startupTimeoutMs: 6000, toolCallTimeoutMs: 60000,
        failOnStartupError: false,
        // Allow a sleeping device to return without relaunching the Web UI.
        reconnect: { enabled: true, initialDelayMs: 2000, maxDelayMs: 60000, maxAttempts: 1440 },
      },
    }];
  } catch {
    console.warn('WeChat MCP skipped. Check the command and script paths in wechat-mcp.json.');
    return [];
  }
}
