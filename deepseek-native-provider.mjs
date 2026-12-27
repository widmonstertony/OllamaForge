import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const name = 'ollamaforge-native-computer';
export const inject = ['computerUse', 'tools', 'systemPrompt', 'browserUse'];

const DESKTOP_TOOLS = new Set([
  'list_apps', 'list_windows', 'launch_app', 'get_window_state', 'verify_state',
  'bring_to_front', 'click', 'double_click', 'type_text', 'press_key', 'hotkey',
  'set_value', 'scroll', 'drag', 'invoke_menu',
]);
const NATIVE_BROWSER_TOOLS = new Set([
  'browser_prepare', 'get_browser_state', 'browser_navigate', 'browser_click',
  'browser_type', 'browser_dialog',
]);

export function compactNativeDescription(text, maxLen = 180) {
  if (typeof text !== 'string') return text;
  const compact = text.replace(/\s+/g, ' ').trim();
  if (compact.length <= maxLen) return compact;
  const firstSentence = /^(.+?[.!?。])(?:\s|$)/.exec(compact);
  if (firstSentence && firstSentence[1].length <= maxLen) return firstSentence[1];
  return `${compact.slice(0, maxLen - 1).trimEnd()}…`;
}

export function compactNativeToolSchema(schema) {
  if (Array.isArray(schema)) return schema.map(compactNativeToolSchema);
  if (!schema || typeof schema !== 'object') return schema;
  const out = {};
  const dropped = new Set();
  for (const [key, value] of Object.entries(schema)) {
    if (key === 'description' && typeof value === 'string') {
      out[key] = compactNativeDescription(value, 110);
    } else if (key === 'properties' && value && typeof value === 'object' && !Array.isArray(value)) {
      const props = {};
      for (const [propKey, propVal] of Object.entries(value)) {
        if (propVal && typeof propVal === 'object' && typeof propVal.description === 'string' && /\bDEPRECATED\b/.test(propVal.description)) {
          dropped.add(propKey);
          continue;
        }
        props[propKey] = compactNativeToolSchema(propVal);
      }
      out[key] = props;
    } else if (value && typeof value === 'object') {
      out[key] = compactNativeToolSchema(value);
    } else {
      out[key] = value;
    }
  }
  if (dropped.size && Array.isArray(out.required)) {
    out.required = out.required.filter(field => !dropped.has(field));
  }
  return out;
}

// The upstream MCP text projection omits structuredContent. Native actions
// require its exact per-snapshot handles; never invent handles from indices.
export function projectNativeResult(result) {
  const state = result.structuredContent;
  if (Array.isArray(state?.windows)) {
    const windows = state.windows.slice(0, 80).map(({ app_name, title, pid, window_id, is_on_screen }) =>
      ({ app_name, title, pid, window_id, is_on_screen }));
    return { ...result, content: [...(result.content ?? []), { type: 'text', text:
      'Native windows (match the intended title and pass its pid and window_id to get_window_state):\n' +
      JSON.stringify({ total: state.windows.length, windows }) }] };
  }
  if (!state?.snapshot_id || !Array.isArray(state.elements)) return result;
  const elements = state.elements.slice(0, 120).map(element => Object.fromEntries(
    ['element_index', 'element_token', 'role', 'label', 'value', 'frame', 'actions', 'enabled']
      .filter(key => element[key] !== undefined).map(key => [key, element[key]])));
  const handles = { snapshot_id: state.snapshot_id, pid: state.pid, window_id: state.window_id,
    window_bounds: state.window_bounds, capture_coverage: state.capture_coverage,
    elements_complete: state.elements_complete && elements.length === state.elements.length,
    total_element_count: state.total_element_count, elements };
  return { ...result, content: [...(result.content ?? []), { type: 'text', text:
    'Exact native snapshot handles (use these tokens without modification; refresh after every action; query the window again if needed):\n' + JSON.stringify(handles) }] };
}

export async function apply(ctx, config = {}) {
  const root = path.dirname(fileURLToPath(import.meta.url));
  const require = createRequire(path.join(root, '.runtime', 'deepseek-harness', 'package.json'));
  const load = specifier => import(pathToFileURL(require.resolve(specifier)).href);
  const [{ CuaDriver }, { createMcpToolDefinition }, { brandString }] = await Promise.all([
    import(pathToFileURL(path.join(root, '.runtime', 'deepseek-harness', 'node_modules', '@trycua', 'cua-driver', 'dist', 'index.js')).href),
    load('@deepseek-ai/dsh-mcp-client'), load('@deepseek-ai/dsh-brand'),
  ]);
  let driver;
  const lifetime = new AbortController();
  const pending = new Set();
  const dispose = ctx.effect(function* () {
    yield ctx.computerUse.register(brandString('ollamaforge-cua-driver-native'));
    yield async () => {
      lifetime.abort();
      await Promise.allSettled([...pending]);
      if (driver) { await driver.shutdown(); driver.uniffiDestroy(); }
    };
  });
  try {
    driver = CuaDriver.create(undefined);
    const catalog = JSON.parse(await driver.listToolsJson());
    const allowed = new Set([...DESKTOP_TOOLS, ...(config.nativeBrowser ? NATIVE_BROWSER_TOOLS : [])]);
    const names = new Set();
    for (const tool of catalog.tools) {
      if (!allowed.has(tool.name)) continue;
      const publicName = `cua_driver_native__${tool.name}`;
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(publicName) || names.has(publicName)) throw new Error('Invalid native driver catalog.');
      names.add(publicName);
      const description = compactNativeDescription(tool.description ?? '', 180)
        + (tool.name === 'get_window_state' ? ' Defaults max_elements to 80 when omitted.' : '');
      ctx.tools.register(createMcpToolDefinition(ctx, {
        name: publicName, rawName: tool.name, description, inputSchema: compactNativeToolSchema(tool.inputSchema), outputSchema: tool.outputSchema,
        async call(args, execution) {
          const signal = AbortSignal.any([execution.signal, lifetime.signal]);
          signal.throwIfAborted();
          const parameters = tool.name === 'get_window_state' ? { ...args, max_elements: args.max_elements ?? 80 } : args;
          const operation = driver.callTool(tool.name, JSON.stringify(parameters), { signal });
          pending.add(operation);
          try { return projectNativeResult(JSON.parse((await operation).rawJson)); }
          finally { pending.delete(operation); }
        },
      }));
    }
    ctx.systemPrompt.section({ name: 'computer-use:ollamaforge-native', order: ctx.systemPrompt.getSectionOrder('TOOL_COMPUTER_USE'), text:
      'Use Cua Driver for native computer control. Discover the exact app/window and capture fresh state before each action. Prefer a titled on-screen window. If an app is running but only untitled off-screen windows are listed, reopen the app with launch_app and list its windows again instead of inspecting the hidden windows one by one. Start with the accessibility tree and set include_screenshot false when the selected model only accepts text. Set max_elements around 80 for a window snapshot. The appended exact snapshot JSON supplies element_token and snapshot_id; use those actual handles, never a bare invented index. A new snapshot invalidates old handles. For application menu commands, prefer invoke_menu with the exact menu path or use a known hotkey targeted at the window. Honor the selected input delivery mode and driver refusals. Verify outcomes after actions. Operate only the apps and tasks the user authorized. Do not change security/permission settings or share another session\'s desktop workflow.' +
      (config.nativeBrowser ? ' For browsing use the existing Google Chrome app (com.google.Chrome) via these native tools. Keep the current Chrome profile and sign-in. For a separate web task, open a new tab in that window.' : '') });
    if (!config.nativeBrowser) {
      for (let i = 0; i < 100 && !ctx.browserUse.providerName; i++) await new Promise(resolve => setTimeout(resolve, 50));
      if (!ctx.browserUse.providerName) throw new Error('Chrome provider did not activate; refusing a partial controls setup.');
    }
    ctx.provide('ollamaforgeNativeReady', { toolCount: names.size });
  } catch (error) { await dispose(); throw error; }
}
