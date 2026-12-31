window.__ModuleLoader__.load({
  id: 'ollamaforge-harness-progress',
  factory(require) {
    const { createElement, useEffect, useState, useRef } = require('react');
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
      const missing = data.name === 'bash' ? ['command','description'].filter(k => typeof args?.[k] !== 'string' || !args[k].trim()) : [];
      return { missing, label: detail ? `${label} · ${detail}` : label, building, platform,
        editing: ['write', 'edit', 'apply_patch'].includes(data.name), question: data.name === 'ask_user_question' };
    }

    function summarizeProgress(entries) {
      const first = entries.findLastIndex(({ event }) => event.type === 'turn/start');
      if (first === -1) return null;
      const opening = entries[first].event;
      const state = { phase: 'starting', started: opening.time, activityAt: opening.time, finished: 0,
        edits: 0, writtenAt: 0, hasReply: false, step: 0, builds: new Map(), tools: new Map(), approvals: new Map() };
      let previousCommand, consecutive=0;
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
            let args=d.arguments;
            if(typeof args==='string'){try{args=JSON.parse(args)}catch{args=null}}
            const key=d.name==='bash' && args?.command ? JSON.stringify([args.cwd,args.command]) : null;
            consecutive=key && key===previousCommand ? consecutive+1 : 1;
            previousCommand=key;
            if(consecutive>=3) state.longestRepeat=Math.max(state.longestRepeat||0,consecutive);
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
              const reason=shortText(d.error?.reason ?? d.error?.code ?? text.split('\n', 1)[0]);
              const invalid = /INVALID_ARGS|invalid arguments/i.test(reason);
              state.lastFailure = { step:d.step ?? state.step, label: call.label, invalid,
                reason: invalid ? '参数错误，'+(call.missing.length ? '缺少 '+call.missing.join('、') : '请检查工具参数格式') : reason };
            }
            if(!failed && state.lastFailure?.invalid && d.message && call.label.startsWith('运行命令')) state.lastFailure.recovered=true;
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
      if (state.end==='completed' && !state.hasReply) primary='模型空回复，本轮未确认完成';
      const lines = [state.resumed ? '异常恢复后自动续跑 · ' + primary : primary];
      if (state.earlyStops) lines.push(`模型提前结束，已在原任务中自动续跑 ${state.earlyStops} 次。`);
      if (state.routerRecovered) lines.push('本地路由已恢复，已在原步骤自动重试一次。');
      else if (state.stallRetry) lines.push('检测到推理停滞，已在原步骤自动重试一次。');
      if(state.longestRepeat)lines.push('同一命令最多连续请求 '+state.longestRepeat+' 次。');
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
      if (state.lastFailure) lines.push(`第 ${state.lastFailure.step} 步${state.lastFailure.recovered ? '曾失败，后续命令已能执行' : '工具失败'} · ${state.lastFailure.label}${state.lastFailure.reason ? ` · ${state.lastFailure.reason}` : ''}`);
      if (ended && !state.hasReply) lines.push('本轮尚无文字结论。请勿将工具调用次数当作任务完成。');
      return lines;
    }

    // A single automatic reduction may emit several contiguous SDK checkpoints.
    // Keep the actual sidebar buttons and the append-only event feed unchanged.
    function reductionBatches(entries) {
      const batches=[];
      let row=null, group=null;
      for(const {event:e} of entries){
        const d=e.data??{}, id=d.compactionId;
        if(e.type==='compaction/start' && id && !d.sourceCommandId){
          if(row || !group || e.time-group.time>1500 || e.seq!==group.end+1) group=null;
          row={id}; continue;
        }
        if(row && e.type==='compaction/summary' && id===row.id && Array.isArray(d.shadowedSeqs) && Number.isSafeInteger(d.shadowedTokenCount)){
          row.items=d.shadowedSeqs.length; row.tokens=d.shadowedTokenCount;continue;
        }
        if(row && e.type==='user/message' && d.source?.kind==='compact-checkpoint' && d.source.compactionId===row.id && !d.source.sourceCommandId){
          row.seq=e.seq;continue;
        }
        if(row && e.type==='compaction/end' && id===row.id && !d.error && Number.isSafeInteger(row.seq) && row.items>0){
          if(!group){group={seqs:[],items:0,tokens:0};batches.push(group)}
          group.seqs.push(row.seq); group.items+=row.items; group.tokens+=row.tokens;
          group.time=e.time;group.end=e.seq;row=null;continue;
        }
        row=group=null;
      }
      return batches.filter(b=>b.seqs.length>1);
    }
    function foldSummaries(root,feed){
      let groups=[],timer,frame;
      const folded=new Map(),headers=new Map(),opened=new Set();
      const show=row=>{const saved=folded.get(row);if(saved){row.style.setProperty('display',...saved);folded.delete(row)}};
      function refresh(){
        frame=undefined;
        const hide=new Set(),alive=new Set();
        if(groups.length){
          const nodes=new Map();
          for(const button of root.querySelectorAll('button[data-compaction-seq]')){
            const row=button.closest('[data-chat-flow-kind="compaction"]');
            if(row && row.closest('[data-conversation-session]')===root)nodes.set(Number(button.dataset.compactionSeq),row);
          }
          for(const g of groups){
            const rows=g.seqs.map(s=>nodes.get(s)).filter(Boolean);
            if(!rows.length)continue;
            const first=rows[0],key=g.seqs[0],expanded=opened.has(key);
            let button=headers.get(key);
            if(!button){
              button=document.createElement('button');
              button.type='button'; button.dataset.ollamaBatch=String(key);
              button.style.cssText='font:inherit;font-size:13px;color:inherit;background:transparent;border:0;text-align:left;cursor:pointer;padding:8px 4px;line-height:1.6;';
              button.onclick=()=>{if(opened.has(key))opened.delete(key);else opened.add(key);refresh()};
              headers.set(key,button);
            }
            const text='上下文已压缩 · '+g.items+' 条历史记录 · 约 '+g.tokens.toLocaleString('en-US')+' tokens　'+(expanded?'收起':'展开 '+g.seqs.length+' 段摘要');
            if(button.textContent!==text)button.textContent=text;
            button.setAttribute('aria-expanded',String(expanded));
            if(first.previousElementSibling!==button)first.before(button);
            alive.add(key);
            if(!expanded)for(const row of rows)hide.add(row);
          }
        }
        for(const row of folded.keys())if(!hide.has(row))show(row);
        for(const row of hide)if(!folded.has(row)){
          folded.set(row,[row.style.getPropertyValue('display'),row.style.getPropertyPriority('display')]);
          row.style.setProperty('display','none','important');
        }
        for(const [key,button] of headers)if(!alive.has(key)){button.remove();headers.delete(key)}
      }
      function schedule(){if(frame===undefined)frame=requestAnimationFrame(refresh)}
      function load(){
        timer=undefined;
        groups=reductionBatches(feed.getSnapshot().entries);
        schedule();
      }
      const observer=new MutationObserver(changes=>{
        if(!groups.length)return;
        for(const change of changes)for(const node of [...change.addedNodes,...change.removedNodes]){
          if(node.nodeType===1 && (node.matches('[data-compaction-seq],[data-ollama-batch]') || node.querySelector('[data-compaction-seq]'))){schedule();return}
        }
      });
      observer.observe(root,{childList:true,subtree:true});
      const unsubscribe=feed.subscribe(()=>{timer??=setTimeout(load,350)});
      load();
      return ()=>{
        clearTimeout(timer);cancelAnimationFrame(frame);unsubscribe();observer.disconnect();
        for(const row of folded.keys())show(row);
        for(const b of headers.values())b.remove();
      };
    }

    function ProgressDock({ progressFeed, progressSessionId, session: { running } }) {
      useEffect(()=>{
        if(typeof document==='undefined'||!progressSessionId)return;
        const roots=Array.from(document.querySelectorAll('[data-conversation-session]')).filter(n=>n.dataset.conversationSession===progressSessionId);
        const disposers=roots.map(n=>foldSummaries(n,progressFeed));
        return ()=>disposers.forEach(f=>f());
      },[progressFeed,progressSessionId]);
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


    const WX_URL = '/ollamaforge/wechat-inbox';
    const WX_SEEN = 'ollamaforge.wx.lastViewed.v1';
    const WX_STATUS = { online: '实时接收中', offline: '连接已断开，等待重连', connecting: '正在连接微信',
      waiting: '等待微信接收服务', error: '接收异常，正在重试', disconnected: '与本机连接中断，正在重连' };
    const WX_TYPE = { image:'图片', audio:'语音', video:'视频', file:'文件', other:'非文字消息' };
    const wxStyle = [
      '.of-wx {font:inherit; color:inherit; cursor:pointer; border:0; background:transparent;}',
      '.of-wx:hover {background:color-mix(in srgb, currentColor 7%, transparent);}',
      '.of-wx-trigger {display:flex;align-items:center;gap:9px;position:relative;min-height:34px;border-radius:9px;font-size:14px;white-space:nowrap;flex-shrink:0;}',
      '.of-wx-count {background:#087a51;color:white;line-height:18px;padding:0 6px;border-radius:10px;font-size:11px;font-variant-numeric:tabular-nums;}',
      '.of-wx-dialog {color-scheme:light;--wx-bg:#fff;--wx-text:#202823;--wx-muted:#606c66;--wx-line:#e7ede9;--wx-green:#06704a;--wx-soft:#e7f6ee;color:var(--wx-text);background:var(--wx-bg);border:1px solid var(--wx-line);border-radius:20px;box-shadow:0 16px 80px #05160e26;margin:auto;padding:0;max-width:calc(100vw - 24px);width:520px;max-height:85dvh;font:14px/1.5 -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;text-align:left;}',
      '.of-wx-dialog[open] {display:flex;flex-direction:column;} .of-wx-dialog::backdrop {background:#101c214d;}',
      '@media(prefers-color-scheme:dark){.of-wx-dialog {color-scheme:dark;--wx-bg:#202423;--wx-text:#edf3ef;--wx-muted:#adbbb2;--wx-line:#36403b;--wx-green:#78e3ab;--wx-soft:#194534;}}',
      '.of-wx-header {padding:20px 22px 14px;display:flex;align-items:start;justify-content:space-between;}',
      '.of-wx-tabs {padding:0 20px 14px;display:flex;align-items:center;gap:4px;}',
      '.of-wx-tabs button {padding:5px 10px;border-radius:8px;white-space:nowrap;font-size:13px;}',
      '.of-wx-tabs button[aria-pressed=true] {color:var(--wx-green);background:var(--wx-soft);font-weight:600;}',
      '.of-wx-list {overflow-y:auto;overscroll-behavior:contain;min-height:125px;max-height:54dvh;padding:0 22px;border-block:1px solid var(--wx-line);}',
      '.of-wx-item {display:flex;padding:15px 0;gap:12px;align-items:start;} .of-wx-item+.of-wx-item {border-top:1px solid var(--wx-line);}',
      '.of-wx-icon {border-radius:11px;background:var(--wx-soft);color:var(--wx-green);font-size:14px;font-weight:600;flex:0 0 36px;text-align:center;line-height:36px;}',
      '.of-wx-title {font-size:14px;line-height:20px;display:flex;align-items:baseline;gap:7px;} .of-wx-title b {overflow:hidden;white-space:nowrap;text-overflow:ellipsis;}',
      '.of-wx-sub {font-size:12px;color:var(--wx-muted);} .of-wx-preview {overflow-wrap:anywhere;line-height:1.6;margin-top:3px;white-space:normal;user-select:text;}',
      '.of-wx-title time {margin-left:auto;white-space:nowrap;font-variant-numeric:tabular-nums;} .of-wx-footer {padding:12px 22px;}',
    ].join('\n');

    function WeChatInbox({wide}) {
      const h = createElement;
      const [state, setState] = useState(null);
      const [open, setOpen] = useState(false);
      const [tab, setTab] = useState('全部');
      const [feed, setFeed] = useState(null);
      const [failed, setFailed] = useState(false);
      const [seen, setSeen] = useState(() => {
        try { const value=localStorage.getItem(WX_SEEN); return value===null ? null : Number(value); }
        catch { return null; }
      });
      const dialog = useRef(null);
      function viewThrough(seq) {
        setSeen(seq);
        try { localStorage.setItem(WX_SEEN,String(seq)); } catch {}
      }
      useEffect(()=>{
        if(typeof EventSource==='undefined')return;
        const stream = new EventSource(WX_URL);
        stream.onmessage = message => {
          try {
            const next = JSON.parse(message.data);
            if(next.status==='disabled') {stream.close(); setState(null);return;}
            setState(next);
          } catch {setState(prev=>prev && {...prev,status:'error'});}
        };
        stream.onerror = ()=>setState(prev=>prev && {...prev,status:'disconnected'});
        const sync = e=>{ if(e.key===WX_SEEN && e.newValue!==null)setSeen(Number(e.newValue)); };
        window.addEventListener('storage',sync);
        return ()=>{stream.close();window.removeEventListener('storage',sync);};
      },[]);
      const revision=state?.revision;
      useEffect(()=>{
        if(revision>0 && (seen===null || seen>revision))viewThrough(revision);
      },[revision,seen]);
      useEffect(()=>{
        if(!open)return;
        const el=dialog.current;
        if(el && !el.open)el.showModal();
        return ()=>{if(el?.open)el.close();};
      },[open]);
      useEffect(()=>{
        if(!open){ setFeed(null);setFailed(false);return; }
        const controller=new AbortController();
        let timer;
        async function refresh(){
          try {
            const response=await fetch(WX_URL,{cache:'no-store',redirect:'error',signal:controller.signal});
            if(!response.ok)throw Error();
            const next=await response.json();
            if(!Array.isArray(next.items) || controller.signal.aborted)return;
            setFeed(next);
            setFailed(false);
            if(next.revision>0)viewThrough(next.revision);
          } catch {
            if(!controller.signal.aborted){setFailed(true);timer=setTimeout(refresh,4500);}
          }
        }
        void refresh();
        return ()=>{controller.abort();clearTimeout(timer);};
      },[open,revision,state?.count,state?.status]);
      if(!state)return null;
      const unread=seen===null ? 0 : Math.max(0,Math.min(state.count,revision-seen));
      const mentioned=unread>0 && state.lastMention>seen;
      const label='微信收件箱'+(unread?'，'+unread+' 条新消息':'');
      const rows=(feed?.items||[]).filter(item=>tab==='全部'||(tab==='@我'?item.mention:
        tab==='群聊'?item.group:!item.group)).reverse();
      const status=WX_STATUS[state.status]||'等待连接';
      const stamp = ms => new Date(ms).toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
      function row(item) {
        const time=stamp(item.at);
        const day=new Date(item.at).toDateString()===new Date().toDateString()?'':'昨天 ';
        return h('article',{className:'of-wx-item',key:item.seq},
          h('span',{className:'of-wx-icon'},item.group?'群':'私'),
          h('div',{style:{flex:1,minWidth:0}},
            h('div',{className:'of-wx-title'},h('b',null,item.title),
              item.mention?h('strong',{style:{color:'var(--wx-green)',whiteSpace:'nowrap'}},'@我'):null,
              h('time',{className:'of-wx-sub'},day+time)),
            h('div',{className:'of-wx-preview'},item.sender?h('span',{style:{color:'var(--wx-muted)'}},item.sender+' · '):null,
              item.preview||('['+(WX_TYPE[item.kind]||'消息')+']'))));
      }
      return h('div',{'data-ollamaforge-wechat':'',style:{minWidth:0}},
        h('style',null,wxStyle),
        h('button',{type:'button',className:'of-wx of-wx-trigger',title:label+' · '+status,
          'aria-label':label,'aria-haspopup':'dialog',onClick:()=>setOpen(true),
          style:{padding:wide?'6px 10px':'5px',margin:wide?'2px 0':'2px auto'}},
          h('svg',{width:20,height:20,viewBox:'0 0 24 24',fill:'none','aria-hidden':true},
            h('path',{d:'M5.5 15.6A7.3 7.3 0 0 1 2 9.7C2 5.8 6 3 10.6 3s8.3 2.7 8.3 6.7-3.6 7-8.3 7c-.8 0-1.4-.1-2.1-.2L4 19Z',fill:state.status==='online'?'#10a66d':'#87928e'}),
            h('path',{d:'M21 18.3a5 5 0 0 0 1.6-3.6c0-3.1-3-5.3-6.5-5.3s-6.3 2.2-6.3 5.3 2.9 5.4 6.3 5.4c.6 0 1.2-.1 1.8-.2l3.9 1.8Z',fill:state.status==='online'?'#08764e':'#666f6d',stroke:'white',strokeWidth:1.2}),
            ...[[7.6,8.8],[12.4,8.8],[14.1,14.5],[18.3,14.5]].map(([cx,cy])=>h('circle',{key:cx,cx,cy,r:1,fill:'white'}))),
          wide?'微信收件箱':null,unread?h('span',{className:'of-wx-count',
            style:{...(wide?{}:{position:'absolute',top:-3,right:-6}),...(mentioned?{background:'#c3482e'}:{})}},
            (mentioned?'@ ':'')+(unread>99?'99+':unread)):null),
        h('dialog',{className:'of-wx-dialog',ref:dialog,'aria-label':'微信收件箱',onClose:()=>setOpen(false),
            onClick:e=>{if(e.target===dialog.current && e.target.tagName==='DIALOG'){
              const b=e.target.getBoundingClientRect();
              if(e.clientX<b.left||e.clientX>b.right||e.clientY<b.top||e.clientY>b.bottom)setOpen(false);
            }}},
          h('div',{className:'of-wx-header'},
            h('div',null,h('strong',{style:{fontSize:19}},'微信收件箱'),
              h('div',{className:'of-wx-sub',style:{marginTop:4}},status,state.heartbeat?' · 上次连接 '+stamp(state.heartbeat):'')),
            h('button',{type:'button',className:'of-wx','aria-label':'关闭微信收件箱',
              style:{fontSize:23,lineHeight:'30px',width:30,borderRadius:8},onClick:()=>setOpen(false)},'×')),
          h('div',{className:'of-wx-tabs'},...['全部','私聊','群聊','@我'].map(t=>h('button',{type:'button',key:t,
            className:'of-wx','aria-pressed':tab===t,onClick:()=>setTab(t)},t))),
          state.gap||failed?h('p',{className:'of-wx-sub',style:{margin:'0 22px 12px'}},failed?'刷新失败，正在重试。':'部分历史消息可能缺失，请以微信为准。'):null,
          h('div',{key:tab,className:'of-wx-list'},rows.length?rows.map(row):
            h('p',{className:'of-wx-sub',style:{textAlign:'center',margin:'50px 0'}},!feed?'正在读取本机记录…':{
              '全部':'近 24 小时暂无消息','私聊':'近 24 小时暂无私聊消息','群聊':'近 24 小时暂无群消息','@我':'近 24 小时没有人 @你',
            }[tab])),
          h('div',{className:'of-wx-sub of-wx-footer'},'仅显示最近 24 小时的 200 条预览，查看不会更改微信已读状态。')));
    }

    function apply(ctx) {
      if (typeof document !== 'undefined' && /^(127\.0\.0\.1|localhost|\[::1\])$/.test(window.location.hostname)) {
        const wx = 'sidebar.footer.action';
        ctx.slots.inject(wx, () => ctx.slots.register({ name: wx, id: 'ollamaforge-wechat', order: -15 }, WeChatInbox));
      }
      const slot = 'conversation.input.dock';
      ctx.slots.inject(slot, () => ctx.slots.register({ name: slot, id: 'ollamaforge-progress', order: -10,
        inject(sessionId) {
          return { progressSessionId: sessionId, progressFeed: ctx.sessions.binding(sessionId).eventSource };
        },
      }, ProgressDock));
    }

    return { inject: ['slots', 'sessions'], apply, summarizeProgress, progressLines, reductionBatches, foldSummaries };
  },
});
