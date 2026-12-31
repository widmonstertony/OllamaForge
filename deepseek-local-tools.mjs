import { AsyncLocalStorage } from 'node:async_hooks';
import { wechatTools, wantsWeChat } from './src/harness/deepseek-wechat-mcp.mjs';
export const name = 'ollamaforge-qwen27b-control-tools';
export const inject = ['llm'];

const development = ['read', 'write', 'edit', 'bash', 'shell', 'grep', 'glob', 'ls', 'find'];
const browser = ['list_pages', 'select_page', 'new_page', 'close_page', 'navigate_page',
  'take_snapshot', 'take_screenshot', 'click', 'fill', 'fill_form', 'press_key',
  'hover', 'scroll', 'wait_for'].map(name => 'mcp__chrome-devtools-mcp__' + name);
const desktop = ['list_apps', 'list_windows', 'launch_app', 'get_window_state', 'verify_state',
  'bring_to_front', 'click', 'double_click', 'type_text', 'press_key', 'hotkey',
  'set_value', 'scroll', 'drag', 'invoke_menu'].map(name => 'cua_driver_native__' + name);
const enabled = new Set([...development, ...browser, ...desktop]);
const wechat = new Set(wechatTools);

export function apply(ctx) {
  ctx.on('llm/stream', (options, next) => options.purpose ? next()
    : withToolView(next, (tools, request) => {
      const showWeChat = tools.some(tool => wechat.has(tool.name)) && wantsWeChat(request);
      return tools.filter(tool => enabled.has(tool.name) || (showWeChat && wechat.has(tool.name)));
    }));
}

// DSH 0.3 owns the tool registry and freezes the agent request. Scope
// presentation changes to the adapter's outgoing local request instead.
const presentation = new AsyncLocalStorage();

export function withToolView(next, project) {
  const views = [...(presentation.getStore() ?? []), project];
  return (async function* () {
    const source = presentation.run(views, () => next()[Symbol.asyncIterator]());
    try {
      while (true) {
        const item = await presentation.run(views, () => source.next());
        if (item.done) return;
        yield item.value;
      }
    } finally { await source.return?.(); }
  })();
}

export function projectLocalTools(body) {
  const views = presentation.getStore();
  if (!views || typeof body !== 'string') return body;
  const data = JSON.parse(body);
  if (!Array.isArray(data.tools)) return body;
  const isChat = Array.isArray(data.messages);
  const schemas = isChat ? data.tools.map(t => t.function ?? t) : data.tools;
  const selected = views.reduce((tools, project) => project(tools, data), schemas);
  data.tools = isChat ? selected.map(tool => ({ type: 'function', function: tool })) : selected;
  if (!selected.length) {
    delete data.tools;
    delete data.tool_choice;
    delete data.parallel_tool_calls;
  }
  return JSON.stringify(data);
}
