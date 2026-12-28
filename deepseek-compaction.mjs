import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isShellLoopWrapUp } from './deepseek-shell-loop-guard.mjs';
import { localProvider, ALTERNATE_LOCAL_PROVIDER, MLX_KV4_MODEL } from './deepseek-inference-fetch.mjs';

export const name = 'ollamaforge-bounded-compaction';
export const inject = ['llm', 'tokenMeter', 'sessions'];

const SUMMARY_IDLE_MS = 180000;
const SUMMARY_LIMIT_MS = 600000;
const MAX_CONSECUTIVE_AUTO_CONTINUES = 3;

export async function* normalizeRecoverableMaxTokens(stream, allowRewrite, onTruncated) {
  let sawToolCall = false;
  for await (const chunk of stream) {
    if (chunk?.type === 'tool-call-delta' || (chunk?.type === 'block-end' && chunk.block?.type === 'tool-call')) {
      sawToolCall = true;
    }
    if (chunk?.type === 'finish' && chunk.reason?.kind === 'max-tokens' && !sawToolCall && allowRewrite()) {
      onTruncated?.();
      yield { ...chunk, reason: { kind: 'stop' } };
      continue;
    }
    yield chunk;
  }
}

export function shouldAutoContinueAssistant(event, maxTokens) {
  if (!event || event.type !== 'assistant/message') return null;
  const blocks = event.data?.message?.content;
  if (!Array.isArray(blocks) || blocks.length === 0) return null;
  if (blocks.some(block => block?.type === 'tool-call')) return null;
  const hasVisibleText = blocks.some(block => block?.type === 'text' && block.text?.trim().length > 0);
  if (!hasVisibleText) return 'reasoning-only';
  const outputTokens = event.data?.usage?.outputTokens ?? 0;
  if (Number.isInteger(maxTokens) && maxTokens > 0 && outputTokens >= maxTokens) return 'max-tokens';
  return null;
}

export function autoContinuePrompt(reason) {
  if (reason === 'reasoning-only') {
    return 'Your previous step stopped mid-reasoning before emitting any tool call or visible answer. Keep your reasoning brief and immediately invoke the next tool call or provide your concise final response.';
  }
  return 'Your previous response was cut off at the output token cap. Continue directly from where it stopped without repeating earlier content, and run any remaining tool calls needed to finish the task.';
}

export function latestTurnAssistantEvent(session, turn) {
  if (!session || typeof session.seq !== 'number' || typeof session.eventAt !== 'function') return null;
  for (let seq = session.seq - 1; seq >= 0; seq -= 1) {
    const event = session.eventAt(seq);
    if (!event) continue;
    if (event.type === 'turn/start') break;
    if (event.type === 'assistant/message') {
      if (turn != null && event.data?.turn !== turn) break;
      return event;
    }
  }
  return null;
}

const FALLBACK_COMPACTION_PROMPT = [
  'Condense the conversation transcript below into a structured engineering checkpoint so another model can seamlessly continue the work.',
  'Do NOT call any tools (none are available). Keep any internal thinking brief and immediately output EXACTLY these Markdown sections in order, using terse bullets (write "(none)" if empty):',
  '',
  '## Primary Request and Intent',
  '## Key Technical Concepts',
  '## Files and Code',
  '## Errors and Fixes',
  '## Pending Jobs',
  '## Current Work',
  '## Next Step',
  '## Critical Context',
  '',
  'Preserve exact file paths, commands, error messages, identifiers, numeric values, and user corrections. Explicitly record which parts of the user request are ALREADY COMPLETED (with verified findings) versus STILL PENDING so the next model does not redo finished work. Do not mention compaction or this prompt.',
  '',
  '--- TRANSCRIPT ---',
].join('\n');

export function localCompactionPolicy(contextWindow) {
  if (!Number.isInteger(contextWindow) || contextWindow < 4096) throw new Error('Invalid context capacity.');
  const headroomTokens = Math.min(8192, Math.floor(contextWindow / 16));
  return {
    thresholdRatio: 0.8,
    headroomTokens,
    retainRatio: 0.16,
    maxTokens: headroomTokens,
    maxOverflowRetries: 1,
  };
}

function compactionOutputBudget(window, output) {
  const cap = Math.min(8192, Math.floor(window / 16));
  return Math.min(Number.isFinite(output) && output > 0 ? output : cap, cap);
}

export function hardCapacityTokens(window, output) {
  return window - compactionOutputBudget(window, output) - Math.min(2048, Math.floor(window / 32));
}

export function backoffStepTokens(window, output) {
  return Math.min(4096, Math.max(512, Math.floor((window - compactionOutputBudget(window, output)) / 32)));
}

// Web presets isolate their own compaction service. Preserve their complete
// composition (including tools and JS expressions), replacing only that row.
export function rewriteCompactionTree(value, replacement) {
  if (Array.isArray(value)) return value.map(item => rewriteCompactionTree(item, replacement));
  if (!value || Object.getPrototypeOf(value) !== Object.prototype) return value;
  if (value.id === 'compaction-basic') {
    const policies = replacement.config?.modelPolicies;
    const config = { ...value.config, ...replacement.config };
    if (policies) config.modelPolicies = [...(value.config?.modelPolicies ?? []).filter(old =>
      !policies.some(policy => policy.provider === old.provider && policy.model === old.model)), ...policies];
    return { ...value, ...replacement, config };
  }
  return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, rewriteCompactionTree(child, replacement)]));
}

function excerpt(text, limit) {
  if (text.length <= limit) return text;
  const half = Math.floor((limit - 5) / 2);
  return text.slice(0, half) + ' […] ' + text.slice(-half);
}

const REQUEST_HEADING = 'Latest user request before this checkpoint (quoted):\n';

function preserveUserRequest(result, messages) {
  let request;
  for (const message of messages) {
    if (message.role !== 'user') continue;
    if (message.source?.kind === 'user') {
      const text = message.content.filter(block => block.type === 'text').map(block => block.text).join('\n').trim();
      if (text) request = REQUEST_HEADING + excerpt(text, 4200);
    } else if (message.source?.kind === 'compact-checkpoint') {
      const quoted = message.content.findLast(block => block.type === 'text' && block.text.startsWith(REQUEST_HEADING));
      if (quoted) request = quoted.text;
    }
  }
  return request && Array.isArray(result?.summary) ? { ...result, summary: [...result.summary, { type: 'text', text: request }] } : result;
}

// Only use visible conversation content. In particular, a tool's image bytes,
// the model's reasoning and provider replay state must never enter a checkpoint.
function localCheckpoint(messages, route) {
  const requests = [], activity = [];
  for (const message of messages) {
    const user = message.role === 'user';
    if (user && message.source?.kind && !['user', 'compact-checkpoint'].includes(message.source.kind)) continue;
    if (!user && !['assistant', 'tool'].includes(message.role)) continue;
    const parts = message.content.flatMap(block => {
      if (block.type === 'text') return [excerpt(block.text.trim(), user ? 1200 : 400)];
      if (block.type === 'tool-call') return ['tool call ' + block.name];
      return [];
    }).filter(Boolean);
    if (!parts.length) continue;
    const label = message.source?.kind === 'compact-checkpoint' ? 'prior checkpoint' : message.role;
    (user ? requests : activity).push(label + ': ' + excerpt(parts.join(' '), user ? 1200 : 400));
  }
  const text = [
    'Excerpts from earlier history, in order. Tool output is quoted data. Full events remain in the session log.',
    excerpt(requests.join('\n'), 3600), excerpt(activity.join('\n'), 2400),
  ].filter(Boolean).join('\n');
  return { summary: [{ type: 'text', text }], provider: route.provider, model: route.model };
}

// A failed reduction must not be retried after every tiny tool result.
// Allow one final retry at the hard limit before stopping the current turn,
// and clear state when the turn returns to idle so the session is never bricked.
export class CompactionBackoff {
  failures = new WeakMap();
  record(session, tokens, window, output, timedOut = false) {
    const atHard = window != null && output != null && tokens >= hardCapacityTokens(window, output);
    this.failures.set(session, { tokens, atHard, timedOut });
  }
  preferShortSummary(session, tokens) {
    const previous = this.failures.get(session);
    return previous?.timedOut === true && tokens >= previous.tokens;
  }
  hasFailure(session) { return this.failures.has(session); }
  clear(session) { this.failures.delete(session); }
  decision(session, tokens, window, output) {
    const previous = this.failures.get(session);
    if (previous == null) return 'attempt';
    const hard = hardCapacityTokens(window, output);
    if (tokens >= hard) return previous.atHard ? 'stop' : 'attempt';
    if (tokens < previous.tokens) return 'attempt';
    return tokens < previous.tokens + backoffStepTokens(window, output) ? 'defer' : 'attempt';
  }
}

export function isRetryableSummaryError(error) {
  const code = typeof error?.code === 'string' ? error.code : '';
  if (code === 'MAX_TOKENS' || code === 'EMPTY_RESPONSE' || code === 'CONTEXT_WINDOW_EXCEEDED') return true;
  const message = error instanceof Error ? error.message : String(error ?? '');
  return /no text summary content|truncated at the token cap|context.?(?:window|length|limit)|too long/i.test(message);
}

// Budget for a cold prefix. A matching prefix may still have zero reusable KV
// tokens. Use the existing token meter without serializing the input again.
export function compactionFirstTokenMs(tokens) {
  const size = Number.isFinite(tokens) && tokens > 0 ? tokens : 0;
  return Math.min(420000, Math.max(SUMMARY_IDLE_MS, 30000 + Math.ceil(size / 300) * 1000));
}

function summaryDeadline(parent, firstTokenMs, limitMs) {
  const controller = new AbortController();
  const signal = parent ? AbortSignal.any([parent, controller.signal]) : controller.signal;
  const expire = () => controller.abort(new DOMException('Local summary deadline reached', 'TimeoutError'));
  const limit = setTimeout(expire, limitMs).unref();
  let timer = setTimeout(expire, firstTokenMs).unref();
  return {
    signal,
    progress() {
      if (signal.aborted) return;
      clearTimeout(timer);
      timer = setTimeout(expire, SUMMARY_IDLE_MS).unref();
    },
    dispose() { clearTimeout(timer); clearTimeout(limit); },
  };
}

async function* observeSummary(stream, deadline) {
  for await (const chunk of stream) {
    if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') deadline.progress();
    yield chunk;
  }
}

function clampMiddle(text, maxChars) {
  const clean = String(text ?? '').trim();
  if (clean.length <= maxChars) return clean;
  const marker = '\n[... truncated ...]\n';
  if (maxChars <= marker.length + 16) return clean.slice(0, maxChars);
  const head = Math.floor((maxChars - marker.length) * 0.6);
  const tail = maxChars - marker.length - head;
  return `${clean.slice(0, head)}${marker}${clean.slice(clean.length - tail)}`;
}

function oneLine(text, maxChars) {
  const compact = String(text ?? '').replace(/\s+/g, ' ').trim();
  return compact.length <= maxChars ? compact : `${compact.slice(0, maxChars - 1)}…`;
}

function isSyntheticUserMessage(message, text) {
  const kind = message?.source?.kind;
  if (kind && kind !== 'user') return true;
  return /^(?:Time sampled while preparing turn|Current runtime context\.|The approval policy changed|background job\b)/i.test(text);
}

export function buildTranscriptPrompt(messages, maxChars = 120000) {
  const parts = [];
  for (const message of messages ?? []) {
    if (!message || message.role === 'system') continue;
    const blocks = Array.isArray(message.content) ? message.content : [];
    if (message.role === 'user') {
      if (message.source?.kind && !['user', 'compact-checkpoint'].includes(message.source.kind)) continue;
      const text = blocks.filter(b => b?.type === 'text' && b.text).map(b => b.text).join('\n').trim();
      if (text && !/^Time sampled while preparing turn\b/i.test(text)) parts.push(`[User]\n${clampMiddle(text, 3200)}`);
    } else if (message.role === 'assistant') {
      const lines = [];
      for (const block of blocks) {
        if (block?.type === 'text' && block.text?.trim()) lines.push(clampMiddle(block.text, 2400));
        else if (block?.type === 'tool-call') lines.push(`Tool call: ${block.name}(${oneLine(block.arguments ?? '', 360)})`);
      }
      if (lines.length) parts.push(`[Assistant]\n${lines.join('\n')}`);
    } else if (message.role === 'tool') {
      const text = blocks.filter(b => b?.type === 'text' && b.text).map(b => b.text).join('\n').trim();
      if (text) parts.push(`[Tool Result${message.isError ? ' (error)' : ''}]\n${clampMiddle(text, 1200)}`);
    }
  }
  let body = parts.join('\n\n');
  const budget = Math.max(4000, maxChars - FALLBACK_COMPACTION_PROMPT.length - 64);
  if (body.length > budget) {
    const marker = '\n\n[... earlier intermediate steps omitted ...]\n\n';
    const head = Math.floor((budget - marker.length) * 0.3);
    const tail = budget - marker.length - head;
    body = `${body.slice(0, head)}${marker}${body.slice(body.length - tail)}`;
  }
  return `${FALLBACK_COMPACTION_PROMPT}\n${body}`;
}

function extractCompactedSummaryBody(text) {
  const end = text.lastIndexOf('</compacted-summary>');
  if (end !== -1) {
    const start = text.lastIndexOf('<compacted-summary>', end);
    if (start !== -1) return text.slice(start + '<compacted-summary>'.length, end).trim();
  }
  return text.trim();
}

function extractPriorRequest(blocks, priorCheckpoint) {
  const quoted = blocks.findLast(b => b?.type === 'text' && typeof b.text === 'string' && b.text.startsWith(REQUEST_HEADING));
  if (quoted) {
    const body = quoted.text.slice(REQUEST_HEADING.length).trim();
    if (body) return body;
  }
  const section = priorCheckpoint.match(/## Primary Request and Intent\s*\n([\s\S]*?)(?:\n## |\s*$)/);
  if (section) {
    const lines = section[1]
      .split('\n')
      .map(line => line.replace(/^\s*-\s*/, '').trim())
      .filter(line => line && line !== '(none)');
    if (lines.length) return lines.join(' | ');
  }
  return '';
}

export function buildExtractiveSummary(messages, maxChars = 6000) {
  let regionChars = 0;
  let priorCheckpoint = '';
  let priorRequest = '';
  const userRequests = [];
  const assistantTexts = [];
  const files = new Set();
  const commands = [];
  const seenCommands = new Set();
  const errors = [];

  for (const message of messages ?? []) {
    if (!message || message.role === 'system') continue;
    const blocks = Array.isArray(message.content) ? message.content : [];
    for (const block of blocks) {
      if (block?.type === 'text' && typeof block.text === 'string') regionChars += block.text.length;
      if (typeof block?.arguments === 'string') regionChars += block.arguments.length;
    }
    if (message.role === 'user') {
      const text = blocks.filter(b => b?.type === 'text' && b.text).map(b => b.text).join('\n').trim();
      if (!text) continue;
      if (message.source?.kind === 'compact-checkpoint') {
        priorCheckpoint = extractCompactedSummaryBody(text);
        const extracted = extractPriorRequest(blocks, priorCheckpoint);
        if (extracted) priorRequest = extracted;
      } else if (!isSyntheticUserMessage(message, text)) {
        userRequests.push(text);
      }
    } else if (message.role === 'assistant') {
      for (const block of blocks) {
        if (block?.type === 'text' && block.text?.trim()) {
          assistantTexts.push(block.text.trim());
        } else if (block?.type === 'tool-call') {
          let parsed;
          try { parsed = typeof block.arguments === 'string' ? JSON.parse(block.arguments) : block.arguments; } catch { }
          if (parsed && typeof parsed === 'object') {
            for (const key of ['path', 'file_path', 'filepath', 'target_file', 'directory', 'cwd']) {
              if (typeof parsed[key] === 'string' && parsed[key].trim()) files.add(parsed[key].trim());
            }
            const cmd = parsed.command ?? parsed.cmd;
            if (typeof cmd === 'string' && cmd.trim()) {
              const line = oneLine(cmd, 140);
              if (!seenCommands.has(line)) {
                seenCommands.add(line);
                commands.push(line);
              }
            }
          }
        }
      }
    } else if (message.role === 'tool') {
      const text = blocks.filter(b => b?.type === 'text' && b.text).map(b => b.text).join('\n').trim();
      if (text && (message.isError || /(?:^|\n)(?:Traceback \(most recent call last\)|Error:|fatal:|\[exit code:\s*[1-9])/.test(text))) {
        errors.push(oneLine(text, 220));
      }
    }
  }

  if (regionChars < 800) return null;
  const limit = Math.min(maxChars, Math.max(600, Math.floor(regionChars * 0.25)));

  const selectedRequests = userRequests.length
    ? (userRequests.length <= 4 ? userRequests : [userRequests[0], ...userRequests.slice(-3)])
    : (priorRequest ? [priorRequest] : []);
  const recentFiles = [...files].slice(-20);
  const recentCommands = commands.slice(-12);
  const recentErrors = errors.slice(-5);
  const recentProgress = assistantTexts.slice(-3).map(text => oneLine(text, 420));

  const sections = [
    '## Primary Request and Intent',
    ...(selectedRequests.length ? selectedRequests.map(req => `- ${oneLine(req, 360)}`) : ['- (none)']),
    '',
    '## Key Technical Concepts',
    ...(recentCommands.length ? recentCommands.map(cmd => `- Command: \`${cmd}\``) : ['- (none)']),
    '',
    '## Files and Code',
    ...(recentFiles.length ? recentFiles.map(file => `- \`${file}\``) : ['- (none)']),
    '',
    '## Errors and Fixes',
    ...(recentErrors.length ? recentErrors.map(err => `- ${err}`) : ['- (none)']),
    '',
    '## Pending Jobs',
    '- (none)',
    '',
    '## Current Work',
    ...(recentProgress.length ? recentProgress.map(item => `- ${item}`) : ['- (none)']),
    '',
    '## Next Step',
    '- Continue directly from the retained recent messages and tool results below.',
    '',
    '## Critical Context',
    ...(priorCheckpoint ? [`- Prior checkpoint excerpt: ${oneLine(priorCheckpoint, 1800)}`] : ['- Earlier turns were condensed via deterministic fallback after local summarizer failure; re-read files if exact older details are needed.']),
  ];

  let summary = sections.join('\n').trim();
  if (summary.length > limit) summary = `${summary.slice(0, limit - 1)}…`;
  return summary;
}

export function createGuardedEngine(Base, budget, backoff, measure, fallback = {}) {
  const active = new WeakMap();
  const deadlines = new WeakMap();
  return class GuardedCompaction extends Base {
    static observeStream(options, next) {
      const deadline = options.purpose === 'compaction' && deadlines.get(options.signal);
      return deadline ? observeSummary(next(), deadline) : next();
    }

    async compactIfNeeded(agent, trigger, signal) {
      const current = trigger === 'pressure' ? await budget(agent, signal) : null;
      if (current && backoff.decision(agent.session, current.tokens, current.window, current.output) !== 'attempt') return null;
      const atHard = current ? current.tokens >= hardCapacityTokens(current.window, current.output) : false;
      const state = { trigger, atHard, window: current?.window, output: current?.output, tokens: current?.tokens,
        short: current && backoff.preferShortSummary(agent.session, current.tokens),
        hadFailure: backoff?.hasFailure?.(agent.session) ?? false };
      active.set(agent.session, state);
      try {
        const result = await super.compactIfNeeded(agent, trigger, signal);
        if (result) backoff?.clear(agent.session);
        return result;
      } catch (error) {
        if (current && !signal?.aborted) backoff.record(agent.session, measure(agent.session).totalTokens, current.window, current.output, state.timedOut);
        throw error;
      } finally {
        active.delete(agent.session);
      }
    }

    async compactNow(agent, signal, sourceCommandId) {
      active.set(agent.session, { trigger: 'manual', atHard: true });
      try {
        const result = await super.compactNow(agent, signal, sourceCommandId);
        if (result) backoff?.clear(agent.session);
        return result;
      } finally {
        active.delete(agent.session);
      }
    }

    async summarize(input, agent, signal) {
      const route = agent.session.requestHeader?.()?.config ?? agent.options;
      if (!localProvider(route?.provider)) return super.summarize(input, agent, signal);
      signal?.throwIfAborted();
      const preserve = result => preserveUserRequest(result, input.messages);
      // Do not prefill the same long history twice on the KV4 worker.
      if (route.provider === ALTERNATE_LOCAL_PROVIDER && route.model === MLX_KV4_MODEL) {
        return preserve(localCheckpoint(input.messages, route));
      }
      let state = active.get(agent.session);
      if (!state) {
        const current = await budget(agent, signal);
        state = { ...current, trigger: 'direct', atHard: current.tokens >= hardCapacityTokens(current.window, current.output) };
      }
      // At capacity, skip another full-context request. If we have not already
      // failed a summary attempt, try the bounded transcript summarizer first so
      // a single large tool result does not force a lossy extractive fallback.
      signal?.throwIfAborted();
      const checkpoint = () => preserve(fallback.extractive?.(input, route) ?? localCheckpoint(input.messages, route));
      const skipFullContext = (state.atHard && state.trigger !== 'manual') || state.trigger === 'context-overflow';
      if (skipFullContext && (!fallback.summarizeTranscript || state.hadFailure)) return checkpoint();
      const short = (skipFullContext || state.short) && !!fallback.summarizeTranscript;
      const firstTokenMs = short ? SUMMARY_IDLE_MS : compactionFirstTokenMs(state.tokens ?? measure(agent.session).totalTokens);
      const deadline = summaryDeadline(signal, fallback.timeoutMs ?? firstTokenMs,
        fallback.timeoutMs ?? (short ? SUMMARY_IDLE_MS : SUMMARY_LIMIT_MS));
      deadlines.set(deadline.signal, deadline);
      try {
        const result = short
          ? await fallback.summarizeTranscript(input, agent, deadline.signal, state, route)
          : await super.summarize(input, agent, deadline.signal);
        deadline.signal.throwIfAborted();
        return preserve(result);
      } catch (primaryError) {
        if (signal?.aborted) throw signal.reason;
        state.timedOut = deadline.signal.aborted || primaryError?.code === 'TIMEOUT' || primaryError?.name === 'TimeoutError';
        const retryable = !state.timedOut && isRetryableSummaryError(primaryError);
        if (!short && retryable && !state.atHard && fallback.summarizeTranscript) {
          try {
            // A shorter retry shares the overall deadline with the initial request.
            deadline.progress();
            const retrySignal = AbortSignal.any([deadline.signal, AbortSignal.timeout(SUMMARY_IDLE_MS)]);
            const result = await fallback.summarizeTranscript(input, agent, retrySignal, state, route);
            retrySignal.throwIfAborted();
            return preserve(result);
          } catch {
            if (signal?.aborted) throw signal.reason;
            fallback.warn?.('Short summary failed. Trying an extractive checkpoint.');
          }
        } else if (!short && !retryable && !state.atHard && !(state.trigger === 'direct' && state.timedOut)) {
          throw primaryError;
        }
        fallback.warn?.('Using an extractive checkpoint after local summarization failed.');
        return checkpoint();
      } finally {
        deadlines.delete(deadline.signal);
        deadline.dispose();
      }
    }
  };
}

// Building a policy does not register a service, change HTTP defaults or start a summary.
export function localCompactionBindings(ctx, Base, { BlockAssembler, LlmError, contentHasImage }, config) {
  const backoff = new CompactionBackoff();
  const budget = async (agent, signal) => {
    const route = agent.session.requestHeader()?.config ?? agent.options;
    if (!localProvider(route.provider)) return null;
    const info = await ctx.llm.resolveModelInfo(route.provider, route.model, signal);
    return { tokens: ctx.tokenMeter.measure(agent.session).totalTokens, window: info.context.contextWindow, output: route.maxTokens ?? info.defaultMaxTokens ?? 8192 };
  };
  const fallback = {
    warn: message => ctx.logger?.warn?.(message),
    summarizeTranscript: async (input, agent, signal, state, route) => {
      const info = await ctx.llm.resolveModelInfo(route.provider, route.model, signal);
      const window = info.context?.contextWindow ?? state.window ?? 32768;
      const policy = config?.modelPolicies?.find(item => item.model === route.model && item.provider === route.provider);
      const maxTokens = policy?.maxTokens ?? localCompactionPolicy(window).maxTokens;
      const maxTranscriptChars = Math.max(12000, Math.min(60000, Math.floor((window - maxTokens) * 1.8)));
      const prompt = buildTranscriptPrompt(input.messages, maxTranscriptChars);
      const assembler = new BlockAssembler();
      const options = {
        provider: route.provider,
        model: route.model,
        messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
        maxTokens,
        sessionId: agent.session.id,
        purpose: 'compaction',
        ...(signal === undefined ? {} : { signal }),
      };
      for await (const chunk of ctx.llm.stream(options)) assembler.push(chunk);
      if (assembler.finish.kind === 'error' || assembler.finish.kind === 'aborted') {
        throw new LlmError(assembler.finish.failure.message, assembler.finish.failure.code, assembler.finish.failure);
      }
      const rawOutput = assembler.blocks();
      if (contentHasImage(rawOutput)) throw new LlmError('compaction summary cannot contain image output', 'UNSUPPORTED_CONTENT');
      const summary = rawOutput.filter(block => block.type === 'text');
      const totalText = summary.map(block => block.text.trim()).join('\n').trim();
      if (!totalText.length || assembler.finish.kind === 'max-tokens') {
        throw new Error('fallback summarization produced no usable text summary content');
      }
      return {
        summary,
        rawOutput,
        llmStreamCall: true,
        provider: route.provider,
        model: route.model,
        maxTokens,
        ...(assembler.usage === undefined ? {} : { usage: assembler.usage }),
      };
    },
    extractive: (input, route) => {
      const text = buildExtractiveSummary(input.messages);
      if (!text) return null;
      return {
        summary: [{ type: 'text', text }],
        provider: route.provider,
        model: route.model,
      };
    },
  };
  const GuardedCompaction = createGuardedEngine(Base, budget, backoff, session => ctx.tokenMeter.measure(session), fallback);
  return { GuardedCompaction, backoff, budget };
}

export async function apply(ctx, config) {
  const root = path.dirname(fileURLToPath(import.meta.url));
  const runtimeDir = path.join(root, '.runtime', 'deepseek-harness');
  const { BasicCompactionEngine } = await import(pathToFileURL(path.join(runtimeDir, 'node_modules', '@deepseek-ai', 'dsh-compaction-basic', 'lib', 'index.js')).href);
  const llm = await import(pathToFileURL(path.join(runtimeDir, 'node_modules', '@deepseek-ai', 'dsh-llm', 'lib', 'index.js')).href);
  const { createUserMessage } = llm;
  const autoContinueCounts = new Map();
  const truncatedSessions = new Set();
  const { GuardedCompaction, backoff, budget } = localCompactionBindings(ctx, BasicCompactionEngine, llm, config);
  ctx.on('llm/stream', (options, next) => {
    const stream = GuardedCompaction.observeStream(options, next);
    if (options.purpose || !localProvider(options.provider) || !options.sessionId) return stream;
    const id = options.sessionId;
    return normalizeRecoverableMaxTokens(
      stream,
      () => (autoContinueCounts.get(id) ?? 0) < MAX_CONSECUTIVE_AUTO_CONTINUES,
      () => truncatedSessions.add(id),
    );
  });
  await ctx.plugin(GuardedCompaction, config);
  ctx.on('agent/status', ({ agent, status }) => {
    if (status === 'idle') {
      backoff.clear(agent.session);
      autoContinueCounts.delete(agent.session.id);
      truncatedSessions.delete(agent.session.id);
    }
  });
  ctx.on('session/event', (session, event) => {
    if (event.type === 'tool/call') {
      autoContinueCounts.delete(session.id);
      truncatedSessions.delete(session.id);
    }
  });
  ctx.on('agent/turn-stopping', async ({ agent, turn, signal }) => {
    if (signal?.aborted || isShellLoopWrapUp(signal)) return;
    const current = await budget(agent, signal);
    if (!current) return;
    const id = agent.session.id;
    const wasTruncated = truncatedSessions.delete(id);
    const last = latestTurnAssistantEvent(agent.session, turn);
    const reason = shouldAutoContinueAssistant(last, current.output) ?? (wasTruncated ? 'max-tokens' : null);
    if (!reason) {
      autoContinueCounts.delete(id);
      return;
    }
    const count = autoContinueCounts.get(id) ?? 0;
    if (count >= MAX_CONSECUTIVE_AUTO_CONTINUES) {
      ctx.logger?.warn?.(`auto-continue limit (${MAX_CONSECUTIVE_AUTO_CONTINUES}) reached after ${reason}; allowing turn to close`);
      return;
    }
    autoContinueCounts.set(id, count + 1);
    ctx.logger?.info?.(`auto-continuing local turn ${turn} (${reason}, attempt ${count + 1}/${MAX_CONSECUTIVE_AUTO_CONTINUES})`);
    agent.steer(createUserMessage({
      content: [{ type: 'text', text: autoContinuePrompt(reason) }],
      source: { kind: 'ollamaforge-auto-continue', reason },
    }));
  });
  // Registered after upstream's listener: a hard-limit error is not swallowed by
  // its "warn and continue" catch. Existing history remains fully recoverable.
  ctx.on('agent/pre-step', async ({ agent, signal }, next) => {
    const current = await budget(agent, signal);
    if (current && backoff.decision(agent.session, current.tokens, current.window, current.output) === 'stop') {
      throw new Error('Local context is near capacity after an unsuccessful reduction. Preserved the session; refusing repeated compaction.');
    }
    return next();
  });
}
