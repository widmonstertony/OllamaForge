# Private chat with your Mac through Cloudflare

[中文](#中文) · [Live example](https://tonytan.me/jarvis) · [Worker](worker.mjs) · [Connector](connector.mjs) · [Tests](../../tests/test-cloudflare.mjs)

A browser sends a short text conversation over HTTPS to a Worker. The Worker checks the bearer code and routes the request to one Durable Object. The Mac maintains an outbound WebSocket to that object and posts the validated text to its own loopback model. The Mac does not listen on a public port.

```text
Browser  ── HTTPS ──▶ Worker ──▶ Durable Object ◀── WSS ── Mac ──▶ local model
```

The live site has custom styling and a public plugin browser. Its private chat is locked. This MIT example includes an independent starter UI and creates its own credentials. It grants no access to the demo operator's account, OpenClaw sessions, mail, files or desktop tools.

## Reproduce it

Use a Mac with Node 24.22 or newer, npm, a running Ollama instance with a downloaded local chat model, and your own Cloudflare account. Find your subdomain in Workers and Pages. Confirm that the Worker name `ollamaforge-relay` is unused in your account. Deploying with the same name replaces that Worker. Run from the repository root.

```sh
ollama list
npm run test:cloudflare
npm install --prefix src/cloudflare/.tools --no-fund --no-audit wrangler@4.177.0
src/cloudflare/.tools/node_modules/.bin/wrangler login --scopes account:read user:read workers_scripts:write
```

Replace YOUR-SUBDOMAIN and LOCAL-MODEL with your own values. Initialize once. Use the exact local tag from `ollama list`. Choose a model that can answer in 64 tokens with reasoning disabled for the smoke test.

```sh
npm run cloudflare -- init ollamaforge-relay.YOUR-SUBDOMAIN.workers.dev LOCAL-MODEL
npm run cloudflare -- build
npm run cloudflare -- deploy
npm run cloudflare -- install
npm run cloudflare -- check
npm run cloudflare -- smoke
```

- `build` performs a Wrangler dry run. Only `deploy` publishes the Worker. Review its printed URL.
- `install` sets up a per-user LaunchAgent for this connector. Allow up to a minute to reconnect. The Mac must be logged in, awake and online to answer.
- `check` verifies the public page, unauthorized rejection, credential separation, model listing and live socket. Expect `online: true`.
- `smoke` makes a real model request and expects `relay-ready`. A different answer fails the exact-match check even if transport works.
- Open the printed HTTPS URL. Read the private code locally from `~/Library/Application Support/OllamaForge/cloudflare-example/access.txt`. Never put the code in a URL or the repository. The bearer code grants inference access to anyone who has it. The separate connector secret stays in bridge.json.
- For a compatible OllamaForge service on port 3081 use `forge` as the model argument. Its health response must contain a model identifier and boolean busy flag. Optional init flags `--openclaw` and `--peer` check local OpenClaw schedules and the second model on port 3091. Use these flags only when those services exist. With the schedule guard enabled the connector declines calls between 07:50 and 09:00 local time and when jobs are running or near their next start. Local inference still shares hardware.
- To unload for this login run `npm run cloudflare -- stop`. For permanent removal also move `~/Library/LaunchAgents/com.ollamaforge.example-chat.plist` out of LaunchAgents and disable the Worker in the dashboard. To rotate keys stop the agent and disable the old endpoint, move the private configuration folder to a protected backup, then initialize and deploy again.

## Scope and cost

The relay supports one in-flight text request. The API accepts bearer-authenticated `GET /v1/models` and `POST /v1/chat/completions` with model `ollamaforge-local`, user and assistant messages, optional `max_tokens` up to 512 and `stream: false`. No tools, remote URLs for fetching, files or system messages. Maximum 16 messages and 6000 characters within 32 KiB. The sample browser sends the recent conversation on each turn. It checks JSON errors even on HTTP 200 because the optional wait header starts the body with keepalive whitespace.

Cloudflare terminates TLS and processes text. The relay does not store transcripts. Check local provider logging and browser policies separately. Keep the deployment personal. The public landing page also consumes requests. Check current [Workers allowances](https://developers.cloudflare.com/workers/platform/pricing/) and [Durable Object allowances](https://developers.cloudflare.com/durable-objects/platform/pricing/). The example uses one SQLite-backed object with hibernatable WebSockets and no paid container. The Free plan has limits and no availability guarantee. A shared public service needs its own user authentication, quotas and privacy review.

## 中文

[查看在线案例](https://tonytan.me/jarvis)　[查看网页](chat.html)　[查看部署脚本](manage.mjs)

手机通过 Cloudflare 向 Mac 提问　Mac 主动建立连接　无需开放家庭网络端口

上方两段命令从仓库根目录依次执行　准备好 macOS 和 Node 24 以及已下载本地模型的 Ollama　登录自己的 Cloudflare 账户后确认没有同名 Worker　将 YOUR-SUBDOMAIN 换成自己的子域名　将 LOCAL-MODEL 换成 ollama list 中的本地模型名称

首次运行 init 生成独立凭据　build 只检查构建　deploy 发布到自己的账户　install 设置登录后自动连接　check 验证未授权访问会被拒绝并检查连接状态　smoke 通过真实模型核对固定回复

在手机浏览器打开部署输出的网址　从 Mac 上的 `~/Library/Application Support/OllamaForge/cloudflare-example/access.txt` 读取访问码　不要把访问码放进网址或上传到 GitHub

已运行兼容的 3081 模型服务可将模型名换成 forge　需要晨报保护时在初始化命令末尾加 `--openclaw`　只在还运行 3091 服务时加 `--peer`

在线案例使用个人定制界面　公开示例带独立网页和完整部署代码　聊天只支持文字　Cloudflare 会处理转发的内容　模型推理在本机执行　Mac 离线时无法回答　免费额度和服务可用性以自己的账户为准
