# OllamaForge

[English](README.md) | **简体中文**

[交互演示和安装指南](https://widmonstertony.github.io/OllamaForge/?lang=zh) · [混合模式说明](HYBRID.md#中文) · [MIT 许可证](LICENSE)

**OllamaForge 把你电脑上的模型接到个人助理。** 我平时在手机上找 JARVIS，问它最近错过了什么、哪些消息需要回复。需要写代码时，再让 DeepSeek Harness 或 Codex 使用同一台电脑上的模型。

### 手机网页也能选择本机和云端模型

[查看实际部署](https://tonytan.me/jarvis)　[生成部署命令](https://widmonstertony.github.io/OllamaForge/?lang=zh#cloudflare)　[中文教程与架构图](src/cloudflare/README.md#中文)　[查看源码](src/cloudflare)

在手机打开自己部署的网页　输入访问码后默认使用 Mac 上的模型　出门后 Mac 休眠也可以手动选择云端模型开始新对话

| 选择 | Worker 验证访问码后的路径 | 所需条件 |
| --- | --- | --- |
| 本机 | Durable Object 通过 Mac 主动建立的连接转发到 Ollama 或 OllamaForge | Mac 保持唤醒并运行本地模型 |
| Workers AI | 通过 AI 绑定调用千问或 GPT OSS | 部署时加上 `--workers-ai` 并在网页选中云端模型 |

[接入 GPT Live 和 Gemini Live](src/cloudflare/README.md#实时语音)　Cloudflare 直连 Gemini Live 时 Mac 离线也能通话　GPT Live 和 Gemini 备用线路走 Mac 上的 OpenClaw　可按需接入 Apple 家庭灯具和温控器　每次操作都需网页确认

切换文字模型会清空网页对话　本机失败不会自动转到云端　两条路径都经过能读取正文的 Cloudflare　可选 D1 或 R2 手动加密备份　默认关闭　网页没有 OpenClaw 邮箱和桌面权限

开源示例含独立[网页](src/cloudflare/chat.html)和[验收测试](tests/test-cloudflare.mjs)　线上案例另有私人界面和公开插件目录　聊天需要机主的访问码

### 从个人助理开始

Mac 用户先安装 Node.js 24.22.3 或更新的 24.x 和 npm，再双击 [JARVIS.command](macos/JARVIS.command)。不需要安装 Codex。

| 我想做什么 | 入口 |
| --- | --- |
| 查看已有助理 | 启动时查看 QQ、微信和晨报状态。选 **1** 打开原 OpenClaw 控制台 |
| 第一次用小龙虾 | 先启动本地模型，选 **2** 安装并打开独立的 OpenClaw。选 **5** 实测回复 |
| 从手机聊天 | 选 **3** 接 QQ，选 **4** 接微信 ClawBot。已接入的渠道留在原服务 |
| 在 Windows 上使用 | 见 [Strata 接入说明](#openclaw-和-leettutor-jarvis-连接-stratawindows) |

**我的使用方式**　早上 8 点，JARVIS 汇总邮件和微信群未读，把待办发到手机的私人晨报。白天可以问“最近八小时我错过了什么？”或让它拟一条回复。这个例子需要自行配置设备桥、邮箱授权、定时任务和推送。扫码接入微信 ClawBot 只提供私聊，不会自动读你的其他聊天。

![从 QQ 和微信连接 OpenClaw，使用本地模型和选配的云端服务](docs/route.svg)

## 项目目录

| 你想做什么 | 入口 |
| --- | --- |
| 连接小龙虾或 JARVIS | [OpenClaw 接入](src/openclaw/) · [Strata](src/strata/) |
| 修改 DeepSeek Harness | [启动入口](deepseek-harness.mjs) · [辅助模块](src/harness/) · [进度界面](deepseek-progress/) |
| 在 Codex 里切换云端和本地模型 | [混合模式](HYBRID.md#中文) · [Codex 源码](src/codex/) |
| 找安装脚本或模型模板 | [Windows](windows/) · [macOS](macos/) · [模型模板](models/) |
| 跑回归测试 | 在仓库根目录执行 `npm test`，测试放在 [tests](tests/) |

macOS 可双击 [OpenClaw.command](macos/OpenClaw.command) 安装独立的 OpenClaw 并连接本地模型。Windows 可通过 Strata 接入。个人账号、会话、消息及晨报配置留在本机。

已有的快捷方式、登录任务和 Harness 配置依赖根目录里的一些固定路径。升级时请保留这些文件，从仓库根目录运行原来的 npm 命令。

## macOS 上的 OpenClaw、QQ 和微信

安装 Node.js 24.22.3 或更高的 24.x 和 npm，先启动本机模型服务。双击 `macos/OpenClaw.command` 或在仓库根目录运行 `npm run launch:macos-openclaw`。首次启动下载 OpenClaw 2026.11.6，验证配置后打开本地控制台。保持终端打开，按 Ctrl+C 只停止独立实例。

安装器优先复用独立配置，再读取原 OpenClaw 的本地模型参数，否则查询 Ollama 的 11434 端口。仅接受无需私有密钥的本机 HTTP /v1 接口。没有自动下载模型。若服务有多个模型，请在首次安装时指定参数。

```sh
npm run setup:macos-openclaw -- --base http://127.0.0.1:3081/v1 --model MODEL_ID --context 131072
npm run test:macos-openclaw
npm run status:macos-openclaw
npm run connect:macos-qq
npm run connect:macos-wechat
npm run launch:macos-openclaw
```

把 `MODEL_ID`、端口和上下文长度替换为服务实际值。安装目录为 `~/Library/Application Support/OllamaForge/OpenClaw`，默认网关只监听本机 19789。自测使用临时配置和 20789 端口，向本地模型发一次随机校验码，不连接渠道。原 JARVIS 的账号、会话、启动项和晨报不会复制到新实例。

**接入渠道**　先停止独立实例，保留原 JARVIS 运行。按需执行上面一个接入命令，在本机终端按提示扫码，再启动独立实例。已在原 OpenClaw 配置的渠道会跳过。新 QQ 机器人只允许白名单私聊，群聊关闭。微信 ClawBot 用于私聊，微信私人收件箱和群摘要依赖另行部署的设备桥。状态命令区分原服务与独立实例，只显示运行状态。接入账号后，消息会经过对应平台。

## 可选的 Codex 接入

**Windows / macOS 可选统一菜单**：配置好本地模型后执行 `npm run hybrid:enable`。
详见[动态混合网关](HYBRID.md#中文)：登录静默自启，官方目录自动刷新，本地按需加载。

默认情况下，原生 Codex 自己管理云端提供商及完整、自动更新的模型目录。
OllamaForge 的默认接入不修改原生 config.toml、云端默认模型、认证、插件或运行中的对话。
本地模型使用独立的 Codex CLI 配置。旧版“全局混合提供商/目录”方案已停用：
它会把云端对话绑定到本地提供商，也会让更新后新增的原生模型缺失。

## 不影响原生 Codex 的安装

准备 Node 24.22.3+、Ollama 和自行安装的本地模型，克隆仓库后运行：

~~~sh
npm run setup
npm run models
npm run local:codex
~~~

Windows/Linux 的 setup 只在 Codex 配置目录旁生成 ollamaforge-local.config.toml 和
ollamaforge-local-models.json。本地 CLI 仅对自己的进程使用该配置；
桌面云端继续使用 Codex 原生目录与连接，不下载模型、不复制云端认证、
不固定云端名单、不重启 Codex。桌面入口只打开原生应用，不关闭正在运行的对话。
指定本地模型可运行 npm run setup -- --model <已安装名称>。

## Windows 桌面入口

- Codex（官方云端）：官方应用图标，快捷键 Ctrl+Alt+C。直接打开原生应用，
  保留原对话和自动更新的云端模型，不运行配置切换脚本。
- DeepSeek + Strata：鲸鱼/层纹图标，快捷键 Ctrl+Alt+D。打开独立中文 Harness，
  使用已保存的本地模型和工作区。

安装会清理本仓库的旧「本地 Codex（GUI）」及「云端 Codex」入口。
Harness 冷启动可能超过一分钟，隐藏入口最多等待五分钟确认认证网页可用；
重复打开复用服务，不重启正在运行的会话。

## macOS 本地入口

macOS 的 npm run setup 和 npm run launch 保留独立终端及隔离 CODEX_HOME 的入口。
上面的 local:codex 专用配置命令用于 Windows/Linux，原生桌面云端配置保持独立。

### macOS

Apple Silicon 上已安装 Qwen 3.8 27B 时，可配置带 Chrome 与原生电脑控制的 Harness：

```sh
npm run setup:macos-harness
npm run launch:macos-harness
```

配置会复用已有权重创建 128K 和 64K 别名，默认使用 128K，并生成桌面快捷方式。
它按需启动 Ollama，使用独立 Harness 配置；64K 可在模型选择器中切换。
文件、终端、浏览器和原生控制工具使用精简的目录，降低首轮提示开销。
原生控制需要 macOS 辅助功能与屏幕捕捉权限；本机实测使用了 64GB 统一内存。
128K 已用 68,050 输入 tokens 验证前文找回，未宣称填满整个窗口的质量表现。

Apple Silicon 可以显式选择 Ollama 的 MLX/NVFP4 后端；DFlash2 版还带推测解码。
先安装所选模型，再配置 Harness（下面的 `ollama pull` 会下载约 19GB）：

```sh
ollama pull qwen3.8:27b-dflash2-nvfp4
npm run setup:macos-harness -- --model qwen3.8:27b-dflash2-nvfp4
```

也可指定 `--model qwen3.8:27b-mlx`，或用 `--model qwen3.8:27b` 回到 GGUF。
不同后端使用各自的 128K/64K 别名，共享已有权重；普通启动和桌面快捷方式会记住
已选后端。配置命令本身不下载模型，不改 Codex 的云端设置。

Apple Silicon 上，如果 Ollama 已安装 Qwen4 35B A3B Abliterated MLX INT4 + MTP 的 128K 别名，
首次配置会优先选择它。已有 Harness 配置可运行：

```sh
npm run launch:macos-harness -- --model qwen4-35b-a3b-abliterated-mlx-4bit-128k:latest
```

原桌面快捷方式在下次启动时使用保存的模型。对这个 Ollama 模型，Harness 单独传递末尾的
LF 或 CRLF，确保文件写入工具保留指定的换行。

#### Apple Silicon 可选配置：Flash Next

适用于统一内存至少 64 GiB、macOS 26.2 及以上、Python 3.11 及以上的 Mac。
先按上文配好 Ollama Harness，再安装
[Swift 1.5 Flash Next Abliterated 2.75bpw](https://huggingface.co/Karataete/Swift-1.5-Qwen3.8-Flash-Next-abliterated-Sushi-2.75bpw)
和 [Sushi 1.11.1](https://github.com/beamivalice/sushi/releases/tag/v1.11.1)。
使用前请查看模型许可及拒答行为的改动。首次安装建议预留 90 GiB 空间。
权重约 81.22 GB，支持断点续传。安装程序按固定版本校验 67 个文件，
复用 `~/.sushi/models` 下已有的文件，遇到校验失败会停止。

```sh
npm run setup:flash-next
npm run launch:macos-harness
npm run verify:flash-next   # 可选，仅离线校验权重
```

* DeepSeek 保留原来的 Ollama 默认模型，在列表中选择 Swift 1.5 Flash Next。
  新增 Ollama 别名后可重跑安装命令刷新列表。重新连接时若路由服务离线，会沿用原来的 Ollama 配置。
* 在 Codex 选择 **OllamaForge 本地** 后新建聊天，或执行 `npm run chat:flash-next`。
  执行 `node macos/new-model-chat.mjs qwen4` 可新建本地 Qwen4 MLX 对话。
  旧的 `qwen` 入口仍使用 3081。安装程序备份有改动的 Codex 配置，
  只修改 `model_providers.ollamaforge_local`，保留云端自动发现和原有会话。
  若列表尚未刷新，可等任务结束后重开 Codex。
* 两个用户级 LaunchAgent 仅监听本机，11440 提供兼容版本参数的目录，
  11441 串行处理本地请求。切入 Sushi 前释放受管的 Ollama 权重，
  切回 Ollama 或空闲两分钟后关闭 Sushi（11442）。纯文本配置启用
  MTP、131,072 token、8-bit KV、43 GiB 内存预算和 6 GiB 磁盘前缀缓存。
  `~/.sushi/kv-cache` 可保留由输入计算出的中间结果，重启后也能复用。
  淘汰缓存只会增加重算时间。仅发给 Sushi 的 Responses 请求会过滤托管网页搜索工具。
  安装程序不调整系统内存限制。

在一台 64 GB 的 M5 Max 上，关闭思考，预热后三次生成 256 token 代码，
Flash Next 和 Qwen4 MLX 的中位速度分别是 104.5 和 112.7 token/s。
约 128K 输入下两者都找回了标记，生成速度分别是 59.8 和 88.8 token/s。
切回 Flash 并预热后，追问复用了 126,976 token，首字等待从首次的 98.9 秒降至 3.6 秒。
具体表现取决于负载。

#### 可选的 Huihui Qwen 3.8

可选的 Huihui Qwen 3.8 27B Abliterated 使用 [MLX 4-bit affine 权重](https://huggingface.co/daguoagi/Huihui-Qwen3.8-27B-abliterated-MLX-4bit/tree/04e51e1be8e1388f38fff8ec567a6e3277769e76)。
将权重和配置下载到 `mlx` 目录，并把下列 `Modelfile` 放在其上一级目录。

```text
FROM ./mlx
TEMPLATE {{ .Prompt }}
RENDERER qwen3.8
PARSER qwen3.5
PARAMETER num_ctx 131072
```

在同一目录运行 `ollama create huihui-qwen3.8-27b-abliterated-mlx-128k -f Modelfile`，
然后在 OllamaForge 运行 `npm run launch:macos-harness -- --with-abliterated`。
选择器会加入该模型及其实际量化，当前默认模型继续用于新对话。

也可以给已导入的 Huihui INT4 模型加上 DFlash2 草稿。将 Inco AI 的
[草稿权重与配置](https://huggingface.co/incoai/Qwen3.8-27B-DFlash2/tree/015e795645c74b1a0eeef3b570031fb62e769bc5)
下载到 `dflash2` 目录，并在其上一级目录保存 `Modelfile.dflash2`。

```text
FROM huihui-qwen3.8-27b-abliterated-mlx-128k:latest
DRAFT ./dflash2
PARAMETER num_ctx 131072
PARAMETER draft_num_predict 7
```

```sh
ollama create huihui-qwen3.8-27b-abliterated-mlx-dflash2-128k -f Modelfile.dflash2 --draft-quantize nvfp4
npm run launch:macos-harness -- --with-abliterated --with-abliterated-dflash2
```

加速版复用原 INT4 主权重，草稿单独量化为 NVFP4。两个版本均可从选择器选用。

用相同的短提示、约 3 万 tokens 长提示、连续追问和工具调用测试已安装模型：

```sh
npm run benchmark:macos -- qwen3.8-codex-128k:latest qwen3.8:27b-mlx qwen3.8:27b-dflash2-nvfp4
```

结果保存在忽略的 `.runtime/performance/` 中。基准分别记录首字延迟、生成速度、
提示缓存、运行后端和工具结果找回；输出速度不能代替回答质量评测。

本机 2026-11-12 的一次电池供电测试（M5 Max 40 核 GPU、64GB、Ollama 0.40.16，
128K 容量、关闭思考、temperature=0、每次最多生成 256 tokens）：

| 后端 | 短代码生成 tokens/秒，两次 | 29,624 tokens 首字等待 | 长文追问首字等待 |
| --- | --- | --- | --- |
| 原 GGUF / Q4_K_M | 64.1 / 63.6 | 54.85 秒 | 0.44 秒 |
| MLX / NVFP4 | 65.6 / 74.1 | 44.59 秒 | 0.32 秒 |
| MLX / NVFP4 + DFlash2 | 105.6 / 103.2 | 49.28 秒 | 0.31 秒 |

三个版本都通过自主工具调用和随机结果找回。DFlash2 的 128K 别名还通过了
70,335 输入 tokens 的开头标记找回。详见 [测试数据](macos/benchmark-m5-max.json)。
DFlash2 对代码生成更快，但不保证每种任务最快；本次普通 MLX 的长文追问生成
也有快于 DFlash2 的情况。测试结束时 GPU 驻留分别约 18.5 / 23.3 / 24.9GB，
包含各自缓存状态，不能全部归因于草稿模型。DFlash2 机制和当前模型量化变化
需要分开评估，不能把吞吐提升当作回答质量相同的证明。

执行 `npm run setup`，会生成「本地 Codex（Ollama 直连）.command」。
也可以指定已经安装的模型：

```sh
npm run setup -- --model qwen3.5-codex-fast-16k
```

双击快捷方式打开独立 Codex 终端。它会按需启动 Ollama，检查模型是否已安装，
然后连接本地 Responses API。在终端里可用 `npm run launch` 启动同一入口。

如果旧版 Ollama 集成已经接管 Codex 桌面，执行 `npm run disconnect`。
它会备份配置并清理已知的集成覆盖项，保留桌面设置和会话历史。
等正在运行的任务结束后，退出并重开桌面 Codex。Ollama 自带的 Codex 桌面集成
保持关闭，桌面云端模型由 Codex 原生刷新。

### Intel Mac 与 Radeon Metal

已安装 LeetTutor 的 AMD Metal llama-server 和 Qwen 3.5 9B 权重时，执行：

```sh
npm run deploy:macos-metal
npm run install:macos-metal-shortcuts
```

「本地 Codex.command」打开独立的 Metal 终端。适配器使用 8K 上下文，
显卡进程空闲五分钟后退出。「云端 Codex.command」恢复已知的旧版 Ollama 路由，
然后打开桌面 Codex。


## 清理旧版全局接入

~~~sh
npm run repair:native
~~~

命令先备份 config.toml，仅清理确认属于 OllamaForge 的全局提供商、回环地址和目录覆盖。
其他提供商、用户设置及旧本地目录文件都保留。清理后由原生发现返回账户当前可用的全部模型，
包括以后新增的模型。如果旧本地模型被设为全局默认，需先选择原来的云端默认模型；
修复不会猜测并覆盖这个选择。

原生会话的索引误标可按下面的命令保留原 ID 修复；真正跨提供商才需明确选择分支。
不再承诺旧对话中原地无缝切换云端/本地。需要本地 GUI 时，可继续使用下面已有的
OpenClaw 和 DeepSeek Harness，它们独立于原生云端模型目录。

## macOS 独立 DeepSeek 应用

在每台 Mac 本机安装 Node.js 24 和 Xcode 命令行工具
先启动已配置的 OllamaForge 本地模型服务或装有聊天模型的 Ollama
双击 [DeepSeek.command](macos/DeepSeek.command) 即可编译安装并启动
也可以在仓库目录运行

```sh
npm run deploy:macos-deepseek
npm run start:macos-deepseek
```

安装位置为 `~/Applications/DeepSeek Harness.app`　桌面同时创建快捷方式
独立窗口使用系统 WebKit 加载本机 Harness　关闭窗口会保留后台任务
按 ⌘R 重新连接　只重建窗口时运行 `npm run install:macos-deepseek`
请保留仓库和 Node 安装目录　移动后在新位置重新安装

已有连接会保留默认模型及工作区　升级时若有任务正在进行会暂停升级
首次安装优先识别 3081 和 3091 上的 OllamaForge 模型及其实际上下文
没有这两套服务时会选择最多两个本地 Ollama 聊天模型　默认上下文上限 32K
不会下载模型权重　其他兼容服务可以用 `--base-url` 和 `--model` 和 `--context` 显式接入

如已安装 Hermes CLI 可选运行 `npm run start:macos-hermes`
单独配置放在 `.runtime/hermes-mac`　退出命令后本机 8096 路由随之关闭
双服务模式下两个助手在本机 39081 协调请求　等忙碌的任务结束再切换
实际卸载由模型服务负责　直接请求模型的其他客户端不经过此队列

### 在另一台 Mac 上启动 128K 双模型

先准备 Apple Silicon 原生 Python 3.10 或更新版本及与本机系统匹配的 Splash 发行包
在终端将下面五个变量设为这台 Mac 上已有的目录　路径可以包含空格

| 变量 | 目录 |
| --- | --- |
| `SPLASH_DIR` | 含 `install/launcher.py` 和 `python/bin/python3` 的 Splash 运行时　测试版本 1.7.7 |
| `QWEN4_DIR` | Qwen4 35B A3B 4bit Abliterated 的原始 MLX 权重 |
| `DFLASH2_DIR` | 对应 Qwen4 的 DFlash2 草稿模型　建议和主权重一起放在快速 SSD |
| `QWEN38_DIR` | Qwen3.8 27B Abliterated 的 MLX 权重 |
| `MLX_VENV` | 27B 的 Python 虚拟环境　测试版本为 `mlx==0.32.4` 和 `mlx-lm==0.32.2` |

在已有仓库里运行　全新克隆可跳过第一行

```sh
git pull --ff-only
npm run start:macos-qwen -- --save \
  --runtime "$SPLASH_DIR" --weights "$QWEN4_DIR" --draft "$DFLASH2_DIR" \
  --mlx27 "$QWEN38_DIR" --python27 "$MLX_VENV/bin/python"
npm run start:macos-qwen -- --check
npm run start:macos-qwen
```

只用 35B 时将整行 `--mlx27` 参数替换为 `--only35`
首次运行用 `--save` 保存到当前用户的 `~/Library/Application Support/OllamaForge/qwen-pair/settings.json`
换盘后用新路径重跑保存命令　只读检查只验证路径和预算　不会加载模型
未保存时也能读取同一用户已有的 `qwen4/splash-backend.json` 和默认模型目录
本命令不下载模型也不替换原有服务　端口已被占用时不要重复启动

保持终端运行　另开终端首次部署 `npm run deploy:macos-deepseek`
Harness 会从 3081 和 3091 发现模型　3082 和 3092 留给内部引擎
请求通过本机回环地址的 `/v1/chat/completions` 发送　切换前会等上一条请求完成并释放旧模型
访问 `/health` 可查 `engine` 和 `startup_phase`　按 Control C 退出
27B 采用 4 位 KV 和 512 token 分块　35B 采用 int8 KV 和 DFlash2

48 GiB 机器默认给 Splash 30 GiB 总预算和 17200 MiB 专家缓存　内存较少时自动下调
可用 `--memory-gib` 和 `--expert-mib` 调整　预算不代表能在任意机器跑满 128K
第一次校验文件或换盘可能更久　90 秒后结合读取进度和预热步数判断　停滞 45 秒或总耗时达到 240 秒才判为超时
进程退出或有效窗口不足 131072 会提前报错
如另有兼容的 35B MLX VLM 环境可在保存时添加 `--fallback35 "$MLX35_DIR" --python35 "$VLM_VENV/bin/python"`
只有显式配置后才会在 Splash 启动失败时回退　失败后五分钟内新启动会沿用备用引擎　不会重放已发出的推理

## Windows 双模型切换

```powershell
npm run deploy:dual-deepseek
```

在 Windows x64 上使用支持 CUDA 13 的 NVIDIA 显卡。安装程序复用正在运行的 128K Flash Next IQ3_S 服务。缺少该服务时会调用 SC117 版 3.8 安装程序。首次安装两套模型请为模型和组件预留约 90 GB，另在系统盘保留约 10 GB 供 Strata 转换千问 4。仅需连接已安装并启动的 3.8 和已安装的 4 时，可运行 `.\windows\Connect-DeepSeekQwen4.ps1 -Dual`。

用原 **DeepSeek + Strata** 图标或 **Ctrl+Alt+D** 打开中文界面。新对话默认使用千问 3.8 Flash Next IQ3_S（8080），在模型菜单选 **千问 4 Compact Abliterated · 128K · 高速**（8084）可切换。两者都支持 128K。3.8 能看截图，千问 4 使用文字和辅助功能树。电脑控制、Chrome 和本机已登录的 GitHub CLI 共用原工作区。切换后第一次请求会重新加载模型并读取必要的历史。

Harness 会等另一个模型的请求处理完再释放其显存，闲置五分钟自动卸载。游戏监控开启时，进入游戏会释放空闲模型，退出游戏后按需加载。直接请求两个端口的外部程序不经过 Harness 的切换逻辑。

## Windows 上的 Hermes + Strata

已按上一节部署双模型、开启 Strata 游戏监控并登录 GitHub CLI 的电脑，在同一个仓库目录运行 `npm run deploy:hermes`。需要 Google Chrome。首次安装会下载固定版本的 Hermes Agent、运行环境和电脑控制驱动。已有双模型的电脑无需重装 DeepSeek。用 `npm run deploy:hermes -- -Workspace "D:\Code"` 指定工作目录，默认使用仓库的父目录。

双击桌面 **Hermes + Strata**，或运行 `npm run start:hermes`。中文界面用本机 Chrome 打开，默认千问 3.8 Flash Next IQ3_S，两个模型均为 128K。在 Hermes 对话里单独发送以下命令之一，只切换本次会话。

```text
/model qwen4-35b-a3b-compact --provider custom:strata --session
/model qwen3.8-flash-next-iq3_s --provider custom:strata --session
```

界面和路由仅监听本机 9126 和 8096。聊天复用 Strata 的 8080 和 8084，沿用五分钟闲置卸载、游戏期间暂停和退出游戏后按需加载。切换前等待另一模型的当前请求结束。工具步骤之间启动游戏可能暂停后续请求，退出后在原会话继续。电脑控制需要交互确认，GitHub 使用本机 `gh`，网页自动化使用 Hermes 的 Chrome 工具，日常 Chrome 的登录状态不会复制到自动化配置。

Hermes 的独立配置和历史位于 `%LOCALAPPDATA%\OllamaForge\Hermes`。安装不会改写 Codex、OpenClaw 或 DeepSeek 的设置和历史。Chrome 拒绝接收新标签时，在原窗口按 Ctrl+T，打开 `%LOCALAPPDATA%\OllamaForge\Hermes\desktop-login\open.html`（用 Ctrl+O 选择文件），再双击桌面图标。此文件仅供当前用户使用，请勿分享。直接访问端口可能缺少一次性登录。排错可查看 `%LOCALAPPDATA%\OllamaForge\Open-HermesStrata.host.stderr.log`。

## Windows 千问 4 Compact Abliterated

在 Windows x64 电脑上，从仓库根目录执行一条命令，安装模型和 Harness 并创建或更新 **DeepSeek + Strata** 桌面图标。

```powershell
npm run deploy:qwen4-deepseek
```

需要受支持的 Node.js/npm、支持 CUDA 13 的 NVIDIA 驱动和 12 GB 级或以上显卡，首次部署请预留约 30 GB 磁盘空间。Chrome 工具使用已安装的 Google Chrome，GitHub 工具使用本机已登录的 `gh`。已有工作区、对话和工具设置继续沿用。更新已有部署时，在原 checkout 执行。登录 Windows 后点同一个图标即可。

首次部署会先检查新 checkout 的目录权限。需要修复时，只给当前目录所有者补齐隔离 PowerShell 所需的权限，并备份原 ACL。已有 Harness 状态时跳过这项预检。

也可单独运行本地文字聊天服务。默认使用 128K、int8 KV、单会话、关闭思考和 MTP。Strata v0.2.49 使用统一引擎和提示词查找。在 RTX 4090 Laptop 16 GB、64 GB 内存机型上使用 1024 分块。下载使用固定版本和 SHA-256 校验。

```powershell
.\windows\Start-Qwen4Compact.ps1 -Install -Lazy
```

打开 <http://127.0.0.1:8084/> 聊天。API 地址为 `http://127.0.0.1:8084/v1`，模型 ID 为 `qwen4-35b-a3b-compact`，实际加载 SC117 的 Compact abliterated 权重。下次启动可省略 `-Install`。`-Lazy` 在收到请求时加载模型，空闲五分钟后释放显存。需要更长输入时加 `-Context 262144`。可用 `-DataDirectory` 指定 SSD 目录，后续启动使用同一目录。已有 DeepSeek 工作区及 Codex 连接继续使用原来的配置。

在上述笔记本上，三道中文题各生成 256 个 token，128K 档实测普通解码 109–112 token/s，新版 MTP 为 76–83 token/s。一次 21,545-token 的合成长输入耗时约 7 秒出首字，续聊复用 21,800 个 token 后首字约 0.11 秒。256K 档通过了 259,632-token 的单次检索测试，首次读取耗时 93 秒。

模型已安装时，可用 `.\windows\Connect-DeepSeekQwen4.ps1` 单独更新连接。图标会按需在后台启动模型服务。文字模型通过 Windows 辅助功能树操作桌面，通过 Chrome DevTools 操作网页。

在 DeepSeek Harness 中，128K Compact 每次模型请求最多可生成 16,384 token，思考和正文共用这份预算。摘要的上限仍是 2,048 token。

启动器选择显存最大的受支持 NVIDIA 显卡。16 GB RTX 4090 Laptop 搭配 64 GB 级内存时，128K 自动使用 `1024` 预填充分块。其他机型和上下文使用引擎默认值。已有的 `.runtime/qwen4-compact/prefill-chunk-128k.txt` 继续优先于自动选择。

## Windows Strata IQ3_S 128K

### 一键部署 SC117 Abliterated

在 Windows x64 上安装受支持的 Node（24.x 至少 24.22.3，或 26.x 至少 26.13.1）、支持 Codex 网关的 Ollama 和 NVIDIA 驱动，并打开过一次 Codex。全新部署建议 SSD 预留 90 GiB。硬件检查要求系统报告至少 60 GiB 内存，至少一张 NVIDIA 显卡报告 11 GiB 显存。

~~~powershell
npm run deploy:strata-abliterated
~~~

命令部署 SC117 的 Qwen3.8 Flash Next Abliterated IQ3_S，注册登录启动任务，接好 Codex 本地配置，启动中文 DeepSeek Harness，并创建 **DeepSeek + Strata** 桌面快捷方式。已接入 Strata 的 OpenClaw、JARVIS 等客户端沿用同一个本地模型 ID。首次接入这两个可选客户端见下方助手章节。

数据默认存放在与仓库同级的 **Strata-data**。可以用 `-DataDirectory` 选择其他 SSD，也可以用 `-ModelDirectory` 指向存有两个原名 SC117 分片的目录。例如 `npm run deploy:strata-abliterated -- -DataDirectory "E:\AI data" -ModelDirectory "E:\Models\SC117\IQ3_S"`。安装器按固定版本的 SHA-256 校验两个文件，支持断点续传，单独建立 pack，保留已有权重。上下文 131,072，KV 为 Q4_0，MTP 和 drafting 关闭。消融已写入权重，显卡和常驻内存预算按目标机器选择。

在 Windows 上运行 `npm run check:strata` 可预览选中的显卡和内存预算。64 GB 级机器中，系统识别的物理内存达到 63 GiB、显存达到 15,360 MiB 时，常驻专家预算为 30 GiB。其他受支持的 64 GB 配置从 28 GiB 起。预算随物理内存增加，最高 48 GiB。低于上限时使用 1 个 2,048 MiB 会话缓存槽位，达到上限时 2 个槽位共享 2,560 MiB。安装器至少预留 2,048 MiB 显存，预填充分块由 Strata 自动选择。

分配专家缓存时预留 9 GiB 系统内存，内存紧张时引擎可减少实际分配量。后续推理缓冲和其他应用仍会消耗可用内存。RTX 4090 Laptop 16 GB 实测中，30 GiB 比 28 GiB 少读文件，较短的请求用时仍有波动。Windows 启动器在私有副本中调用 Strata 自带的参数探测器，检查引擎帮助中未列出的内存参数。部署和冷启动会同时核对已保存的预设与实际生成的引擎参数。

已有安装拉取更新后，可在空闲时运行 `npm run restart:strata`，也可以等下次主动使用本地模型时冷启动。启动器会识别旧版 SC117 默认参数，确认启动计划无需下载后再升级。登录时保留自定义预设。重新执行部署命令则按本机硬件重新配置。长上下文运行时尽量避免同时启动其他高内存负载。

[固定版本的模型分片](https://huggingface.co/SC117/Qwen3.8-Flash-Next-GSQ-RCO-abliterated-GGUF/tree/90a3350cd800ec1fe0d1660a38414ad9e985782f/IQ3_S)

### 其他 Strata 命令

**Windows 按需加载和游戏自动释放显存** 随 `npm run deploy:strata-abliterated` 安装。已经装好 IQ3_S 128K 的机器可运行 `npm run startup:strata`。已有后台任务的机器拉取更新后，注销并重新登录 Windows 即可加载新版监控和网关。

登录时只启动轻量服务，默认不加载 Strata 权重，无需额外开关。在 Codex 发起本地请求或主动打开助手时才会启动本地模型，首次冷启动可能需要几分钟。

最后一次推理结束后闲置 **5 分钟**，Strata 会在下一次定时检查时释放模型显存（通常在第 300–330 秒）。推理中和排队中的请求会阻止卸载。状态检查不会延长计时。接口仍在监听，下次请求自动加载，首条回复会多等一段时间。原有会话保留，内存里的推理缓存会释放。

使用支持 `--set idle-unload=300` 的 Strata Terminal（已验证 0.1.66）。兼容的 Windows 自带 Python 版本会在 `.runtime/strata-standby` 生成私有服务副本，沿用原来的权重和解释器。请求结束约 3 秒后暂停显卡采样，下次请求自动恢复。自定义解释器或无法识别的采样器保留原生监控。已启动的旧服务可在没有任务时运行 `npm run restart:strata` 应用新设置，或等下次冷启动。

监控每 5 秒检查 Windows Game DVR 记录的程序路径、已知游戏进程和启动器信号。识别到游戏后，等本地请求和队列清空，再用 Strata 的 `/v1/unload` 卸载模型。最后一个游戏退出 45 秒后只解除请求限制，模型保持待机，直到下一次本地请求。日志在 `%LOCALAPPDATA%\OllamaForge\startup.log`。

游戏监控管理本仓库的 Windows Strata IQ3_S 128K 服务（8080）和新版 Compact 128K 服务（8084），需要支持 `/v1/unload` 和请求队列指标的 Strata。游戏期间 Codex 暂停向 3.8 发送新请求，云端照常使用。直接访问推理端口的其他客户端仍可能主动唤醒模型。独立的 Ollama 不受此功能控制。

~~~powershell
npm run check:strata
npm run download:strata -- -EnableStartup
npm run setup:strata
npm run startup:strata
npm run start:strata
npm run restart:strata
npm run startup:strata:disable
~~~

下载必须显式运行，并需要兼容的 NVIDIA GPU、足够内存和 SSD 空间。
保留现有运行包、预设和登录任务；接入只写本地专用配置。
Strata 请求继续使用现有回环桥接，原生云端模型不经过它。后台服务没有终端窗口。
已有上下文策略保留电脑、Chrome、GitHub 工具，其预算仅影响本地请求。
OpenClaw/JARVIS/Harness 的接入也不会修改原生 Codex 云端模型目录。

## 保留原 ID 修复原生对话

~~~sh
npm run repair:thread -- --thread <原对话UUID>
npm run repair:thread -- --thread <原对话UUID> --apply
~~~

默认诊断和修复都不会新建聊天。如果原始会话头一直是 openai，只有索引被旧桥接误标为
ollamaforge，命令会备份状态数据库和完整历史，只纠正这一条索引字段，恢复原 ID，
并逐条比对已有轮次和内容。索引修正不改历史、文件、时间戳或权限字段。
活动中的原对话或不能证明原生来源的记录会被拒绝。修复后重新点原链接，刷新桌面缓存的旧标签。

真正更换提供商不属于索引漂移，原 ID 修复会明确拒绝。只有确实希望另建完整历史分支时，
才在 --apply 后显式加 --fork；已由桌面创建的分支可用 --verify <接续UUID> 校验。
私有备份留在不提交的 .runtime/original-thread-repair 和 .runtime/thread-recovery，
包含完整聊天，可能较大。CLI 从 PATH 或 OLLAMAFORGE_CODEX_BIN 查找，也可用 --codex 指定。
工具针对已核对的分页 state_5 结构，找不到已有状态数据库时会停止，不会创建或猜测新数据库。

## OpenClaw 和 LeetTutor JARVIS 连接 Strata（Windows）

Windows 还可连接 OpenClaw 和 LeetTutor JARVIS：准备相邻的 `Leetcode` 仓库及其
`.venv`，在本仓库运行 `npm run connect:assistants`，再运行 `npm run launch:assistants`。
前者安装固定版本的官方 OpenClaw 运行包，保存两个助手的 Strata 连接；不会下载模型。
后者注册当前用户的隐藏登录任务，并创建 **OllamaForge - OpenClaw Strata** 和
**OllamaForge - JARVIS Strata** 桌面入口。也可向 connect 命令传入 Leetcode 的完整目录。
OpenClaw 保持本机令牌认证；JARVIS 网页通过原有受限桥接的 1234 端口访问 Strata。
端口被其他应用使用时会拒绝覆盖。首次 OpenClaw 初始化可能需要几分钟，入口会等待就绪。
其他机器需要自行初始化认证和 Python 环境；本机配置、令牌、会话和权重均不提交。

OpenClaw 登录任务在后台运行，子进程退出后五秒重试，每分钟检查监护进程。
登录及故障恢复时不发送预热消息。桌面入口检查网关进程归属、服务就绪状态和
Strata 模型配置，第一条真实消息才会触发推理。

默认技能集面向 Windows 开发、GitHub、调试和可视化，关闭技能目录的持续扫描；
已有明确的技能选择和 watch 设置优先保留。电脑、浏览器等工具配置继续沿用。
启动环境自动去重 PATH，加入本仓库私有 OpenClaw 命令目录，并寻找已有
Git/GitHub Desktop 的 Git。Qwen 使用官方
`qwen-chat-template` 方言，默认向 Strata 明确发送 `enable_thinking=false`；
仍可在 OpenClaw 中选择思考级别。未明确配置的周期性模型心跳默认关闭，减少后台争用；
已有显式心跳设置继续保留。

`npm run test:openclaw` 运行就绪/认证/故障单元测试；
`npm run test:openclaw-live` 实际测试新会话、后续回复和随机文件读取，
并把本机耗时写入未跟踪的 `.runtime/openclaw-latency.json`。
长上下文首次预填充和多个应用共用同一模型时的排队仍会影响耗时。

## DeepSeek Harness 连接同一个本地模型

### 微信收件箱（macOS）

使用已配对的微信客户端和 `local-controls` 配置时，左侧栏设置上方会出现「微信收件箱」。新消息自动更新角标，点开可按「全部」「私聊」「群聊」「@我」查看。查看只清除当前浏览器的角标，不会改变微信的已读状态，也不会自动回复或把消息送入当前编程对话。

后台接收依赖同一 Mac 用户下的 JARVIS 微信接收服务。服务与 OllamaForge 共用一条消息连接，网页关闭时仍会接收。接收器在 `~/.openclaw/wechat-bridge/forge-inbox.json` 中保存最近 24 小时内最多 200 条预览。网页只在打开收件箱时读取预览。若显示「等待微信接收服务」，请检查 `ai.jarvis.wechat-bridge` 是否运行并支持此文件格式。

运行 `npm run test:wechat-inbox` 可离线测试收件箱，不需要真实消息。

### 启动 Harness

配置多个本地模型后，使用 `npm run launch:deepseek -- --default-model <已配置的模型标识>` 设置新会话的默认模型，已有会话保留原选择。

已有本地服务的电脑在**原仓库目录**拉取更新后，运行以下命令即可升级并打开中文界面。

```sh
npm run launch:deepseek
```

Windows 新机首次部署 Qwen3.8 Flash Next IQ3_S 128K 可直接运行 `npm run deploy:strata-abliterated`。该命令按硬件配置 Strata，设置 300 秒闲置卸载并创建 **DeepSeek + Strata** 快捷方式。卸载在下一次定时检查时完成。单独升级 Harness 沿用本机的 Strata 设置。请在目标电脑上安装 Chrome，并用 `gh auth status` 确认 GitHub CLI 已登录。

如果本机已有运行中的 Strata 或 Ollama，拉取更新后运行 `npm run deploy:deepseek` 即可安装或更新 Harness 和桌面图标。它沿用本机保存的连接，无需下载模型。双击 **DeepSeek + Strata** 或按 **Ctrl+Alt+D**。右下角会显示启动阶段和用时，点击提示只会将它隐藏。已验证的单模型 Strata 配置会并行启动网页和模型服务，代码、依赖清单或配置变化时重新验证。Chrome 报个人资料被占用时，启动器会使用单独的本机 Chrome 配置打开同一服务，原浏览器的登录状态和扩展不会复制过去。

两个入口均使用 Harness **0.4.0-rc.2** 和同版本的电脑控制、Chrome 插件。升级器先在独立目录安装并核对版本，再检查 Web 任务是否空闲。任务运行中会保留原服务，结束后重试即可。新版配置验证失败时会回滚依赖和配置。对话、附件、工作区和语言偏好留在本机的 `.runtime/deepseek-harness` 中。新电脑拉取代码不会同步其他电脑上的对话或凭据。

使用 Strata IQ3_S 128K 聊天时，Harness 默认先发送常用工具的参数。需要电脑或 Chrome 操作时，模型可通过 `load_tools` 加载 `desktop`、`chrome` 或指定工具，后续步骤沿用已加载的工具。GitHub 通过原有 shell 调用已登录的 `gh`。标题取自首条消息，因此单卡可以立即处理对话。此前明确选择的工具配置继续生效。

显卡空闲时可运行 `npm run test:deepseek-latency`。它会用真实模型开一个隔离会话，追问上一轮的随机标记，输出两轮的引擎耗时、实际读取和复用的 token 数。命令行总耗时还包含 Harness 进程启动。

新连接的 128K Strata IQ3_S 模型默认使用 Chat Completions。恢复旧长对话时，模型模板跳过已结束轮次的思考草稿，保留用户和助手正文、工具调用和结果。本轮的工具步骤仍可使用本轮思考。历史记录与 High / Off 选择保存在原会话中。已保存的连接沿用其协议；要将现有 Strata 连接切到此模式，在模型空闲时运行 `npm run launch:deepseek -- --api openai-completions`。

在 i9-13950HX、RTX 4090 Laptop 16 GB、64 GB 内存上，使用 Strata v0.2.20 和已载入的模型，隔离网页会话的首轮输入从 41,411 降到 2,361 个 token，可见回复从 35.8 秒降到 7.7 秒。连续两次追问只需新读 30 和 25 个 token，分别用时 1.31 和 0.94 秒。日常工作区另测两次，首轮为 11.0–18.5 秒，追问为 2.34–4.77 秒。以上历史测速使用的是调整前的内存配置。

首次连接或重新部署时，Web 界面默认使用中文，并保存到本机 Harness 的语言设置中，
不再随浏览器语言变回英文。以后在“设置 → 通用设置 → 语言”中手动选择的语言会保留。

可以明确指定实际项目，例如
`npm run launch:deepseek -- --workspace D:\Documents\GitHub\你的项目`。
选择会保存供桌面入口使用，并在 Web 界面注册。默认工作区拒绝使用运行时和测试目录；
真实验收会使用各自隔离的 Harness 数据目录，不会再让测试文件夹混入用户的工作区。

128K 的 Ollama 和 Sushi 模型约在 105K token 时触发自动压缩，额外预留 8K，摘要上限 8K。
Strata 保留 85% 阈值和 2K 摘要上限。
网页在整理期间只显示阶段和耗时，完成后显示摘要用时和可用的输出 token 数。
Harness 缩短历史工具结果时，恢复检查会核对替换范围、来源和原始调用。
只有正文发生变化的有效替换不会重复计数。无法核对的结果仍会阻止自动恢复。
完整摘要按上下文长度等待首个输出，允许 3 到 7 分钟。输出开始后，连续 3 分钟无新内容才判定停滞，
整次摘要处理最多 10 分钟。只有文本和推理输出会刷新空闲计时。
完整摘要达到本地时限且上下文仍有余量时，先继续任务。等上下文明显增长后，
下一次自动压缩改用精简输入，最多 3 分钟。摘要为空或被截断时也可在剩余时间内尝试精简输入。
到达上下文硬上限或精简摘要失败时，可用有长度限制的提取式摘要保留进度。上下文溢出的独立恢复仍有次数上限。
Web 各预设独立的压缩器也应用相同策略，保留用户预设中的工具和其他设置。
Codex 的云端连接配置不变。

Web 输入框上方会显示当前阶段、工具执行结果和等待时间。连续 90 秒没有进度时会提示，
这一提示不会自动终止任务。

macOS 版 Harness 会单独监测本地 Web 主会话的模型请求。首个输出前，普通请求可连续
10 分钟没有进展，输入估计达到 32K token 或长度未知时为 20 分钟，MLX KV4 为 40 分钟。
开始生成后，无进展时限为 3 分钟。达到时限后再等待 30 秒，期间若有进展就取消本次超时。
正文、推理片段、工具参数和递增的预填充或生成计数都算进展。空心跳和重复计数不算。
工具执行时间不计入模型等待时间。后端完全静默时，无法区分内部计算和卡死。

若仍无进展，只取消该次推理请求。符合下方续跑条件的任务会在原步骤最多自动重试一次，
复用之前的工具结果，进度栏会显示重试提示。再次停滞会保留会话并停止重试。
这不会重启 Harness、共享模型服务或 Codex。

在安装新版 Flash Next 路由的 Apple Silicon Mac 上，Harness Web 通过 `11441` 使用
独立端口的 Ollama 或 Sushi 子进程。路由串行处理本机请求。仍在队列中的请求不会回收
当前任务的模型。推理连接异常中断或后端返回 5xx 时，路由先回收本次专用进程，再处理
下一条请求。若原任务获准重试，会按原模型启动服务并验证进程和模型。用户停止不会触发
自动重试。空闲两分钟后释放专用进程。`/health` 的 `harness` 字段显示加载状态、启动次数和
异常回收次数。

若系统 Ollama 已加载相同模型，直接复用并仅重试请求。若系统已加载其他模型或状态无法
确认，保留现有任务，不强制卸载或重启。未升级的路由和直连服务继续使用请求级恢复。

macOS 上由现有控制器持有 `11441` 监听端口、客户端连接、队列、推理流和模型进程。
路由子进程负责解析请求、校验模型和适配工具参数。常规 `/health` 检查会往返路由
子进程。连续三次失败先尝试唤醒，宽限期后仍失败且两次确认端口归控制器所有时，
只替换路由子进程。长连接、正在输出的流和排队请求可留在原控制器上。
尚未送到模型的请求最多重新解析一次。已发出的推理不会由路由重放，已取消的请求会跳过。
在 `http://127.0.0.1:11441/health` 中，`router.controllerPid` 是监听进程，
`router.pid` 和 `router.generation` 标识可替换的子进程。

控制器将探测工作交给单独的监控进程。发出探测后 5 秒未收到回报时先唤醒监控，再等
5 秒仍无回应时只替换监控。监控失联不会计为路由故障。若一分钟内监控连续退出三次，
会等到最近一分钟的退出次数降至三次以下再启动。可在健康检查中查看 `monitor.pid`、
`monitor.generation` 和 `monitor.state`。

通过 launchd 启动时，路由也会检查控制器心跳。连续三次未收到心跳时先唤醒控制器。
连续六次失联后，只有没有连接、排队任务、专用模型或模型启停操作，并通过两次端口
空闲检查时，才会让 launchd 重新拉起控制器。

Harness Web 在本地推理期间每隔 15 秒探测路由。连续三次探测失败且推理没有进展时，
它断开自己的请求，最多等待约两分钟。已交给模型或还在排队的请求可直接从控制器获取状态，避免因路由替换误停长时间预填充。确认路由恢复后，符合条件的任务在原步骤重试一次。
手动停止、存在不确定的工具操作或路由未及时恢复时不会继续提交请求。监控进程本身
不会重放模型请求或工具调用。

路由和专用模型进程通过 `netstat` 读取 macOS TCP 状态表，无需调用 `lsof`。每次查询
最多等待 2 秒，超时或返回不完整时不会据此重启路由。监控会继续检查并忽略迟到的结果。
部署时请同时更新路由脚本、`router-watchdog.mjs`、`router-monitor.mjs`、`harness-worker.mjs` 和 `tcp-listener.mjs`。

macOS 上，Harness Web 在本地模型返回 `stop` 时检查最后一句。上一项工具成功，
且简短回复明确说要立即做一项具体工作（如“接下来我会读取输出文件”）却没有调用工具时，
会在原轮次中提示模型继续，并在进度栏标明次数。完成总结、条件建议、等待确认、手动停止、
排队输入和工具结果不确定时跳过。中英文措辞按规则识别，含糊表达可能不会触发。

同一轮可按原有权限继续调用 Shell 和其他工具。最多自动续跑 3 次，两次之间必须有新进展。
首次续跑后累计达到 64 步、尝试调用 128 次工具，或连续 3 步没有工具成功，就进入收尾阶段。
分发前会登记规范化后的调用，拦截重复调用和对同一文件的重复整份写入。
写法不同但效果相同的命令仍可能漏判。已结束的会话不会被重新打开。进程崩溃后的恢复限制更严格。

macOS 可通过登录代理定期运行 `node deepseek-harness.mjs recover`。
仅在 Web 进程退出且端口空闲时重新启动。若本地任务在等待模型或生成回复时中断，
会在原会话中自动续跑一次，并在进度栏标明。续跑使用已保存的工具结果。
工具未完成、结果失败、等待授权、已有排队输入或用户取消时，不自动继续。
执行过命令或外部操作后，续跑仅允许新的原生文件查询和文字回复。
之前用原生工具修改过文件时，续跑可以处理其他文件。结果不确定的操作请先人工核对。
`npm run stop:deepseek` 会暂停恢复，下一次主动启动会丢弃旧的续跑标记。

`src/harness/deepseek-recovery.mjs` 提供保守的迁移辅助：备份有效会话日志、保留源文件、逐个校验
SHA-256，目标文件有冲突时先拒绝，不覆盖用户已有内容。`working_directory` 只改变当前
目录，不改变会话的沙箱写入边界。需要迁移旧测试会话时，`src/harness/deepseek-migrate-session.mjs`
使用官方会话种子接口，在真实项目中创建继承完整事件历史的续接会话；原会话保留。
迁移请求和校验记录只放在本机忽略提交的运行时目录，普通启动不会自动迁移其他会话。

Windows 的隔离命令执行器需要为项目目录写入权限项和完整性标签。首次运行
`deploy:strata-abliterated` 或 `deploy:qwen4-deepseek` 时会先检查新仓库的目录权限，
按需备份并补齐当前所有者的目录权限。已有 Harness 配置或数据的仓库跳过这一步。如果目录属于当前用户，
但初始化时报 `grantWrite / SetNamedSecurityInfoW`，可先诊断：

```powershell
npm run repair:deepseek-workspace -- --workspace 'D:\Documents\GitHub\你的项目'
# 确认需要修复后：
npm run repair:deepseek-workspace -- --workspace 'D:\Documents\GitHub\你的项目' --apply
```

修复只为当前所有者补充项目根目录的 `ChangePermissions` 和 `TakeOwnership` 权限，
用于隔离执行器初始化；不递归，不更改所有者，不删除其他权限项，也不切换到完全权限模式。
原权限记录会先备份到本机 `.runtime/deepseek-harness/recovery/workspace-permissions/`。

命令会安装固定版本的官方 `@deepseek-ai/dsh`、原生 Cua Driver 和 Chrome
DevTools 控制插件，连接现有本地模型，并打开已认证的
`http://127.0.0.1:3080` 界面。Windows 上还会创建桌面快捷方式
**DeepSeek + Strata**，通过当前用户的后台任务运行，不显示终端。
任务按需启动；重启电脑后也可以用快捷方式启动。Codex 原有连接和开机配置保留。

桌面入口自带鲸鱼/层纹图标，快捷键 Ctrl+Alt+D。按需启动保存的 Strata 预设，
复用已运行的 Harness，保留工作区和对话，不显示终端。单独修复桌面入口可运行：

~~~sh
npm run install:deepseek-shortcut
~~~

优先读取 Strata `/health` 中实际的模型、上下文和图片支持；没有 Strata 时，
选择 Ollama 中已经安装的模型。不会下载模型权重。运行包、私有访问令牌、会话、
配置和日志保存在忽略提交的 `.runtime/deepseek-harness/` 中，不修改已有 `~/.dsh`。

```sh
npm run connect:deepseek
npm run test:deepseek
npm run test:deepseek-controls
npm run stop:deepseek
```

`connect:deepseek` 只配置连接；`test:deepseek` 让真正的 Harness 读取随机标记、
写入新文件并回复标记。`test:deepseek-controls` 打开专属本地测试页面，通过
独立的服务端回执和工具事件验证原生点击输入、Chrome 填写点击。
需要 macOS 或 Windows 桌面可见且已解锁。普通 `npm test` 只验证离线策略，不安装运行包或操作桌面。

指定其他本地接口时，需要填写已经安装的模型和真实上下文容量：

```sh
npm run launch:deepseek -- --base-url http://127.0.0.1:8080/v1 --model qwen3.8-flash-next-iq3_s --context 131072 --api openai-responses
```

同一接口还有其他已安装模型时，可加 `--extra-model <模型名> --extra-context <上下文容量>`，
把第二个模型加入选择器。若第二个模型由另一台本机服务提供，再加
`--extra-base-url http://127.0.0.1:<端口>/v1`。启动时两个服务均需可用。
两个模型各自使用对应的上下文和压缩策略，
`--model` 仍是新对话的默认模型。切换模型本身不需要重启 Harness。

3080 被其他应用占用时加 `--port 3081`；不打开浏览器时加 `--no-open`。
修改连接前会检查运行中的任务；任务未结束时保留配置并拒绝自动重启。
空闲重启会先阻止新任务进入，再停止本仓库拥有的 Web 进程。旧版服务第一次升级时，
请等任务结束后执行 `npm run stop:deepseek`，然后重新启动以加载保护。
Windows 和 Unix 的停止路径都会先检查进程归属。

电脑控制使用 Harness 自己的原生驱动，不复用 Codex 的私有插件、权限或浏览器连接。
Chrome 为每个运行中的会话打开独立可见实例。系统权限仍然适用；截图工具需要模型接口
已经验证支持图片，纯文本接口不能理解截图。两个驱动目前都是实验性插件。
参考[官方 Harness 仓库](https://github.com/deepseek-ai/deepseek-harness)。
仓库附带的原生适配层会把驱动的结构化快照句柄、控件句柄完整传给模型，修复上游
纯文本投影丢失句柄的问题。Web 和命令行模式都要求原生适配器与 Chrome 插件先成功
加载，缺少驱动时直接报错，不会悄悄退化成部分成功。

## 隐私与验证

私有备份、完整聊天、账户、模型和运行时文件均不提交。每台电脑使用自己的账户、权重和安装路径。

~~~sh
npm test
npm run test:native
npm run test:thread-recovery
npm run test:strata
npm run test:strata-startup
~~~

原生保护测试校验 setup、launch、disconnect 前后主配置逐字节不变，保护以后新增的云端模型，
并拒绝会强制关闭应用的启动脚本。真实云端、本地和旧对话验收与单元测试分别进行。
创建接续分支时保留原对话。

## 许可证

OllamaForge 的原创代码和文档采用 [MIT 许可证](LICENSE)，允许商用、修改和再发布，须保留版权与许可声明。第三方应用、依赖、模型权重和商标仍适用各自条款。
