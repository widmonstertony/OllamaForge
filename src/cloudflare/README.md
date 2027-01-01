# Private web chat with OllamaForge

[中文](#中文) · [Interactive setup](https://widmonstertony.github.io/OllamaForge/?lang=en#cloudflare) · [Live interface](https://tonytan.me/jarvis) · [Web client](chat.html) · [Worker](worker.mjs) · [Mac connector](connector.mjs) · [Tests](../../tests/test-cloudflare.mjs)

Try this when you want a phone browser to reach a model at home without opening a port on your router. You deploy a personal chat with optional [live voice](#live-voice) with its own access code. The live example has a private design and a public plugin catalog. This MIT starter uses a separate client and fresh credentials.

## Choose the text route

```mermaid
flowchart TD
    Phone[Browser] -->|HTTPS| W[Worker]
    W --> Auth{Access code}
    Auth -->|Local| D[Durable Object]
    M[Mac connector] <-->|outbound WSS| D
    M -->|loopback| L[Ollama or OllamaForge]
    Auth -->|Opt in| A[Workers AI]
    A --> Q[Qwen]
    A --> G[GPT OSS]
    Auth -->|Live| V[Voice relay]
    V -->|Direct| Google[Gemini Live]
    V <-->|Mac voice or home request| H[Mac voice adapter]
    H --> P[GPT Live or Gemini Live]
    H -->|Owner approval| B[Apple Home lights and thermostat]
```

The menu starts on your Mac. A sleeping Mac cannot answer. You can optionally enable a second route to Workers AI. Switching models clears the thread and its draft. A failed local request never switches providers.

| Menu choice | Request model |
| --- | --- |
| Local Mac | `ollamaforge-local` |
| Qwen 3.8 27B | `@cf/qwen/qwen3.8-27b` |
| GPT OSS 20B | `@cf/openai/gpt-oss-20b` |
| GPT OSS 120B | `@cf/openai/gpt-oss-120b` |

The Worker checks a bearer code and validates text before routing. One SQLite-backed Durable Object holds the local socket and one pending turn. The cloud path uses the AI binding directly and works while the Mac is offline. No separate AI Gateway or third party API key is required.

### What the larger architecture would add

| Component | When it helps | Starter |
| --- | --- | --- |
| HTTPS and Worker | Serve the page and the authenticated text API | Included |
| Access and WAF rules | Restrict who can reach the site and limit abuse | Configure separately before wider use |
| Agents SDK and Containers | Long running tools and isolated execution | Omitted from text chat |
| D1 and KV | Searchable task status and small settings | Optional encrypted snapshot in D1 |
| R2 and Vectorize | Private files and retrieval over documents | Optional encrypted snapshot in R2 and no vector index |
| Workflows and Queues and Cron | Scheduled work with retries | Existing OpenClaw schedules stay on your machine |
| AI Gateway and external providers | Additional routing and usage controls | No external provider fallback |

## Deploy from macOS

### 1 Verify prerequisites

Use a logged in Mac with Git and Node 24.22.3 or later in the 24 series plus npm. Start Ollama and download a local chat model first. If you already cloned the project skip the clone and enter its root folder.

```sh
node -v
npm -v
ollama list
git clone https://github.com/widmonstertony/OllamaForge.git
cd OllamaForge
npm run test:cloudflare
```

Expect all relay tests to pass without contacting Cloudflare. Copy a local tag from the first column of the model list and verify it with `ollama run LOCAL-MODEL`. Type a short question and exit with `/bye`. A remote tag will be rejected.

### 2 Authorize the deployment tool

Open [Cloudflare](https://dash.cloudflare.com/) and select Workers and Pages. Register a workers.dev subdomain if necessary. If it reads `myteam.workers.dev` the prefix is `myteam`. **Check that the Worker name `ollamaforge-relay` is unused in the selected account**. Publishing to an existing name replaces its code.

```sh
npm install --prefix src/cloudflare/.tools --no-fund --no-audit wrangler@4.177.0
src/cloudflare/.tools/node_modules/.bin/wrangler login --scopes account:read user:read workers_scripts:write
```

Approve the intended account in the browser. If multiple accounts are available choose the one that owns this subdomain. Keep the terminal in the repository root for all commands.

### 3 Initialize once

Replace YOUR-SUBDOMAIN with the prefix and LOCAL-MODEL with your tag. Leave out the URL scheme and path. For example the two arguments might be `ollamaforge-relay.myteam.workers.dev qwen3:8b`.

```sh
npm run cloudflare -- init ollamaforge-relay.YOUR-SUBDOMAIN.workers.dev LOCAL-MODEL
```

This creates a browser access code and a separate connector secret under `~/Library/Application Support/OllamaForge/cloudflare-example`. Only the digests go in the Worker configuration. Keep both files private. An existing installation will refuse to initialize again.

For an existing compatible OllamaForge endpoint use `forge` instead of the tag. Port 3081 must report a model and a boolean busy flag at `/health`. Standard Ollama uses port 11434. Optional flags go after the model during init.

- `--openclaw` checks local schedules and reserves 07:50 until 09:00 local time plus running and imminent jobs. It needs a working OpenClaw CLI.
- `--peer` checks the second service on port 3091. Only enable it if that service exists. The connector shares hardware with other tasks.

### 4 Publish one configuration

Run the first line of your chosen pair to check the bundle without publishing. Then run the second to publish. Recheck the account first as hostname validation happens **after** deployment.

**Local inference only**

```sh
npm run cloudflare -- build
npm run cloudflare -- deploy
```

**Local inference plus the hosted menu**

```sh
npm run cloudflare -- build --workers-ai
npm run cloudflare -- deploy --workers-ai
```

Compare the printed HTTPS URL with the hostname you supplied. The installer requires a matching deployment. Deploying again without `--workers-ai` turns off the hosted choices even if the previous build enabled them.

### 5 Verify the phone and Mac

```sh
npm run cloudflare -- install
npm run cloudflare -- check
npm run cloudflare -- smoke
```

Install creates a per-user LaunchAgent that starts at login. Allow up to a minute for the outbound socket before repeating check. Expect the page to return 200 and unauthenticated status and the wrong connector credential to return 401. Authenticated models and status should return 200 with `online: true`. Smoke sends one real question and looks for `PASS relay-ready`.

If you enabled cloud inference run `npm run cloudflare -- smoke --workers-ai` separately. It sends a fixed test string to each of the three hosted models and consumes inference quota. Each success prints the model ID and elapsed time. Stop on an unexpected result and inspect the reported route.

```sh
open "$HOME/Library/Application Support/OllamaForge/cloudflare-example/access.txt"
```

Open the exact deployed URL on your phone and enter the code from this file. Choose **Unlock models**. Ask for a one line answer on Local Mac. Switch models and verify the previous chat disappears. Choose **Clear and lock** when done. Never put the code in a URL or share it with a group. Anyone with the code can use your inference budget.

## Data and cost

HTTPS and WSS encrypt individual connections. Cloudflare terminates TLS and can read the text in both directions. A reverse proxy in front of the Worker can also read it. Local inference keeps model execution on your Mac. For messages that must stay hidden from these intermediaries use a direct private connection to your Mac with a local provider.

The client keeps history in page memory and resends recent turns. The Worker does not save transcripts. Check browser and local model logs separately. [Workers AI data usage](https://developers.cloudflare.com/workers-ai/platform/data-usage/) applies to hosted inference. [D1](https://developers.cloudflare.com/d1/reference/data-security/) and [R2](https://developers.cloudflare.com/r2/reference/data-security/) use provider managed encryption at rest. Neither is bound by default.

Check [Workers](https://developers.cloudflare.com/workers/platform/pricing/) and [Durable Objects](https://developers.cloudflare.com/durable-objects/platform/pricing/) separately from [Workers AI](https://developers.cloudflare.com/workers-ai/platform/pricing/). Public page visits consume requests. Inference usage varies by model and length. Free allowances can run out. No paid plan upgrade is performed by these scripts.

## API and recovery

Use bearer authentication on `GET /v1/models` and `POST /v1/chat/completions`. Send JSON with a model ID from the list and up to 16 user and assistant messages ending with a user turn. Maximum 6000 UTF16 units and 32 KiB per body. Output defaults to 384 tokens and is capped at 512. Only `stream: false` is supported. No system prompts from callers or tools or file access. With `X-OllamaForge-Wait: 1` a local response can begin with keepalive whitespace. Inspect the JSON error even on HTTP 200.

| Symptom | Action |
| --- | --- |
| 401 on login | Use access.txt from this deployment and never the secret from bridge.json |
| 400 or 413 | Check model ID and text size then start a short thread |
| 404 | Check the deployed host and use the exact path with no query string |
| 409 or local 429 | Wait for the other turn or reserved job to finish |
| Hosted 429 | Check Workers AI usage and rate limits or choose Local Mac |
| 502 or missing test phrase | Check the selected model and retry a short prompt in the UI since a reasoning model can exhaust the test budget |
| 503 or offline | Check Mac login and wake state then local model and connector status in last.json |
| 504 | Try a shorter prompt and verify local generation before retrying |

After updates repeat build and deploy with your chosen flag. Repeat install when connector code or Node changes. Verify again with check and smoke. To roll back deploy the last tested revision with the same flags and reinstall the matching connector. For this login unload with `npm run cloudflare -- stop`. For permanent removal also move `~/Library/LaunchAgents/com.ollamaforge.example-chat.plist` out of LaunchAgents and disable the Worker in the dashboard. Stopping the Mac alone leaves cloud chat enabled. To rotate credentials disable the endpoint first and stop the agent. Move the private directory to a protected backup and repeat steps 3 through 5.

## Optional backups in D1 or R2

Use this only for a single owner. Choose one existing dedicated private resource. A [D1 database](https://developers.cloudflare.com/d1/platform/pricing/) suits a short text snapshot. Use a [private R2 bucket](https://developers.cloudflare.com/r2/pricing/) if you already operate one. Check pricing and billing before enabling a service. Keep public bucket access disabled.

Create `archive.json` beside `bridge.json` outside the checkout. Use **one** of these examples. Substitute the existing lowercase resource name and the actual D1 UUID where applicable. Never add account keys.

```text
{"type":"d1","name":"forge-chat","id":"DATABASE-UUID"}
{"type":"r2","name":"forge-chat"}
```

```sh
npm run cloudflare -- build --workers-ai --archive
npm run cloudflare -- deploy --workers-ai --archive
```

For local only omit `--workers-ai` from both lines. After login select **Encrypted backup**. Generate a key in the browser and save it separately in a password manager. Save one test turn. Clear and lock then sign in again and choose the same model. Paste the key and restore. Delete the test backup and check that a second restore reports no backup.

The browser encrypts the recent context with AES-GCM and a fresh IV per save. Each model has one slot for at most eight recent turns within the client size limits. The Worker sees the slot and encrypted size. The access code alone permits deletion or replacement. The key is needed to read the backup. Losing it prevents recovery. The next question resends restored context. Live inference and the code served to the browser still require trust in the service.

Removing `--archive` on the next deploy disables access without wiping stored records. Switching backends does not migrate data. Delete each model's snapshot before disabling its route if required. Check provider backup retention separately.
## 中文

[生成你自己的部署命令](https://widmonstertony.github.io/OllamaForge/?lang=zh#cloudflare)　[查看实机案例](https://tonytan.me/jarvis)　[网页](chat.html)　[网关](worker.mjs)　[连接器](connector.mjs)　[测试](../../tests/test-cloudflare.mjs)

用手机浏览器访问家里 Mac 上的模型　Mac 主动连接 Cloudflare　不用在路由器开放入站端口

线上案例的插件目录可以公开浏览　聊天需要机主的访问码　这里提供独立的 MIT 示例　你用自己的账户和设备部署后会得到自己的入口

[接入实时语音和家庭灯控](#实时语音)

### 请求经过哪里

```mermaid
flowchart TD
    Phone[Browser] -->|HTTPS| W[Worker]
    W --> Auth{Access code}
    Auth -->|Local| D[Durable Object]
    M[Mac connector] <-->|outbound WSS| D
    M -->|loopback| L[Ollama or OllamaForge]
    Auth -->|Opt in| A[Workers AI]
    A --> Q[Qwen]
    A --> G[GPT OSS]
    Auth -->|Live| V[Voice relay]
    V -->|Direct| Google[Gemini Live]
    V <-->|Mac voice or home request| H[Mac voice adapter]
    H --> P[GPT Live or Gemini Live]
    H -->|Owner approval| B[Apple Home lights and thermostat]
```

默认选择本机　如果希望 Mac 休眠时还能聊天　部署时打开云端选项　需要时手动切换　切换会清空当前对话和草稿　本机请求失败不会自动将内容送去云端推理

| 网页选项 | 接口模型名 |
| --- | --- |
| 本机 | `ollamaforge-local` |
| Qwen 3.8 27B | `@cf/qwen/qwen3.8-27b` |
| GPT OSS 20B | `@cf/openai/gpt-oss-20b` |
| GPT OSS 120B | `@cf/openai/gpt-oss-120b` |

| 架构层 | 这个版本能做什么 | 什么时候再扩展 |
| --- | --- | --- |
| 手机和网页 | HTTPS 提供聊天页和受保护的文本接口 | 独立客户端可按下面的接口约定接入 |
| Worker | 验证访问码和文本长度并选择模型 | 多人使用前另配 Access 和频率限制以及独立身份 |
| Durable Object | 保持到 Mac 的连接　同时处理一条本机提问 | 长任务可另加 Agents SDK 和隔离容器 |
| 模型服务 | 通过 AI 绑定调用 Workers AI | 要接更多提供商再考虑 AI Gateway |
| 数据 | 可选 D1 或 R2 保存近期对话的加密副本 | 检索知识库才需要考虑向量索引 |
| 自动化 | 保留已有 OpenClaw 计划任务 | 要在云端定时执行再接 Cron 和队列以及工作流 |

### 第一步　确认 Mac 和本地模型

准备 Git 和 npm　Node 使用 24 系列且至少为 24.22.3　启动 Ollama 并先下载本地聊天模型　已经有仓库可以跳过克隆并进入仓库根目录

```sh
node -v
npm -v
ollama list
git clone https://github.com/widmonstertony/OllamaForge.git
cd OllamaForge
npm run test:cloudflare
```

检查测试结果没有失败　复制模型列表第一列的完整名称　把 `ollama run LOCAL-MODEL` 里的占位符换成这个名称　试问一句后输入 `/bye` 退出　远程模型标签不能用作本机模型

### 第二步　确认部署账户

在 [Cloudflare 控制台](https://dash.cloudflare.com/) 进入 Workers 和 Pages　查看或注册自己的 workers.dev 子域名　例如 `myteam.workers.dev` 只取 `myteam`

**先检查账户里没有名为 `ollamaforge-relay` 的其他服务**　同名发布会覆盖旧代码　后面的主机名检查发生在部署以后

```sh
npm install --prefix src/cloudflare/.tools --no-fund --no-audit wrangler@4.177.0
src/cloudflare/.tools/node_modules/.bin/wrangler login --scopes account:read user:read workers_scripts:write
```

在浏览器只授权你要部署的账户　后续命令都在同一个终端和仓库根目录执行

### 第三步　生成个人访问码

将 YOUR-SUBDOMAIN 换成上一步的前缀　LOCAL-MODEL 换成第一步的模型名　例如 `ollamaforge-relay.myteam.workers.dev qwen3:8b`　不要加协议或路径

```sh
npm run cloudflare -- init ollamaforge-relay.YOUR-SUBDOMAIN.workers.dev LOCAL-MODEL
```

首次初始化生成 `access.txt` 和 `bridge.json`　前者是网页访问码　后者含连接器专用密钥　目录为 `~/Library/Application Support/OllamaForge/cloudflare-example`　不要分享这些文件　Worker 配置只接收两份凭据的摘要　重复初始化会停止以保护原配置

普通 Ollama 走本机 11434 端口　如果已有兼容 OllamaForge 服务　可以把模型名换成 `forge`　端口 3081 的 `/health` 需要提供模型名称和布尔类型的忙碌状态

可按需在初始化命令末尾加以下参数

- `--openclaw` 需要已安装可用的 OpenClaw 命令行　为晨报预留本机时间早上七点五十到九点　任务正在执行或即将开始时也会拒绝新的本机请求
- `--peer` 仅在另有 3091 模型服务时使用　若该服务已经占用资源会暂缓本机推理　这些检查不能消除共享硬件的所有竞争

### 第四步　只选下面一组发布命令

第一行预构建不会发布　确认没有报错再运行第二行

**只由 Mac 推理**

```sh
npm run cloudflare -- build
npm run cloudflare -- deploy
```

**在本机选项之外再开放三个云端模型**

```sh
npm run cloudflare -- build --workers-ai
npm run cloudflare -- deploy --workers-ai
```

核对发布输出的 HTTPS 地址和初始化时的主机名一致　不一致请先检查账户　不要继续输入访问码　以后再次发布时省略 `--workers-ai` 就会关闭云端模型菜单

### 第五步　验收手机和 Mac

```sh
npm run cloudflare -- install
npm run cloudflare -- check
npm run cloudflare -- smoke
```

安装器写入独立的登录启动项　等最多一分钟让 Mac 连上　再执行检查

| 检查项 | 期望结果 |
| --- | --- |
| 首页 | 200 |
| 无凭据查看状态 | 401 |
| 网页访问码尝试连接器 | 401 |
| 带访问码查询模型和状态 | 200 并显示 `online: true` |
| 本机实际回答 | `PASS relay-ready` 加模型和耗时 |

如果已启用云端模型　再运行 `npm run cloudflare -- smoke --workers-ai`　依次向三个模型发送固定校验词并检查模型名和答案　会使用 Workers AI 额度

```sh
open "$HOME/Library/Application Support/OllamaForge/cloudflare-example/access.txt"
```

在手机打开刚才核对过的网址　填入访问码并选 **Unlock models**　先让本机回答一句话　再切换模型检查旧对话已经清空　用完选 **Clear and lock**　访问码只能自己使用　持有者能占用你的模型额度

### 哪些内容会被看到

网页和 Worker 之间使用 HTTPS　Mac 主动建立 WSS 连接　两段分别加密　中间的 Worker 和自建反向代理可以读取正文　只有推理计算发生在本机　需要让中间服务也读不到内容时建议通过私网直连 Mac 并使用本地模型

页面只在内存里保留对话　提问时会附带近期消息　默认关闭云端备份　浏览器和本地模型自身的日志策略请另行检查　网页不会获得 OpenClaw 私聊和邮件或桌面控制能力

[Workers 请求额度](https://developers.cloudflare.com/workers/platform/pricing/)　[Durable Objects 额度](https://developers.cloudflare.com/durable-objects/platform/pricing/)　[Workers AI 额度](https://developers.cloudflare.com/workers-ai/platform/pricing/)　[云端推理的数据处理](https://developers.cloudflare.com/workers-ai/platform/data-usage/)

查看用量时分开核对这三项　访问首页也会产生请求　推理消耗取决于模型和输入输出长度　脚本不会替你升级套餐

### 接口和常见问题

使用 Bearer 访问码查询 `GET /v1/models`　选用返回的模型名向 `POST /v1/chat/completions` 发送 JSON　最多 16 条 user 和 assistant 纯文字消息　最后一条为 user　正文合计最多 6000 个 UTF16 单元　请求体最多 32 KiB　默认输出上限 384 tokens　最高 512　只支持 `stream: false`　不接受外部系统指令和工具定义或文件

| 遇到的问题 | 先做什么 |
| --- | --- |
| 401 | 核对使用的是本次部署的 access.txt |
| 400 或 413 | 检查模型名和文字长度　新建短对话复测 |
| 404 | 确认主机名和接口路径　不要带查询参数 |
| 409 或本机 429 | 等另一条推理或预留任务结束 |
| 云端 429 | 检查云端限额和请求频率　可以手动选本机 |
| 502 或校验词不符 | 在网页试一句短问题　推理模型可能用完测试输出预算 |
| 503 或离线 | 检查 Mac 是否登录和唤醒　查看本机模型和配置目录里的 last.json |
| 504 | 直接试本地模型　缩短输入后重试 |
| 状态为 200 却没有答案 | 使用 `X-OllamaForge-Wait: 1` 时可能已先发送保活空格　检查最终 JSON 的 error 字段 |

更新时保留自己的配置目录　按原参数重新构建和发布　连接器或 Node 更新后再执行安装和验收　回退时使用上次验证过的代码版本和相同参数

`npm run cloudflare -- stop` 只停止本次登录的 Mac 连接器　云端模型仍可能提供服务　永久停用还要将 `~/Library/LaunchAgents/com.ollamaforge.example-chat.plist` 移出启动目录并在控制台停用 Worker　换凭据先停用入口和连接器　把旧配置移到安全的备份目录　再从第三步重新开始

### 可选　接入 D1 或 R2 加密备份

只适合单人使用　文字快照优先考虑 [D1](https://developers.cloudflare.com/d1/platform/pricing/)　如果已有独立的私有 [R2](https://developers.cloudflare.com/r2/pricing/) 桶也可复用　先核对费用　不要开启公开读取

在上面的个人配置目录里新建 `archive.json`　和 `bridge.json` 放在一起　下面两行只复制一行　使用已存在的资源名并替换数据库编号　不要写账户密钥

```text
{"type":"d1","name":"forge-chat","id":"DATABASE-UUID"}
{"type":"r2","name":"forge-chat"}
```

```sh
npm run cloudflare -- build --workers-ai --archive
npm run cloudflare -- deploy --workers-ai --archive
```

仅本机推理时去掉两条命令中的 `--workers-ai`　只保留 `--archive`

登录后点 **Encrypted backup**　生成独立随机密钥并先保存到密码管理器　用无隐私的一轮对话测试保存　退出重登并选择同一个模型　粘贴密钥恢复　删除后再次恢复应显示没有备份

浏览器用 AES GCM 和每次新生成的随机初始向量加密　每个模型只保留一份最近上下文　受长度限制最多八轮　不含更早的完整历史　云端能看到模型和密文大小　仅有访问码的人可以覆盖或删除备份　解密还需要单独的密钥　密钥丢失无法恢复

这保护的是存储副本　网页代码和实时推理路径仍需信任　恢复后下一次提问会带上最近对话　[数据库本身的加密](https://developers.cloudflare.com/d1/reference/data-security/) 和 [对象存储本身的加密](https://developers.cloudflare.com/r2/reference/data-security/) 由服务商管理

重新发布时去掉 `--archive` 只会关闭入口　既有副本不会自动删除　更换后端也不会迁移　需要清理时先在每个模型下删除备份再关闭功能　另行检查服务商的备份保留政策

## Live voice

[中文语音设置](#实时语音)

### Direct calls from Cloudflare

The browser sends audio to your Worker. The live Durable Object opens an authenticated WebSocket to the Gemini Live API. GPT Live stays on the Mac route. Ordinary Gemini calls do not depend on your Mac. Only structured home proposals, approvals and results cross the home bridge. An offline bridge leaves the conversation running. To use your Mac for audio instead, choose the backup route explicitly.

| Provider | Cloud model | Worker secret |
| --- | --- | --- |
| [Google](https://ai.google.dev/gemini-api/docs/live-api/get-started-websocket) | `gemini-live-1` | `GEMINI_API_KEY` |

Start with the deployed text Worker. Run the Gemini secret command in the Worker directory and enter the key at the hidden prompt. Never commit credentials or copy a ChatGPT session token. No subscription linkage is required. Keep your existing text and archive flags on every deploy.

```sh
cd src/cloudflare
.tools/node_modules/.bin/wrangler secret put GEMINI_API_KEY
cd ../..
npm run cloudflare -- build --cloud-live
npm run cloudflare -- deploy --cloud-live
```

Select **云端直连** after login. For a smoke test stop the voice connector and ask a short question. Expect spoken audio and a cloud indicator. Restart the connector with your original lamp option and verify the brightness with a signed read. Check that an unconfigured provider returns HTTP 412 without using another route. A connected provider may still reject calls due to billing, model availability or a project restriction. Cloud calls use provider API quota and Cloudflare resources. Disabling direct calls with `--live` does not remove stored secrets. Delete unneeded secrets from the Worker and revoke unused keys at their issuer.

### Mac backup

After the text connector works, install OpenClaw on the same Mac. Check that it includes the OpenAI and Google realtime voice providers. This integration was tested with OpenClaw 2026.11.6 and Node 24. Adapter exports can change between releases.

| Web button | Model on the Mac | Local prerequisite |
| --- | --- | --- |
| GPT Live | `gpt-live-1-codex` | OpenClaw main agent with an eligible ChatGPT OAuth login |
| Gemini Live | `gemini-live-1` | An eligible Google key in `~/.openclaw/.env` as `GEMINI_API_KEY` |

Run from the repository root. Keep any existing `--workers-ai` or `--archive` flags on both build and deploy. Voice is off unless you add `--live` or `--cloud-live` on each deployment.

```sh
npm run test:cloudflare
npm run cloudflare -- build --live
npm run cloudflare -- deploy --live
node src/cloudflare/voice-install.mjs
```

Sign in on the HTTPS page and choose **实时语音** then select a provider and press **开始通话**. Allow the microphone. Try asking the model to count to ten and interrupt it. Selecting the other provider ends the first call and opens a fresh one. **结束通话** stops capture. Each call lasts up to ten minutes. A reverse proxy must allow the microphone on the document, the same origin WSS connection and both POST and WebSocket upgrade on `/v1/live`. Connect the Mac directly to the Worker.

The Worker exchanges the access code for a single use ticket valid for 15 seconds. In backup mode a separate Durable Object instance connects one browser to the Mac which sends audio to the provider. Cloudflare and any TLS terminating proxy can read the traffic. The text archive excludes voice and transcripts. Check provider data policies and charges before calling. Anyone with web access can consume voice quota. No automatic provider fallback or general OpenClaw tool execution is available.

### One optional Apple Home light

Use a dimmable light and an unlocked Mac with access to Apple Home. This example uses Mac Catalyst and requires Xcode, XcodeGen, Apple development signing and a unique App ID with HomeKit enabled. Set `DEVELOPMENT_TEAM` and `LAMP_BUNDLE_ID` in your local shell.

1. Copy `src/cloudflare/apple/Binding.swift.example` to `src/cloudflare/apple/Source/Binding.swift`. Enter the home, room and light names locally. Keep the service blank initially.
2. Run the following commands from the repository root. Allow Home access in the system prompt. Inspect the local result for a matching service ID. Do not post that result.

```sh
bash src/cloudflare/apple/build.sh
app="$PWD/src/cloudflare/runtime/JarvisLamp.app"
result="$(mktemp)"
open -n -W --stdout "$result" "$app" --args identify
cat "$result"
```

3. Set the one intended service ID in the ignored binding file and rebuild. Verify the light with a read before installing the optional binding.

```sh
bash src/cloudflare/apple/build.sh
open -n -W --stdout "$result" "$app" --args read
cat "$result"
node src/cloudflare/voice-install.mjs --lamp "$app"
```

4. Find the separate `lamp-access.txt` beside `access.txt`. Transfer it privately. Ask for the brightness and review the action on screen. Paste the lamp key only in the lamp field and choose **确认本次**. Use **取消** for any unexpected proposal. Each approval signs the call ID, nonce and exact action. It expires after 45 seconds. The page clears the key on hangup. Check **家庭已回读** for the verified state. A failed readback can mean a write already happened. Check Apple Home before retrying.

Run the installer without `--lamp` to remove the light binding from the running agent. Run `node src/cloudflare/voice-install.mjs stop` to unload the voice agent for this login. For permanent removal also move `~/Library/LaunchAgents/com.ollamaforge.example-live.plist` out of LaunchAgents and deploy without `--live`. A 503 indicates an offline connector. A 409 indicates an active call. Check `voice-status.json` in the local configuration directory. Keep the Mac awake and rerun the installer after moving OpenClaw or Node.

### Rooms and thermostat

The single light setup above is the default when a helper is supplied. To allow the whole named home, build the same signed helper with the exact home name and inspect its local catalog. Keep this output private. The service ID for single lamp mode is unnecessary with `--home-lights`. Both flags below are optional.

```sh
open -n -W --stdout "$result" "$app" --args catalog
node src/cloudflare/voice-install.mjs --lamp "$app" --home-lights --thermostat
```

Ask for a room and light or group by name. Review the label and number of lights before signing. The service IDs stay on the Mac. Ambiguous targets are rejected. Groups require all members reachable and brightness requires support from every member. Group writes are sequential and may partially complete. Check Home before retrying.

Thermostat mode requires exactly one reachable thermostat in that home. Check the temperature first. Each read and each change requires its own web confirmation. Setpoints use 16 to 30 degrees Celsius in half degree steps during heating or cooling only. Off and automatic modes are read only. The helper never switches modes. Keep the Mac awake and unlocked for home actions. Device names spoken in conversation and confirmed readings may reach the provider.

## 实时语音

### 云端直连

网页把语音传到 Cloudflare 再由 Worker 直连 Gemini Live　Mac 离线也能通话　家庭查询和控制需要 Mac 在线　GPT Live 始终使用 Mac 上的 OpenClaw　两条路径都不会自动切到另一家模型

先部署文字版　进入 `src/cloudflare`　运行下方命令配置 Gemini　在终端提示时输入密钥　不要使用 ChatGPT 登录凭据　不需要绑定任何订阅福利

```sh
.tools/node_modules/.bin/wrangler secret put GEMINI_API_KEY
cd ../..
npm run cloudflare -- build --cloud-live
npm run cloudflare -- deploy --cloud-live
```

原来启用文字云端模型和备份的请保留对应参数　直连会使用所选服务商的 API 额度及 Cloudflare 资源　密钥未配置时只能手动切到 Mac 备用　关闭直连可改用 `--live` 重新部署　不再需要的密钥请另行删除并到服务商撤销

### Mac 备用

先按前文装好文字连接器　在同一台 Mac 安装带有两种实时语音适配器的 OpenClaw

GPT Live 使用主助手已有的 ChatGPT 授权　模型为 `gpt-live-1-codex`

Gemini Live 使用 `gemini-live-1`　将有权限的 Google 密钥保存在本机 `~/.openclaw/.env` 的 `GEMINI_API_KEY` 中

在仓库根目录运行下面的命令　原来启用了云端文字或备份就保留对应参数　只用 Mac 可选 `--live`　保留直连请改用 `--cloud-live`

```sh
npm run test:cloudflare
npm run cloudflare -- build --live
npm run cloudflare -- deploy --live
node src/cloudflare/voice-install.mjs
```

登录网页后点 **实时语音**　选择模型后点 **开始通话**　允许麦克风　可以让它从一数到十再中途打断　切换模型会结束原通话并开始新通话　每次最长十分钟　点 **结束通话** 停止收音

备用模式需要 Mac 在线　声音经过 Cloudflare 和 Mac 发给所选服务商　中转服务可以读取内容　语音和字幕不进入文字备份　语音服务另计额度　不会自动切换服务商

### 只绑定一盏灯

在已解锁并能使用 Apple 家庭的 Mac 上准备 Xcode 和 XcodeGen　使用支持 HomeKit 的开发签名　在本机设置 `DEVELOPMENT_TEAM` 和 `LAMP_BUNDLE_ID`

按照上方 [灯具编译步骤](#one-optional-apple-home-light) 复制本地绑定文件　填入家庭和房间及灯名　先用 identify 查出目标灯的服务编号　只绑定一个编号后重新编译　用 read 回读成功后再带上 `--lamp` 安装

从访问码所在目录单独取出 `lamp-access.txt`　只粘贴到网页灯控框　先问灯的亮度　核对请求后点 **确认本次**　每次授权只对应当前通话的一次操作　四十五秒失效　挂断后清空密钥　以 **家庭已回读** 为准　回读失败时请先查看家庭应用再决定是否重试

网页显示服务离线时检查配置目录的 `voice-status.json`　更换 Node 或 OpenClaw 安装位置后需要重新执行安装命令　去掉 `--lamp` 重装可关闭灯控　去掉 `--live` 和 `--cloud-live` 重新发布可关闭语音入口

### 全屋灯光和温控器

默认只允许绑定的单灯　启用全屋灯光时在本机绑定文件填入家庭全名并重新编译　无需填写单灯编号　沿用上方编译步骤中的变量　只在本机查看清单

```sh
open -n -W --stdout "$result" "$app" --args catalog
node src/cloudflare/voice-install.mjs --lamp "$app" --home-lights --thermostat
```

两个选项可分别移除　房间和灯组按名称匹配　先问亮度再核对网页上的名称和灯数　名称有歧义时拒绝执行　灯组逐盏执行　部分失败请先查看家庭应用　调光要求所有成员均支持亮度

温控器需要家庭中只有一台且在线　查询和调温都要逐次确认　只在制冷或制热模式可设置摄氏十六到三十度　步长半度　关闭和自动模式只读　不会主动切换模式　家庭操作需要 Mac 已解锁　语音中说出的设备名和回读结果会传给语音模型
