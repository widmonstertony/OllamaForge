import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';

const incoming = [];
const counted = [];
const upstream = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = JSON.parse(Buffer.concat(chunks).toString());
  if (req.url === '/v1/responses/input_tokens') {
    counted.push(body);
    if (body.input.slice(1).some((item) => item.role === 'system')) {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'System message must be at the beginning.' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ input_tokens: Math.ceil(JSON.stringify({ input: body.input, tools: body.tools }).length / 3) }));
    return;
  }
  incoming.push({ headers: req.headers, body });
  const testMode = req.headers['x-test-mode'];
  const bridgedTool = body.tools?.find((tool) => tool.name?.startsWith('t_'));
  if (testMode === 'compact') {
    assert.equal(req.url, '/v1/responses');
    assert.equal(body.stream, false);
    assert.deepEqual(body.tools, []);
    assert.match(body.input[0].content[0].text, /create a concise handoff summary/);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: 'summary_response', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '用户需要继续修复切换逻辑。上次检查已完成，工作目录是 /safe/repo。' }] }] }));
    return;
  }
  if (testMode === 'json-call') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      id: 'test-response',
      output: [{ type: 'function_call', id: 'fc_json', call_id: 'call_json', name: bridgedTool.name, arguments: '{"code":"true"}' }],
    }));
    return;
  }
  if (testMode === 'stream-call') {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const item = { type: 'function_call', id: 'fc_stream', call_id: 'call_stream', name: bridgedTool.name, arguments: '' };
    res.write(`data: ${JSON.stringify({ type: 'response.output_item.added', output_index: 0, item })}\n\n`);
    const doneItem = { ...item, arguments: '{"url":"https://example.test"}' };
    res.write(`data: ${JSON.stringify({ type: 'response.output_item.done', output_index: 0, item: doneItem })}\n\n`);
    res.write(`data: ${JSON.stringify({ type: 'response.completed', response: { id: 'test-stream', output: [doneItem] } })}\n\n`);
    res.end('data: [DONE]\n\n');
    return;
  }
  if (testMode === 'history-first') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      id: 'history-response-1',
      output: [{
        type: 'message',
        id: 'history-message-1',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: 'Remember 7391.' }],
      }],
    }));
    return;
  }
  if (testMode === 'dangerous-du') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      id: 'dangerous-du-response',
      output: [{
        type: 'function_call', id: 'fc_du', call_id: 'call_du', name: 'exec_command',
        arguments: JSON.stringify({ cmd: 'du -sh / /Users /System /private /var /Applications 2>/dev/null' }),
      }],
    }));
    return;
  }
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ id: 'test-response', output: [] }));
});
upstream.listen(0, '127.0.0.1');
await once(upstream, 'listening');
const upstreamPort = upstream.address().port;

process.env.OLLAMA_BASE_URL = `http://127.0.0.1:${upstreamPort}`;
const { startAdapter } = await import('../src/codex/codex-ollama-adapter.mjs');
const adapter = startAdapter({ port: 0 });
await once(adapter, 'listening');
const adapterPort = adapter.address().port;

try {
  const health = await fetch(`http://127.0.0.1:${adapterPort}/health`);
  assert.equal(health.status, 200);

  async function send(model, effort, legacyPreset) {
    const response = await fetch(`http://127.0.0.1:${adapterPort}/v1/responses`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(legacyPreset ? { 'x-codex-local-preset': legacyPreset } : {}),
      },
      body: JSON.stringify({
        model,
        reasoning: { effort },
        instructions: 'Developer instruction',
        input: [
          { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'More instruction' }] },
          { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Reply TEST' }] },
        ],
        tools: [{ type: 'web_search' }, { type: 'function', name: 'shell' }],
      }),
    });
    assert.equal(response.status, 200);
    await response.json();
    return incoming.at(-1);
  }

  const fast = await send('qwen3.5-codex-fast-16k', 'none', 'qwen3.8-codex-16k');
  assert.equal(fast.body.model, 'qwen3.5-codex-fast-16k');
  assert.equal(fast.body.reasoning.effort, 'none');
  assert.equal(fast.body.input[0].role, 'system');
  assert.equal(fast.body.input[0].content[0].text.includes('Developer instruction'), true);
  assert.equal(fast.body.input[0].content[0].text.includes('More instruction'), true);
  assert.equal(fast.body.input[1].role, 'user');
  assert.equal(fast.body.tools.length, 1);
  assert.equal(fast.body.parallel_tool_calls, false);
  assert.equal(fast.headers['x-codex-local-preset'], undefined);

  const quality = await send('qwen3.8-codex-16k', 'max', 'qwen3.5-codex-fast-16k');
  assert.equal(quality.body.model, 'qwen3.8-codex-16k');
  assert.equal(quality.body.reasoning, undefined);
  assert.equal(quality.body.reasoning_effort, 'xhigh');
  const fastWithoutHeader = await send('qwen3.5-codex-fast-16k', 'none', null);
  assert.equal(fastWithoutHeader.body.model, 'qwen3.5-codex-fast-16k');
  assert.equal(counted.length, 0, 'Non-Metal requests must not get the 8k context restriction.');

  const metal = await send('qwen3.5-codex-metal-8k', 'medium', null);
  assert.equal(counted.length, 1);
  assert.equal(metal.body.reasoning.effort, 'none');
  assert.match(metal.body.input[0].content[0].text, /Combine independent read-only shell checks/);
  assert.match(metal.body.input[0].content[0].text, /never repeat a completed check/);
  assert.match(metal.body.input[0].content[0].text, /useful stdout is partial success/);
  assert.match(metal.body.input[0].content[0].text, /never recursively run du on/);
  assert.equal(metal.body.input[0].content[0].text.includes('Developer instruction'), false);
  assert.equal(metal.body.tools.length, 0);

  const guardedDiskScan = await fetch(`http://127.0.0.1:${adapterPort}/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-test-mode': 'dangerous-du' },
    body: JSON.stringify({
      model: 'qwen3.5-codex-metal-8k',
      input: 'Analyze disk usage',
      tools: [{ type: 'function', name: 'exec_command' }],
    }),
  });
  assert.equal(guardedDiskScan.status, 200);
  const guardedCommand = JSON.parse((await guardedDiskScan.json()).output[0].arguments).cmd;
  if (process.platform === 'darwin') {
    assert.match(guardedCommand, /\$HOME.*Downloads/);
    assert.doesNotMatch(guardedCommand, /du[^\n]* \/Users(?:\s|$)/);
    assert.doesNotMatch(guardedCommand, /du[^\n]* \/System(?:\s|$)/);
  } else {
    assert.equal(guardedCommand, 'du -sh / /Users /System /private /var /Applications 2>/dev/null');
  }

  const delegatedMessage = await fetch(`http://127.0.0.1:${adapterPort}/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'qwen3.5-codex-metal-8k',
      input: [{
        type: 'function_call_output', name: 'send_message_to_thread', namespace: 'codex_app',
        output: '<codex_delegation><input>Stop all tool calls. Use existing results and answer.</input></codex_delegation>',
      }],
      tools: [{ type: 'function', name: 'exec_command' }],
    }),
  });
  assert.equal(delegatedMessage.status, 200);
  await delegatedMessage.json();
  const delegatedInput = incoming.at(-1).body.input[1];
  assert.equal(delegatedInput.type, 'message');
  assert.equal(delegatedInput.role, 'user');
  assert.match(delegatedInput.content[0].text, /Use existing results and answer/);
  assert.equal(incoming.at(-1).body.tools.length, 0);

  const historyFirst = await fetch(`http://127.0.0.1:${adapterPort}/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-test-mode': 'history-first' },
    body: JSON.stringify({
      model: 'qwen3.5-codex-metal-8k',
      input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Remember 7391.' }] }],
    }),
  });
  assert.equal(historyFirst.status, 200);
  const historyFirstPayload = await historyFirst.json();
  assert.equal(historyFirstPayload.id, 'history-response-1');

  const historySecond = await fetch(`http://127.0.0.1:${adapterPort}/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'qwen3.5-codex-metal-8k',
      previous_response_id: 'history-response-1',
      input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'What number?' }] }],
    }),
  });
  assert.equal(historySecond.status, 200);
  await historySecond.json();
  const historyIncoming = incoming.at(-1).body;
  assert.equal('previous_response_id' in historyIncoming, false);
  assert.equal(historyIncoming.input[1].content[0].text, 'Remember 7391.');
  assert.equal(historyIncoming.input[2].role, 'assistant');
  assert.equal(historyIncoming.input[2].content[0].text, 'Remember 7391.');
  assert.equal(historyIncoming.input[3].content[0].text, 'What number?');

  const bridgeResponse = await fetch(`http://127.0.0.1:${adapterPort}/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-test-mode': 'json-call' },
    body: JSON.stringify({
      model: 'qwen3.5-codex-fast-16k',
      input: [
        { type: 'function_call', call_id: 'old_call', name: 'js', namespace: 'cua_repl', arguments: '{"code":"1"}' },
        { type: 'function_call_output', call_id: 'old_call', output: [
          { type: 'input_text', text: 'screen' },
          { type: 'input_image', image_url: 'data:image/png;base64,AAAA' },
        ] },
      ],
      tools: [
        { type: 'function', name: 'shell' },
        { type: 'namespace', name: 'cua_repl', description: 'Computer control', tools: [
          { type: 'function', name: 'js', description: 'Run one CUA JavaScript action', parameters: { type: 'object' }, defer_loading: true },
          { type: 'function', name: 'js_reset', description: 'Reset CUA', parameters: { type: 'object' } },
        ] },
        { type: 'namespace', name: 'codex_apps', tools: [
          { type: 'function', name: 'read_item', parameters: { type: 'object' } },
        ] },
        { type: 'web_search' },
        { type: 'mcp', server_label: 'remote-secret', server_url: 'https://mcp.example.test', authorization: 'DO_NOT_FORWARD' },
      ],
      tool_choice: { type: 'function', name: 'js', namespace: 'cua_repl' },
    }),
  });
  assert.equal(bridgeResponse.status, 200);
  const bridgePayload = await bridgeResponse.json();
  assert.equal(bridgePayload.output[0].name, 'js');
  assert.equal(bridgePayload.output[0].namespace, 'cua_repl');
  const bridgeIncoming = incoming.at(-1).body;
  assert.equal(bridgeIncoming.tools.length, 4);
  const cuaTools = bridgeIncoming.tools.filter((tool) => tool.description?.includes('[cua_repl.'));
  assert.equal(cuaTools.length, 2);
  assert.equal(cuaTools.every((tool) => tool.type === 'function' && tool.name.startsWith('t_')), true);
  assert.equal(cuaTools.some((tool) => 'defer_loading' in tool), false);
  assert.equal(bridgeIncoming.input[1].name.startsWith('t_'), true);
  assert.equal('namespace' in bridgeIncoming.input[1], false);
  assert.equal(bridgeIncoming.input[2].output[1].type, 'input_image');
  assert.equal(bridgeIncoming.input[2].output[1].image_url, 'data:image/png;base64,AAAA');
  assert.equal(bridgeIncoming.tool_choice.name, bridgeIncoming.input[1].name);
  assert.equal('namespace' in bridgeIncoming.tool_choice, false);
  assert.equal(JSON.stringify(bridgeIncoming).includes('DO_NOT_FORWARD'), false);
  assert.equal(bridgeIncoming.parallel_tool_calls, false);

  const streamResponse = await fetch(`http://127.0.0.1:${adapterPort}/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-test-mode': 'stream-call' },
    body: JSON.stringify({
      model: 'qwen3.5-codex-fast-16k',
      stream: true,
      input: 'Open the test page',
      tools: [{ type: 'namespace', name: 'browser', tools: [
        { type: 'function', name: 'open', description: 'Open a URL', parameters: { type: 'object' } },
      ] }],
    }),
  });
  assert.equal(streamResponse.status, 200);
  const streamText = await streamResponse.text();
  const streamEvents = streamText.split(/\r?\n/)
    .filter((line) => line.startsWith('data: {'))
    .map((line) => JSON.parse(line.slice(5)));
  assert.equal(streamEvents[0].item.name, 'open');
  assert.equal(streamEvents[0].item.namespace, 'browser');
  assert.equal(streamEvents[1].item.name, 'open');
  assert.equal(streamEvents[1].item.namespace, 'browser');
  assert.equal(streamEvents[2].response.output[0].name, 'open');
  assert.equal(streamEvents[2].response.output[0].namespace, 'browser');
  const streamWireName = incoming.at(-1).body.tools[0].name;
  assert.equal(streamText.includes(streamWireName), false, streamText);

  const streamHistoryFollowUp = await fetch(`http://127.0.0.1:${adapterPort}/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'qwen3.5-codex-fast-16k',
      previous_response_id: 'test-stream',
      input: [{ type: 'function_call_output', call_id: 'call_stream', output: 'opened' }],
      tools: [{ type: 'namespace', name: 'browser', tools: [
        { type: 'function', name: 'open', description: 'Open a URL', parameters: { type: 'object' } },
      ] }],
    }),
  });
  assert.equal(streamHistoryFollowUp.status, 200);
  await streamHistoryFollowUp.json();
  const streamHistoryIncoming = incoming.at(-1).body;
  assert.equal(streamHistoryIncoming.input[1].content[0].text, 'Open the test page');
  assert.equal(streamHistoryIncoming.input[2].type, 'function_call');
  assert.equal(streamHistoryIncoming.input[3].type, 'function_call_output');

  const latestRequest = '继续修复本地和云端模型切换。';
  const longInput = [
    { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'Permissions: never write outside /safe/repo without approval.' }] },
    ...Array.from({ length: 30 }, (_, index) => ({ type: 'message', role: index % 2 ? 'assistant' : 'user', content: [{ type: index % 2 ? 'output_text' : 'input_text', text: `Old message ${index}. ` + 'old history '.repeat(500) }] })),
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context><cwd>/safe/repo</cwd></environment_context>' }] },
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: latestRequest }] },
    { type: 'function_call', call_id: 'last_command', name: 'exec_command', arguments: '{"cmd":"pwd"}' },
    { type: 'function_call_output', call_id: 'last_command', output: '/safe/repo' },
  ];
  const budgetResponse = await fetch(`http://127.0.0.1:${adapterPort}/v1/responses`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'qwen3.5-codex-metal-8k', input: longInput,
      instructions: '<permissions instructions>Request approval for external writes.</permissions instructions>',
      tools: [{ type: 'function', name: 'exec_command', description: 'Shell tool. '.repeat(10_000), parameters: { type: 'object', properties: { cmd: { type: 'string' } }, required: ['cmd'] } }],
    }),
  });
  assert.equal(budgetResponse.status, 200);
  await budgetResponse.json();
  const limitedIncoming = incoming.at(-1).body;
  assert.ok(limitedIncoming.input.some((item) => item.content?.some((part) => part.text === latestRequest)));
  assert.match(limitedIncoming.input[0].content[0].text, /never write outside \/safe\/repo/);
  assert.match(limitedIncoming.input[0].content[0].text, /Request approval for external writes/);
  assert.ok(limitedIncoming.input.some((item) => item.content?.some((part) => /Do not claim to remember omitted history/.test(part.text))));
  assert.ok(limitedIncoming.input.some((item) => item.type === 'function_call' && item.call_id === 'last_command'));
  assert.ok(limitedIncoming.input.some((item) => item.type === 'function_call_output' && item.call_id === 'last_command'));
  assert.ok(Math.ceil(JSON.stringify({ input: limitedIncoming.input, tools: limitedIncoming.tools }).length / 3) <= 7040);

  const countBeforeError = incoming.length;
  const tooLargeResponse = await fetch(`http://127.0.0.1:${adapterPort}/v1/responses`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'qwen3.5-codex-metal-8k', input: 'This latest request cannot be truncated. '.repeat(3000) }),
  });
  assert.equal(tooLargeResponse.status, 400);
  const contextError = await tooLargeResponse.json();
  assert.equal(contextError.error.type, 'local_context_limit');
  assert.match(contextError.error.message, /user message was not truncated/);
  assert.equal(incoming.length, countBeforeError, 'An oversized user request must not start inference or fall back to cloud.');

  const compact = await fetch(`http://127.0.0.1:${adapterPort}/v1/responses/compact`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-test-mode': 'compact' },
    body: JSON.stringify({ model: 'qwen3.5-codex-metal-8k', input: longInput, stream: true }),
  });
  assert.equal(compact.status, 200);
  const compactPayload = await compact.json();
  assert.equal(compactPayload.object, 'response.compaction');
  assert.ok(compactPayload.output.some((item) => item.role === 'user' && item.content[0].text === latestRequest));
  assert.ok(compactPayload.output.some((item) => item.role === 'developer' && /Permissions/.test(item.content[0].text)));
  assert.ok(compactPayload.output.some((item) => item.role === 'assistant' && /only the visible recent context/.test(item.content[0].text)));
  assert.ok(compactPayload.output.some((item) => /上次检查已完成/.test(item.content[0].text)));

  console.log('PASS: model routing, reasoning, namespace/App/CUA bridge, history, images, credentials, streaming, local token budget and local compaction.');
} finally {
  await new Promise((resolve) => adapter.close(resolve));
  await new Promise((resolve) => upstream.close(resolve));
}
