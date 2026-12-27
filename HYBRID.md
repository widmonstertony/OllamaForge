# One desktop picker · Windows and macOS

Opt in from a stable, trusted checkout. Default setup still keeps local Codex isolated.
Requires a supported Node version, a signed-in ChatGPT Codex desktop app with its
normal OpenAI provider and an existing config.toml. Not for API-key, company
gateway or policy-pinned catalogs. Do not install over another hybrid gateway.
Keep the checkout and Node accessible at login (on Mac prefer ~/Developer, not
privacy-protected Downloads/Desktop or removable media).

1. Have Ollama running with installed models and set it to start at login, or
   prepare the repository's Windows Strata or macOS Flash Next integration first.
   The installer does not download models or change other apps' login settings.
2. Finish active work, then run `npm run hybrid:enable` from this checkout.
   Reopen Codex once. Choose a cloud or local model in the same picker.
3. Check `http://127.0.0.1:11439/health` for status. After a fresh catalog request
   expect source=live, stale=false. A cache hit in Codex may skip that request.
4. To remove it, select a cloud default, quit Codex and run `npm run hybrid:disable`
   from this same checkout and CODEX_HOME. This removes the owned endpoint line
   and login item, not chats, models or unrelated configuration. Disable and
   re-enable after changing local models or before moving the checkout or Node.

On each catalog refresh, the gateway preserves the official entries and their
priorities, then assigns local models priorities after the last cloud priority.
It does not pin a particular GPT version or change your saved model choice.
If the gateway was already enabled before pulling this fix, sign out of your
OS session and back in to reload the gateway, then reopen Codex.

The gateway adds a marked openai_base_url line only after checking its own
instance. No static cloud catalog or conversation migration. It refuses existing
custom providers, catalog files and base URLs. Keep the same user account and
private checkout. Backups and the local-only manifest live under
`.runtime/desktop-hybrid/` (ignored by Git); treat backups as private.
If the checkout is lost, quit Codex and remove **only** the line ending
`# OllamaForge desktop hybrid` from the global config, then remove the matching
login item. Do not restore a whole backup over later edits.

The loopback gateway sees requests and login headers. Use only on a trusted
machine. Cloud traffic goes to the fixed ChatGPT Codex origin; local inference
gets an allowlist of headers without cloud credentials. A local model does not
make Codex account features or tools offline. Both routes depend on the gateway.
Cloud availability follows account access and the client's normal refresh/cache
schedule; network outages may serve a marked stale catalog. No global context cap.

Windows: per-user limited task OllamaForgeDesktopHybrid, GUI background host.
The Strata supervisor in this checkout defers the saved preset until first use;
an independently installed model service keeps its own startup policy.
macOS: user LaunchAgent com.ollamaforge.desktop-hybrid. Existing Flash Next
and its managed MLX models run via 11441, not the catalog port 11440.
Other installed local Ollama models use an ephemeral loopback Responses adapter.
Check the matching service if a backend is unavailable; no inference fallback to cloud.

## 中文

Windows 和 macOS 共用一套可选网关。先登录官方 Codex，保留原生 OpenAI 提供商；
准备已安装模型的 Ollama（设置登录启动），或先配置本仓库的 Windows Strata / Mac Flash Next。
不要叠加旧版混合网关、企业网关或静态目录。在可信且登录时可访问的项目目录执行：

```sh
npm run hybrid:enable
```

等当前任务结束后，正常退出再打开 Codex。官方和本地模型可从同一个菜单选择。
每次刷新时，网关保留官方模型的全部字段和优先级，再把本地模型排到官方模型之后。
网关不会固定某个 GPT 版本，也不会改写你已选的模型。后续官方模型更新无需重新部署。
若拉取修复前已启用旧版网关，注销并重新登录系统即可加载新版网关，然后打开 Codex。
官方列表按账号权限和客户端缓存周期自动更新；登录时仅启动网关，本地模型按需加载。
冷启动可能需要数分钟。服务只监听本机，健康检查地址为 http://127.0.0.1:11439/health 。
Windows 使用隐藏登录任务，Mac 使用用户级 LaunchAgent。网关会接收云端认证头，
不会将其转交给本地推理服务。请仅在可信电脑使用，网关停机时两类请求都会受影响。

要停用，先选回官方模型并退出 Codex，在原目录执行 `npm run hybrid:disable`。
增删本地模型后先停用再启用。移动仓库或更换 Node 前请先停用。
配置备份和本地模型目录保存在 `.runtime/desktop-hybrid/`，请勿共享备份。
不修改历史会话，不下载模型，不改变独立安装的第三方服务的启动策略。
