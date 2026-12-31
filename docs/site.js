const el = id => document.getElementById(id);
const url = new URL(location.href);
let zh = (url.searchParams.get('lang') || navigator.language).startsWith('zh');
let tab = 'brief', mac = true;
const samples = {
  brief: [
    ['What needs my attention today', 'Morning brief', 'Confirm the workshop headcount by ten\nThe venue moved to Room B\nSend the delivery date by three this afternoon', 'Requires inbox access and scheduling'],
    ['今天有什么事需要我处理', '早上八点', '上午十点前确认活动人数\n活动地点改到了 B 厅\n下午三点前回复供应商送货日期', '私人晨报需要收件箱授权和定时任务']
  ],
  wechat: [
    ['Catch me up on the hiking group', 'WeChat recap', 'Meet at nine on Sunday morning\nThe organizer needs a headcount tonight\nRides are still open', 'Requires a separate WeChat device bridge'],
    ['最近八小时徒步群有什么新消息', '微信群摘要', '集合时间改到周日早上九点\n领队今晚要统计人数\n拼车还没定', '群聊摘要需要单独配置微信设备桥']
  ],
  qq: [
    ['Draft a reply offering two seats', 'QQ reply draft', 'I can be there at nine on Sunday\nI have room for two more\nLet me know if you need a ride', 'Draft only and nothing sent'],
    ['帮我拟一条周日可以拼车的回复', 'QQ 私聊', '周日早上九点我能到\n车里还有两个空位\n想一起走的告诉我一声', '这里只生成草稿　不会发送到群里']
  ]
};
const translations = [...document.querySelectorAll('[data-zh]')].map(node => [node, node.textContent]);
const base = el('commands').textContent.split('\n').slice(0, -1);
function render() {
  document.documentElement.lang = zh ? 'zh-CN' : 'en';
  document.title = zh ? 'OllamaForge 个人助理接入指南' : 'OllamaForge Personal assistant guide';
  translations.forEach(([node, en]) => { node.textContent = zh ? node.dataset.zh : en; });
  el('lang').textContent = zh ? 'English' : '中文';
  el('readme').href = 'https://github.com/widmonstertony/OllamaForge' + (zh ? '/blob/main/README.zh-CN.md' : '#readme');
  for (const id of Object.keys(samples)) el(id).setAttribute('aria-pressed',String(id===tab));
  for (const id of ['mac','win']) el(id).setAttribute('aria-pressed',String((id==='mac')===mac));
  ['ask','when','answer','explain'].forEach((id,i)=>{ el(id).textContent=samples[tab][Number(zh)][i]; });
  el('prereq').textContent = mac
    ? (zh ? '准备 Git 和 npm 以及 Node 24 系列\n最低版本为 24.22.3\n先启动本地模型再运行安装命令' : 'Install Git and npm with Node 24 starting at version 24.22.3\nStart your local model before running the commands')
    : (zh ? '准备 Git 和 Node 24 以及运行中的 Strata\n在同级目录准备 Leetcode 项目和对应的 Python 环境\n请先阅读完整说明' : 'Prepare Git and Node 24 and start Strata\nKeep the Leetcode project and its Python environment in a sibling directory\nRead the full instructions before continuing');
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
  const command = el('commands').textContent;
  try {
    await navigator.clipboard.writeText(command);
    if (command !== el('commands').textContent) return;
    el('copy').textContent = zh ? '已复制' : 'Copied';
  } catch {
    if (command !== el('commands').textContent) return;
    const range = document.createRange();
    range.selectNodeContents(el('commands'));
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    el('copy').textContent = zh ? '请手动复制' : 'Copy manually';
  }
};
render();
