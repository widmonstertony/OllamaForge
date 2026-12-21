window.__ModuleLoader__.load({
  id: 'ollamaforge-harness-progress',
  factory(require) {
    const { createElement, useEffect, useState } = require('react');
    const STALE_MS = 90_000;
    const STATUS = {
      starting: '准备处理当前请求', waiting: '等待模型输出', generating: '正在接收模型输出',
      compacting: '正在整理对话上下文', retrying: '等待重试模型请求',
      tools: '正在执行工具', approval: '等待你的授权', question: '等待你的回答',
      completed: '本轮已结束', error: '本轮失败', blocked: '本轮受阻', aborted: '本轮已停止',
      interrupted: '本轮运行中断', 'max-tokens': '本轮达到模型输出上限', forked: '本轮已结束',
    };
    const TOOL = {
      bash: '运行命令', pwsh: '运行命令', read: '读取文件', write: '写入文件', edit: '编辑文件',
      apply_patch: '修改文件', ask_user_question: '等待你的回答',
    };

    function shortText(text) {
      return typeof text === 'string' ? text.slice(0, 480)
        .replace(/https?:\/\/\S+/gi, '[链接]')
        .replace(/\b(?:Bearer\s+|(?:api[_-]?key|token|password|secret)\s*[:=]\s*['"]?)[^\s'";,]+/gi, '[已隐藏]')
        .replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 160) : '';
    }

    function describeCall(data) {
      let args = data.arguments;
      if (typeof args === 'string') {
        try { args = JSON.parse(args); } catch { args = {}; }
      }
      const target = typeof args?.file_path === 'string' ? args.file_path.split(/[/\\]/).at(-1) : '';
      const command = typeof args?.command === 'string' ? args.command : '';
      const building = /\bxcodebuild\b/.test(command);
      const platform = /\b(?:iPhoneOS|platform=iOS)\b/i.test(command) ? 'iPhone'
        : /\b(?:AppleTVOS|platform=tvOS)\b/i.test(command) ? 'Apple TV' : 'Xcode';
      const label = building ? `编译 ${platform}` : TOOL[data.name] ?? `调用工具 ${shortText(data.name)}`;
      const detail = shortText(target || args?.description);
      return { label: detail ? `${label} · ${detail}` : label, building, platform,
        editing: ['write', 'edit', 'apply_patch'].includes(data.name), question: data.name === 'ask_user_question' };
    }

    function summarizeProgress(entries) {
      const first = entries.findLastIndex(({ event }) => event.type === 'turn/start');
      if (first === -1) return null;
      const opening = entries[first].event;
      const state = { phase: 'starting', started: opening.time, activityAt: opening.time, finished: 0,
        edits: 0, writtenAt: 0, hasReply: false, step: 0, builds: new Map(), tools: new Map(), approvals: new Map() };
      const phase = (name, event) => {
        if (state.phase !== name) state.phaseSince = event.time;
        state.phase = name;
        state.activityAt = Math.max(state.activityAt, event.time);
      };
      for (let i = first + 1; i < entries.length; i++) {
        const { event } = entries[i];
        const d = event.data ?? {};
        if (d.turn != null && d.turn !== opening.data.turn) continue;
        if (state.end) break;
        switch (event.type) {
          case 'user/message':
            if (d.source?.kind === 'ollamaforge-stop-continuation') state.earlyStops = (state.earlyStops ?? 0) + 1;
            if (d.source?.kind === 'ollamaforge-resume') state.resumed = true;
            break;
          case 'step/start':
            state.step = d.step;
            phase('waiting', event);
            break;
          case 'compaction/start':
            state.compaction = { id: d.compactionId, start: event.time };
            state.lastCompaction = null;
            phase('compacting', event);
            break;
          case 'compaction/summary':
            if (state.compaction && state.compaction.id === d.compactionId) {
              state.compaction.saved = true;
              state.compaction.tokens = d.usage?.outputTokens;
            }
            break;
          case 'compaction/end': {
            const current = state.compaction;
            if (current && current.id !== d.compactionId) break;
            if (current && (d.error || current.saved)) {
              state.lastCompaction = { ...current, failed: Boolean(d.error), elapsed: event.time - current.start };
            }
            state.compaction = null;
            phase('starting', event);
            break;
          }
          case 'llm/retry':
            if (d.failure?.code === 'OLLAMAFORGE_STALL') state.stallRetry = true;
            if (d.failure?.code === 'OLLAMAFORGE_ROUTER_RECOVERED') state.routerRecovered = true;
            state.retryReason = shortText(d.reason?.message ?? d.failure?.message ?? d.reason);
            phase('retrying', event);
            break;
          case 'llm/retry-started': phase('waiting', event); break;
          case 'assistant/live-chunk':
            if (d.step === state.step && ['waiting', 'generating', 'retrying'].includes(state.phase)) phase('generating', event);
            break;
          case 'assistant/message':
            state.hasReply = d.message?.content?.some(part => part.type === 'text' && part.text?.trim()) ?? false;
            phase('generating', event);
            break;
          case 'tool/call': {
            const call = describeCall(d);
            state.tools.set(d.callId, call);
            phase(call.question ? 'question' : 'tools', event);
            break;
          }
          case 'approval/asked':
            state.approvals.set(d.id, shortText(d.reason));
            phase('approval', event);
            break;
          case 'approval/decided':
            state.approvals.delete(d.id);
            phase(state.tools.size ? 'tools' : 'starting', event);
            break;
          case 'tool/result': {
            const id = d.message?.toolCallId;
            const call = state.tools.get(id);
            if (!call) break;
            state.tools.delete(id);
            const output = d.message.content?.find(part => part.type === 'text')?.text ?? '';
            const text = output.length > 24_000 ? `${output.slice(0, 8000)}\n${output.slice(-16_000)}` : output;
            const failedBuild = call.building && /^\s*\*\* BUILD FAILED \*\*/m.test(text);
            const passedBuild = call.building && /^\s*\*\* BUILD SUCCEEDED \*\*/m.test(text) && !failedBuild;
            const failed = d.message.isError === true || failedBuild;
            state.finished++;
            state.last = { label: call.label, time: event.time, failed };
            if (!failed && call.editing) { state.edits++; state.writtenAt = event.time; }
            if (call.building && (failed || passedBuild)) {
              const diagnostic = text.match(/\berror:\s*([^\r\n]+)/i)?.[1];
              state.builds.set(call.platform, { failed, time: event.time, reason: shortText(diagnostic ?? d.error?.reason ?? d.error?.code) });
            } else if (failed) {
              state.lastFailure = { label: call.label, reason: shortText(d.error?.reason ?? d.error?.code ?? text.split('\n', 1)[0]) };
            }
            phase(state.tools.size ? 'tools' : 'starting', event);
            break;
          }
          case 'turn/end':
            state.end = d.reason?.kind ?? 'interrupted';
            state.endReason = shortText(d.reason?.error?.message ?? d.reason?.error?.code);
            phase(state.end, event);
            break;
        }
      }
      return state;
    }

    function duration(ms) {
      const seconds = Math.max(0, Math.floor(ms / 1000));
      return seconds < 60 ? `${seconds} 秒` : `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`;
    }

    function progressLines(state, running, now) {
      if (!state) return [];
      const ended = state.end != null;
      const active = running && !ended;
      const header = STATUS[state.phase] ?? '本轮状态未知';
      const tool = state.tools.values().next().value;
      let primary = ended ? header : active ? header : '本轮状态尚待确认';
      if (active) {
        if (state.step) primary += ` · 第 ${state.step} 步`;
        if (tool && ['tools', 'question', 'approval'].includes(state.phase)) primary += ` · ${tool.label}`;
        primary += ` · 当前阶段 ${duration(now - (state.phaseSince ?? state.started))}`;
      }
      const lines = [state.resumed ? '异常恢复后自动续跑 · ' + primary : primary];
      if (state.earlyStops) lines.push(`模型提前结束，已在原任务中自动续跑 ${state.earlyStops} 次。`);
      if (state.routerRecovered) lines.push('本地路由已恢复，已在原步骤自动重试一次。');
      else if (state.stallRetry) lines.push('检测到推理停滞，已在原步骤自动重试一次。');
      if (active && state.phase === 'compacting') {
        lines.push(now - state.phaseSince >= 600_000
          ? '整理上下文已超过 10 分钟，仍未收到结束事件，请检查模型服务状态。'
          : '整理期间不逐条显示摘要输出，可能需要几分钟。无需重复发送“继续”。');
      } else if (active && now - state.activityAt >= STALE_MS) {
        lines.push(`已 ${duration(now - state.activityAt)} 没收到新的进度，当前无法确认模型或工具是否仍在推进。`);
      }
      const compact = state.lastCompaction;
      if (compact) {
        const tokens = !compact.failed && Number.isSafeInteger(compact.tokens) ? `，输出 ${compact.tokens} token` : '';
        lines.push(`最近一次上下文整理${compact.failed ? '未成功' : '已完成'}，耗时 ${duration(compact.elapsed)}${tokens}。`);
      }
      if (active && state.phase === 'approval') {
        const reason = state.approvals.values().next().value;
        if (reason) lines.push(reason);
      }
      if (active && state.phase === 'retrying' && state.retryReason) lines.push(state.retryReason);
      if (state.endReason) lines.push(state.endReason);
      if (state.last) lines.push(`最近完成 · ${state.last.label}${state.last.failed ? '（失败）' : ''}。已完成 ${state.finished} 次工具调用，写入或编辑成功 ${state.edits} 次。`);
      for (const [platform, build] of state.builds) {
        const status = build.failed ? '失败' : state.writtenAt > build.time ? '曾通过，此后有改动，待重编' : '通过';
        lines.push(`${platform} 编译${status}${build.reason ? ` · ${build.reason}` : ''}`);
      }
      if (state.lastFailure) lines.push(`最近工具失败 · ${state.lastFailure.label}${state.lastFailure.reason ? ` · ${state.lastFailure.reason}` : ''}`);
      if (ended && !state.hasReply) lines.push('本轮尚无文字结论。');
      return lines;
    }

    function ProgressDock({ progressFeed, session: { running } }) {
      const [state, setState] = useState(null);
      const [now, setNow] = useState(Date.now);
      useEffect(() => {
        let timer;
        const refresh = () => {
          timer = undefined;
          setState(summarizeProgress(progressFeed.getSnapshot().entries));
          setNow(Date.now());
        };
        const unsubscribe = progressFeed.subscribe(() => { timer ??= setTimeout(refresh, 700); });
        refresh();
        return () => { clearTimeout(timer); unsubscribe(); };
      }, [progressFeed]);
      useEffect(() => {
        if (!running) return;
        const interval = setInterval(() => setNow(Date.now()), 5000);
        return () => clearInterval(interval);
      }, [running]);
      const lines = progressLines(state, running, now);
      if (!lines.length) return null;
      const style = { margin: '0 0 6px', padding: '8px 12px', fontSize: '12px', lineHeight: 1.5,
        border: '1px solid var(--dsw-alias-border-l2, #b4b9c5)', borderRadius: 10, overflowWrap: 'anywhere' };
      return createElement('section', { 'aria-label': 'Harness 运行进度', style },
        createElement('strong', null, lines[0]),
        ...lines.slice(1).map((line, index) => createElement('div', { key: index }, line)));
    }

    function apply(ctx) {
      const slot = 'conversation.input.dock';
      ctx.slots.inject(slot, () => ctx.slots.register({ name: slot, id: 'ollamaforge-progress', order: -10,
        inject(sessionId) {
          return { progressFeed: ctx.sessions.binding(sessionId).eventSource };
        },
      }, ProgressDock));
    }

    return { inject: ['slots', 'sessions'], apply, summarizeProgress, progressLines };
  },
});
