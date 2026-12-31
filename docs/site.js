const el = id => document.getElementById(id);
const url = new URL(location.href);
let zh = (url.searchParams.get('lang') || navigator.language).startsWith('zh');
let tab = 'brief', mac = true;
const samples = {
  brief: [
    ['What needs my attention today?', '08:00  /  JARVIS', 'Two decisions today. Confirm the workshop headcount by 10. The venue moved to Room B. Your supplier needs a delivery date by 3 pm.', 'Private briefing · Requires inbox access and scheduling.'],
    ['今天有什么事需要我处理？','08:00  /  JARVIS','有两件事。上午 10 点前确认活动人数，地点改到了 B 厅。下午 3 点前给供应商回复送货日期。','私人晨报示例 · 需要另接收件箱和定时任务。']
  ],
  wechat: [
    ['What did I miss in the last eight hours?', '11:20  /  JARVIS', 'The hike now starts at 9 on Sunday. The organizer needs a headcount tonight. Nobody has confirmed a ride yet.', 'Private group digest · Requires a separate WeChat device bridge.'],
    ['最近八小时，徒步群有什么我错过的？','11:20  /  JARVIS','集合时间改到周日早上 9 点。领队今晚要统计人数，拼车还没定。你只需要先确认去不去。','群聊摘要示例 · 需要单独配置微信设备桥。']
  ],
  qq: [
    ['Draft a reply. I can make Sunday and have two seats.', '11:25  /  JARVIS', '“Count me in for Sunday at 9. I can take two people. Who needs a ride?”', 'QQ direct chat · Draft only. Nothing was sent to the group.'],
    ['帮我拟一句回复，周日能去，车上还有两个空位。','11:25  /  JARVIS','“周日早上 9 点我能到。车里还能坐两个人，有谁要一起走吗？”','QQ 私聊示例 · 只生成草稿，未发到群里。']
  ]
};
const translations = [...document.querySelectorAll('[data-zh]')].map(node => [node, node.textContent]);
const base = el('commands').textContent.split('\n').slice(0, -1);
function render() {
  document.documentElement.lang = zh ? 'zh-CN' : 'en';
  document.title = zh ? 'OllamaForge · 你的私人助理' : 'OllamaForge · Your personal AI assistant';
  translations.forEach(([node, en]) => { node.textContent = zh ? node.dataset.zh : en; });
  el('lang').textContent = zh ? 'English' : '中文';
  el('readme').href = 'https://github.com/widmonstertony/OllamaForge' + (zh ? '/blob/main/README.zh-CN.md' : '#readme');
  for (const id of Object.keys(samples)) el(id).setAttribute('aria-pressed',String(id===tab));
  for (const id of ['mac','win']) el(id).setAttribute('aria-pressed',String((id==='mac')===mac));
  ['ask','when','answer','explain'].forEach((id,i)=>{ el(id).textContent=samples[tab][Number(zh)][i]; });
  el('prereq').textContent = mac
    ? (zh ? '准备 Git、Node.js 24 LTS 和已启动的本地模型。双击 macos/JARVIS.command，查看现有助理或安装独立实例。' : 'Install Git and Node.js 24 LTS and start a local model. Double-click macos/JARVIS.command to check your assistant or install an independent one.')
    : (zh ? '准备 Git、Node.js 24 LTS、运行中的 Strata 和相邻的 Leetcode 项目及其 Python 环境。请先阅读完整说明。' : 'Prepare Git, Node.js 24 LTS, a running Strata server and the adjacent Leetcode project with its Python environment. Read the setup guide before proceeding.');
  el('commands').textContent = [...base,...(mac ? ['./macos/JARVIS.command'] : ['npm run connect:assistants','npm run launch:assistants'])].join('\n');
}
el('lang').onclick = () => {
  zh = !zh;
  const current = new URL(location.href);
  current.searchParams.set('lang', zh ? 'zh' : 'en');
  history.replaceState(null,'',current);
  render();
};
for (const id of Object.keys(samples)) el(id).onclick = () => {tab = id; render();};
el('win').onclick = () => {mac = false; render();};
el('mac').onclick = () => {mac = true; render();};
el('copy').onclick = async () => {
  try {
    await navigator.clipboard.writeText(el('commands').textContent);
    el('copy').textContent = zh ? '已复制' : 'Copied';
  } catch {
    const range = document.createRange();
    range.selectNodeContents(el('commands'));
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    el('copy').textContent = zh ? '请手动复制' : 'Copy manually';
  }
};
render();
