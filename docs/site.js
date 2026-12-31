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
  guide();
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
let cloud=false,step=0;
function guide(){
  const t=(en,cn)=>zh?cn:en;
  const id=el('namespace').value.trim().toLowerCase(),tag=el('tag').value.trim();
  const valid=/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(id) &&
    /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}$/.test(tag)&&!tag.includes('..')&&!/cloud/i.test(tag);
  const host='ollamaforge-relay.'+id+'.workers.dev';
  const steps=[
    [t('Check your Mac','检查本机环境'),
      'node -v\nnpm -v\nollama list\ngit clone https://github.com/widmonstertony/OllamaForge.git\ncd OllamaForge\nnpm run test:cloudflare',
      t('Use a downloaded model listed by Ollama　Skip cloning if you already have the project　Keep the terminal open in the project folder','确认列表里有已下载的模型　已有仓库可跳过克隆　后续步骤都在仓库根目录执行')],
    [t('Connect your account','授权部署工具'),
      'npm install --prefix src/cloudflare/.tools --no-fund --no-audit wrangler@4.177.0\nsrc/cloudflare/.tools/node_modules/.bin/wrangler login --scopes account:read user:read workers_scripts:write',
      t('Approve in your browser　Check the account and make sure the Worker name is unused','在浏览器中确认授权　核对账户里没有同名 Worker　同名部署会覆盖旧服务')],
    [t('Prepare private keys','生成独立访问码'),
      valid?'npm run cloudflare -- init '+host+' '+tag+'\nnpm run cloudflare -- build'+(cloud?' --workers-ai':''):'',
      valid?t('Run init only once　A dry run checks the bundle without publishing','只在首次执行初始化　预构建成功后再发布'):t('Enter a valid subdomain prefix and model tag first','请先填写有效的子域名前缀和本地模型名称')],
    [t('Publish and connect','发布并连接'),
      'npm run cloudflare -- deploy'+(cloud?' --workers-ai':'')+'\nnpm run cloudflare -- install',
      t('Verify the published address before installing the Mac login agent　The Mac connects out','核对部署输出的网址　确认正确再安装登录启动项　Mac 会主动连接')],
    [t('Verify both ends','验收连接和回复'),
      'npm run cloudflare -- check\nnpm run cloudflare -- smoke'+(cloud?'\nnpm run cloudflare -- smoke --workers-ai':'')+'\nopen "$HOME/Library/Application Support/OllamaForge/cloudflare-example/access.txt"',
      t('Check for an online connection and the test reply　Each hosted test uses AI quota　Open your own URL on your phone and enter the code there','确认连接在线并收到校验词　云端测试会消耗模型额度　在手机打开部署输出的网址并输入自己的访问码')]
  ];
  el('cloudDocs').href='https://github.com/widmonstertony/OllamaForge/blob/main/src/cloudflare/README.md'+(zh?'#中文':'');
  el('edgeCloud').setAttribute('aria-pressed',String(cloud));
  el('edgeLocal').setAttribute('aria-pressed',String(!cloud));
  const nodes=[[t('Browser','手机浏览器'),'HTTPS'],['Worker',t('Check access','验证访问码')],...(cloud?
    [['Workers AI',t('Qwen or GPT OSS','千问或 GPT OSS')]]:
    [['Durable Object','WebSocket'],['Mac',t('Local model','本地模型')]])];
  el('pathPreview').replaceChildren(...nodes.map(([name,sub])=>{
    const li=document.createElement('li'), label=document.createElement('strong'), hint=document.createElement('span');
    label.textContent=name;hint.textContent=sub;li.append(label,hint);return li;
  }));
  el('pathInfo').textContent=cloud?t('Add hosted inference for when your Mac sleeps　Each switch starts a new conversation　Check the daily Workers AI allowance','Mac 休眠时可手动选择云端　切换会开启新对话　云端推理单独计算每日额度'):t('Your Mac makes the outbound connection　Cloudflare relays the text　Your Mac must be awake','Mac 主动连接　Cloudflare 转发文字　推理由保持唤醒的 Mac 完成');
  const [title,code,help]=steps[step];
  el('stepTitle').textContent=title;el('stepCode').textContent=code;el('stepHelp').textContent=help;
  el('stepNumber').textContent=(step+1)+t(' of ',' 共 ')+steps.length+t('',' 步');
  el('previous').disabled=step===0;el('next').disabled=step===steps.length-1;
  el('copyStep').disabled=!code;
  el('copyStep').textContent=t('Copy commands','复制命令');
}
el('edgeCloud').onclick=()=>{cloud=true;guide()};
el('edgeLocal').onclick=()=>{cloud=false;guide()};
el('previous').onclick=()=>{step--;guide()};
el('next').onclick=()=>{step++;guide()};
el('namespace').oninput=el('tag').oninput=guide;
el('copyStep').onclick=async()=>{
  const text=el('stepCode').textContent;
  if(!text)return;
  try{
    await navigator.clipboard.writeText(text);
    if(text===el('stepCode').textContent)el('copyStep').textContent=zh?'已复制':'Copied';
  }catch{el('copyStep').textContent=zh?'请手动复制':'Copy manually'}
};
render();
