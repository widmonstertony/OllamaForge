const el = id => document.getElementById(id);
const url = new URL(location.href);
let zh = (url.searchParams.get('lang') || navigator.language).startsWith('zh');
let remote = false, mac = true;
const translations = [...document.querySelectorAll('[data-zh]')].map(node => [node, node.textContent]);
const base = el('commands').textContent.split('\n').slice(0, -1);
function render() {
  document.documentElement.lang = zh ? 'zh-CN' : 'en';
  document.title = zh ? 'OllamaForge · 在 Codex 切换云端与本地模型' : 'OllamaForge · Cloud and local models in Codex';
  translations.forEach(([node, en]) => { node.textContent = zh ? node.dataset.zh : en; });
  el('lang').textContent = zh ? 'English' : '中文';
  el('readme').href = 'https://github.com/widmonstertony/OllamaForge' + (zh ? '/blob/main/README.zh-CN.md' : '#readme');
  el('sim').classList.toggle('remote',remote);
  for (const [id,value] of Object.entries({cloud:remote,local:!remote,mac,win:!mac})) el(id).setAttribute('aria-pressed',String(value));
  el('explain').textContent = remote
    ? (zh ? '云端请求通过本机网关，使用你的 Codex 登录发往官方服务。' : 'The gateway forwards cloud requests to the official service using your Codex sign-in.')
    : (zh ? '网关移除云端凭据后，将请求交给本机推理服务。服务离线时也不会自动转到云端。' : 'The gateway strips cloud credentials and calls the local runtime. If it is offline, there is no automatic cloud fallback.');
  el('commands').textContent = [...base,mac ? 'npm run launch' : 'npm run local:codex'].join('\n');
}
el('lang').onclick = () => {
  zh = !zh;
  const current = new URL(location.href);
  current.searchParams.set('lang', zh ? 'zh' : 'en');
  history.replaceState(null,'',current);
  render();
};
el('cloud').onclick = () => {remote = true; render();};
el('local').onclick = () => {remote = false; render();};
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
