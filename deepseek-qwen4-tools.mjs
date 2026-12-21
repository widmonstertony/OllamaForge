import { withToolView } from './deepseek-local-tools.mjs';
export const QWEN4_MODEL = 'qwen4-35b-a3b-abliterated-mlx-4bit-128k:latest';
export const QWEN4_ABLITERATED = /^qwen4-35b-a3b-abliterated(?:-|:|$)/i;

export const name = 'ollamaforge-qwen4-tools';
export const inject = ['systemPrompt', 'llm'];
const endings = new Map([['LF', '\n'], ['CRLF', '\r\n']]);

function usesQwen4(route) {
  return route?.provider === 'ollamaforge-local' && QWEN4_ABLITERATED.test(route.model);
}

export function encodeWriteSchema(tool) {
  if (tool.name !== 'write' || tool.parameters?.properties?.content?.type !== 'string') return tool;
  return {
    ...tool,
    parameters: {
      ...tool.parameters,
      required: [...(tool.parameters.required ?? []), 'ending'],
      properties: {
        ...tool.parameters.properties,
        // Ollama removes a final LF from XML values. Carry the file's last
        // line ending in a separate field that survives that parsing.
        content: {
          ...tool.parameters.properties.content,
          description: 'Full UTF-8 file text, excluding the trailing line endings declared separately in ending. Preserve all other whitespace.',
        },
        ending: {
          type: 'array', items: { type: 'string', enum: [...endings.keys()] },
          description: 'Exact sequence of trailing line endings. Use ["LF"] for one final newline, ["LF","LF"] for two, ["CRLF"] for one Windows line ending, and [] for none.',
        },
      },
    },
  };
}

export function decodeWriteArguments(raw) {
  let args;
  try { args = JSON.parse(raw); } catch { return raw; }
  if (typeof args?.content !== 'string') return raw;
  const { ending, ...nativeArgs } = args;
  const sequence = Array.isArray(ending) ? ending : [ending];
  if (ending !== 'none' && !sequence.every(lineEnding => endings.has(lineEnding))) return raw;
  const text = nativeArgs.content.replace(/(?:\r?\n)+$/, '');
  return JSON.stringify({ ...nativeArgs, content: text + sequence.map(lineEnding => endings.get(lineEnding)).join('') });
}

async function* decodeWriteCalls(stream) {
  const pending = new Set();
  for await (const chunk of stream) {
    if (chunk.type === 'tool-call-delta' && (chunk.name === 'write' || pending.has(chunk.index))) {
      if (!pending.has(chunk.index)) {
        pending.add(chunk.index);
        yield { ...chunk, argumentsDelta: '' };
      }
      continue;
    }
    if (chunk.type === 'block-end' && chunk.block.type === 'tool-call' && chunk.block.name === 'write') {
      pending.delete(chunk.index);
      const args = decodeWriteArguments(chunk.block.arguments);
      yield { type: 'tool-call-delta', index: chunk.index, id: chunk.block.id, name: 'write', argumentsDelta: args };
      yield { ...chunk, block: { ...chunk.block, arguments: args } };
      continue;
    }
    yield chunk;
  }
}

export function apply(ctx) {
  ctx.on('system-prompt/assemble', async (_assembly, { agent, modelSelection, toolStep }, next) => {
    const assembled = await next();
    if (!usesQwen4(modelSelection ?? agent?.options)) return assembled;
    if (!toolStep?.declarations.some(tool => tool.name === 'write')) return assembled;
    return {
      ...assembled,
      sections: [...assembled.sections, {
        name: 'ollamaforge-qwen4-write-ending', order: 9010,
        text: 'When using write, put all trailing newlines in the separate ending array. For "hello" followed by one newline, send content="hello" and ending=["LF"]. For "hello" with no final newline, send content="hello" and ending=[]. Keep interior newlines and other whitespace in content.',
        interpolate: false,
      }],
    };
  });
  ctx.on('llm/stream', (options, next) => usesQwen4(options) ? decodeWriteCalls(withToolView(next, tools => tools.map(encodeWriteSchema))) : next());
}
