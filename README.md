# OllamaForge

[简体中文](README.zh-CN.md) | **English**

[Interactive guide](https://widmonstertony.github.io/OllamaForge/) · [Hybrid mode](HYBRID.md) · [MIT license](LICENSE)

**OllamaForge connects a personal assistant to models on your computer.** I use JARVIS on my phone to catch up on messages and decide what needs a reply. When I need to code, DeepSeek Harness and Codex can use the same machine.

### Chat from your phone with a local or hosted model

[See the live interface](https://tonytan.me/jarvis) · [Generate setup commands](https://widmonstertony.github.io/OllamaForge/?lang=en#cloudflare) · [Deployment and privacy guide](src/cloudflare/README.md) · [Source](src/cloudflare)

Open the page on your phone and unlock the model menu with your own access code. The Mac is selected by default. For example you can ask a local model to rewrite a paragraph or start a separate chat with Workers AI while the Mac sleeps.

| Choice | Path after the Worker verifies access | What it needs |
| --- | --- | --- |
| Local Mac | Durable Object and an outbound WebSocket to Ollama or OllamaForge | An awake Mac with a local model |
| Workers AI | Direct AI binding to Qwen or GPT OSS | Deploy with `--workers-ai` and select a hosted model |

[Set up GPT Live and Gemini Live](src/cloudflare/README.md#live-voice) for voice in the browser. Cloudflare connects directly to Gemini Live even when the Mac is offline. GPT Live and optional Gemini backup use OpenClaw on the Mac. Enable Apple Home lights and thermostat separately with confirmation for each request.

Switching text models clears the page conversation. A local failure never forwards a question to hosted inference. Cloudflare can read relayed text on either route. Manual encrypted backups to D1 or R2 are off by default. The chat has no access to OpenClaw tools or inboxes.

The MIT starter includes a standalone [web client](src/cloudflare/chat.html) and [tests](tests/test-cloudflare.mjs). The live site shows a custom interface and plugin catalog. Its private chat needs the owner's code.

### Start with your assistant

On Mac, install Node.js 24.22.3 or later in the 24.x line and npm. Double-click [JARVIS.command](macos/JARVIS.command). Codex is optional.

| Task | Where to start |
| --- | --- |
| Check my assistant | View QQ, WeChat and briefing status at startup. Pick **1** for the original OpenClaw dashboard |
| Set up OpenClaw | Start a local model. Pick **2** to install and launch an independent instance or **5** to test a reply |
| Chat on my phone | Pick **3** for QQ or **4** for WeChat ClawBot. Existing channels stay with the original service |
| Set up on Windows | Follow the [Strata instructions](#openclaw-and-leettutor-jarvis-on-strata-windows) |

**How I use it**　At 8 am, my JARVIS checks email and unread WeChat groups and sends a private briefing to my phone. During the day I can ask what I missed in the last eight hours or draft a reply. This setup needs a separate device bridge, mailbox authorization, scheduling and push notifications. Pairing WeChat ClawBot enables direct chat without granting access to other conversations.

![QQ and WeChat connect to OpenClaw with local models and optional cloud services](docs/route.svg)

## Project directory

| Task | Start here |
| --- | --- |
| Connect OpenClaw or JARVIS | [OpenClaw integration](src/openclaw/) · [Strata](src/strata/) |
| Work on DeepSeek Harness | [Launcher](deepseek-harness.mjs) · [Helpers](src/harness/) · [Progress UI](deepseek-progress/) |
| Switch between cloud and local models | [Hybrid guide](HYBRID.md) · [Codex modules](src/codex/) |
| Find installers and model templates | [Windows](windows/) · [macOS](macos/) · [Model templates](models/) |
| Run regression tests | Run `npm test` from the repository root. See [tests](tests/). |

On macOS, double-click [OpenClaw.command](macos/OpenClaw.command) to install an independent OpenClaw and connect a local model. On Windows, use the Strata integration. Account settings, conversations and personal briefing schedules stay on your machine.

Existing shortcuts, login services and saved Harness profiles use stable paths at the repository root. Keep those files in place and run the same npm commands from the root after updating.

## OpenClaw, QQ and WeChat on macOS

Install Node.js 24.22.3 or later in the 24.x series and npm. Start your local model service. Double-click `macos/OpenClaw.command` or run `npm run launch:macos-openclaw` in the repository root. The first launch downloads OpenClaw 2026.11.6, validates the profile and opens its dashboard. Keep the terminal open. Ctrl+C stops the independent instance.

The launcher prefers its saved profile, then the original OpenClaw local model settings, then Ollama on port 11434. Use a loopback HTTP /v1 endpoint that needs no private key. Model weights are not downloaded. Specify the model at first setup if the service offers several.

```sh
npm run setup:macos-openclaw -- --base http://127.0.0.1:3081/v1 --model MODEL_ID --context 131072
npm run test:macos-openclaw
npm run status:macos-openclaw
npm run connect:macos-qq
npm run connect:macos-wechat
npm run launch:macos-openclaw
```

Replace `MODEL_ID`, port and context with the values supported by your service. Files live in `~/Library/Application Support/OllamaForge/OpenClaw`. The gateway listens on loopback port 19789. The self-test uses a temporary profile on 20789 and asks the local model to echo a random marker without any channels. Accounts, sessions, startup services and briefing schedules stay with your original JARVIS.

**Channels**　Stop only the independent instance. Pick one of the connect commands, follow the QR instructions in your local terminal, then launch again. Channels configured in the original OpenClaw are skipped. New QQ bots restrict DMs to the allowlist and disable groups. WeChat ClawBot handles DMs. A private WeChat inbox and group summaries require a separate device bridge. Status reports the original and independent services separately. Connected channels exchange messages with their respective platforms.

## Optional Codex setup

**Optional unified picker on Windows and macOS:** [Enable the live desktop gateway](HYBRID.md)
with `npm run hybrid:enable` after local setup. Silent login startup, cloud discovery and lazy local inference.

By default native Codex owns its cloud provider and complete, automatically updated model list.
The default OllamaForge local setup never changes native config.toml, the cloud default, auth,
plugins, or running chats. Local models use a separate Codex CLI profile.
The previous shared global provider/catalog design is retired: it bound cloud chats
to a local provider and hid new native models after updates.

## Setup without changing native Codex

Install Node 24.22.3+ and Ollama, install a local model yourself, clone this repo,
then run:

~~~sh
npm run setup
npm run models
npm run local:codex
~~~

On Windows/Linux, setup writes only ollamaforge-local.config.toml and ollamaforge-local-models.json
beside your Codex configuration. The local CLI uses that profile for its own
process; the desktop cloud app continues using native discovery and transport.
It does not download models, copy cloud auth, pin a cloud catalog, or restart Codex.
The desktop shortcut opens the native app without closing any running chat.
An explicit local choice is supported with npm run setup -- --model <installed-name>.

## Windows desktop entries

- Codex（官方云端） uses the official app icon and Ctrl+Alt+C. It opens the native
  application directly, retaining existing chats and automatically updated cloud models.
- DeepSeek + Strata uses the whale/layers icon and Ctrl+Alt+D. It opens the
  independent Chinese Harness with the saved local model and workspace.

Setup retires the old repository-owned 本地 Codex（GUI） and 云端 Codex entries.
A cold Harness start can take over a minute; the hidden launcher waits up to
five minutes for authenticated readiness. Repeated opens reuse the service.

## macOS local launchers

On macOS, npm run setup and npm run launch retain the independent terminal
launcher and isolated CODEX_HOME. The local:codex profile command above is for
Windows/Linux. Native desktop cloud configuration remains independent.

### macOS

On Apple Silicon with Qwen 3.8 27B already installed, configure Harness with
Chrome and native desktop control:

```sh
npm run setup:macos-harness
npm run launch:macos-harness
```

Setup reuses existing weights to create 128K and 64K aliases, defaults to 128K,
and installs a desktop shortcut. It starts Ollama when needed and uses the
isolated Harness configuration. The model picker also offers 64K. A focused
catalog retains file, terminal, browser and native desktop tools with less
prompt overhead. Native control requires macOS accessibility and screen
capture permissions. Local validation used 64GB unified memory. The 128K test
recalled a marker from 68,050 input tokens; it did not fill the whole window.

Apple Silicon users can explicitly select Ollama's MLX/NVFP4 backend. The
DFlash2 variant also provides speculative decoding. Install the desired model
first, then configure Harness (the pull below downloads about 19GB):

```sh
ollama pull qwen3.8:27b-dflash2-nvfp4
npm run setup:macos-harness -- --model qwen3.8:27b-dflash2-nvfp4
```

Use `--model qwen3.8:27b-mlx` for plain MLX, or `--model qwen3.8:27b` for GGUF.
Each backend has separate 128K/64K aliases sharing installed weights. Ordinary
launches and the desktop shortcut remember the chosen backend. Setup itself
does not download weights or change Codex's cloud settings.

A fresh Apple Silicon setup prefers Qwen4 35B A3B Abliterated MLX INT4 with
MTP at 128K when the local alias is already installed in Ollama. To switch an
existing Harness setup to that alias, run:

```sh
npm run launch:macos-harness -- --model qwen4-35b-a3b-abliterated-mlx-4bit-128k:latest
```

The existing desktop shortcut uses the saved selection on the next launch.
For this Ollama model, Harness passes final LF and CRLF line endings separately
to preserve the exact text written by the file tool.

#### Optional Flash Next on Apple Silicon

For a Mac with 64 GiB or more, macOS 26.2+, Python 3.11+, and the Ollama
Harness above, install [Swift 1.5 Flash Next Abliterated 2.75bpw](https://huggingface.co/Karataete/Swift-1.5-Qwen3.8-Flash-Next-abliterated-Sushi-2.75bpw)
with [Sushi 1.11.1](https://github.com/beamivalice/sushi/releases/tag/v1.11.1).
Review the model license and modified refusal behavior before use. Allow
about 90 GiB free. The installer downloads 81.22 GB of model files, resumes
partial downloads and verifies all 67 files against a pinned manifest.
Existing files in `~/.sushi/models` are reused. A corrupt file fails verification.

```sh
npm run setup:flash-next
npm run launch:macos-harness
npm run verify:flash-next   # optional offline weight check
```

* DeepSeek retains its Ollama default. Pick Swift 1.5 Flash Next in the model menu.
  Reinstall after adding Ollama aliases to refresh discovery. If the router is
  unavailable when Harness reconnects, the original Ollama setup still works.
* In Codex, choose **OllamaForge 本地** and start a new chat, or run
  `npm run chat:flash-next`. Use `node macos/new-model-chat.mjs qwen4` for
  the installed Qwen4 MLX alias. The existing `qwen` action still uses port 3081.
  The installer backs up changed Codex settings and edits only
  `model_providers.ollamaforge_local`. Cloud discovery and old chats stay separate.
  Reload Codex after active tasks finish if needed.
* Two user LaunchAgents serve the version-aware catalog (11440) and local
  requests (11441) on loopback. Requests are serialized. Switching to Sushi
  releases managed Ollama weights, and switching back stops Sushi (11442).
  Sushi also stops after two idle minutes. The text-only profile enables MTP,
  131,072 tokens, 8-bit KV, a 43 GiB memory budget and 6 GiB of SSD prefix
  cache. The cache reuses unchanged input across turns and restarts. It can
  retain prompt-derived data under `~/.sushi/kv-cache`. Eviction only affects
  recomputation. Hosted web search is omitted only from Sushi Responses requests.
  The installer does not modify system memory limits.

On one M5 Max with 64 GB, Flash Next generated 104.5 tokens/s vs 112.7 for
Qwen4 MLX (median of three warm 256-token code samples, reasoning off).
At about 128K input tokens both recalled the marker and generated 59.8 vs
88.8 tokens/s. Reusing 126,976 tokens after switching back reduced Flash
time to first output from 98.9 s to 3.6 s after warm-up. Results vary by workload.

#### Optional Huihui Qwen 3.8

To add Huihui Qwen 3.8 27B Abliterated as an option, download the
[MLX 4-bit affine weights](https://huggingface.co/daguoagi/Huihui-Qwen3.8-27B-abliterated-MLX-4bit/tree/04e51e1be8e1388f38fff8ec567a6e3277769e76)
to a directory called `mlx` and save this `Modelfile` in its parent directory.

```text
FROM ./mlx
TEMPLATE {{ .Prompt }}
RENDERER qwen3.8
PARSER qwen3.5
PARAMETER num_ctx 131072
```

In that directory run `ollama create huihui-qwen3.8-27b-abliterated-mlx-128k -f Modelfile`.
Then run `npm run launch:macos-harness -- --with-abliterated` from OllamaForge.
The picker adds the model and its actual quantization while retaining the current default.

To add DFlash2 to the imported Huihui INT4 model, download Inco AI's
[draft weights and config](https://huggingface.co/incoai/Qwen3.8-27B-DFlash2/tree/015e795645c74b1a0eeef3b570031fb62e769bc5)
into `dflash2` and save `Modelfile.dflash2` in its parent directory.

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

The accelerated variant shares the INT4 target weights. Only the draft uses
NVFP4. Both variants are available in the picker.

Compare installed models with identical short prompts, roughly 30K-token
prompts, follow-up requests, and an autonomous tool round trip:

```sh
npm run benchmark:macos -- qwen3.8-codex-128k:latest qwen3.8:27b-mlx qwen3.8:27b-dflash2-nvfp4
```

Results go to the ignored `.runtime/performance/` directory. Metrics separate
time to first token, generation speed, prefix caching, backend, and tool result
recall. Throughput measurements do not establish general answer quality.

One battery-powered run on 2026-11-12 used an M5 Max with 40 GPU cores, 64GB,
Ollama 0.40.16, 128K capacity, thinking disabled, temperature=0, and at most
256 output tokens per sample:

| Backend | Short code tokens/sec, two runs | First token, 29,624-token prompt | First token, follow-up |
| --- | --- | --- | --- |
| Original GGUF / Q4_K_M | 64.1 / 63.6 | 54.85 sec | 0.44 sec |
| MLX / NVFP4 | 65.6 / 74.1 | 44.59 sec | 0.32 sec |
| MLX / NVFP4 + DFlash2 | 105.6 / 103.2 | 49.28 sec | 0.31 sec |

All three passed autonomous tool calls and fresh tool-result recall. The
DFlash2 128K alias also recalled a leading marker from 70,335 input tokens.
See [measured data](macos/benchmark-m5-max.json). DFlash2 helped code generation;
plain MLX generated one long follow-up faster. Resident GPU memory after the
tests was about 18.5 / 23.3 / 24.9GB, including different cache states. These
differences cannot all be attributed to the drafter. The decoding mechanism
and the change in target quantization need separate quality evaluation.

Run `npm run setup` to create `本地 Codex（Ollama 直连）.command`, or select
an already installed model explicitly:

```sh
npm run setup -- --model qwen3.5-codex-fast-16k
```

Double-click the shortcut to launch an independent Codex terminal. It starts
Ollama if needed, checks the installed model, and connects to its local
Responses API. Use `npm run launch` for the same terminal from the shell.

If Ollama previously took over the desktop provider, run
`npm run disconnect`. This backs up and removes known integration overrides
while retaining the desktop settings and chat history. Reopen the desktop
app once the active tasks finish. Keep Ollama's separate ChatGPT/Codex desktop
integration off. Cloud models refresh through the native desktop app.


## Intel Mac with Radeon Metal

With the patched LeetTutor AMD Metal `llama-server` and existing Qwen 3.5 9B
weights, run:

```sh
npm run deploy:macos-metal
npm run install:macos-metal-shortcuts
```

`本地 Codex.command` opens an independent Metal Codex terminal. The local
adapter keeps an 8K context and stops the dedicated Radeon process after five
idle minutes. `云端 Codex.command` opens the desktop app and removes recognized
legacy Ollama routing overrides if necessary.

## Repair older global integration

~~~sh
npm run repair:native
~~~

This backs up config.toml and removes only recognized OllamaForge global provider,
loopback URL and catalog overrides. Other providers, user settings and the old
local catalog files remain intact. Native model discovery then supplies every
model currently available to the account, including future additions.
If an old local model was the global default, choose your original cloud default
before this repair; it does not guess or replace that choice.

A mislabeled native chat can retain its original ID using the provenance-checked
index repair below. Genuine provider changes require a separately requested fork.
Cloud/local in-place switching in one old chat is not promised. Local GUI users
can retain the independent OpenClaw and DeepSeek Harness connections below.

## Standalone DeepSeek on macOS

Install Node 24 and the Xcode Command Line Tools on each Mac. Start your existing OllamaForge adapters or Ollama with a local chat model. Double click [DeepSeek.command](macos/DeepSeek.command) or run

```sh
npm run deploy:macos-deepseek
npm run start:macos-deepseek
```

The locally built WebKit app lives at `~/Applications/DeepSeek Harness.app` with a Desktop shortcut. Closing its window leaves background work running. Press ⌘R to reconnect. Keep the checkout and Node installation in place. Rebuild the window after moving them with `npm run install:macos-deepseek`.

Upgrades preserve the saved workspace and default model and defer when a task is active. A fresh installation checks the OllamaForge adapters on 3081 and 3091 for actual context limits. Otherwise it selects up to two installed local Ollama chat models capped at 32K by default. No weights are downloaded. Pass explicit endpoint options after `--` for a custom local server.

With Hermes CLI installed, `npm run start:macos-hermes` starts a separate foreground session under `.runtime/hermes-mac` with a temporary loopback router on 8096. Both clients coordinate dual adapter requests via a local socket on 39081. Windows Strata uses 39080. Adapters perform the actual memory handoff. Other clients calling the inference ports directly do not use this queue.

### Run both 128K models on another Apple Silicon Mac

Use native Python 3.10 or newer and a Splash release compatible with that Mac. Set the following shell variables to existing directories on this machine. The launcher downloads nothing.

| Variable | Directory |
| --- | --- |
| `SPLASH_DIR` | Splash runtime containing `install/launcher.py` and `python/bin/python3` (tested with 1.7.7) |
| `QWEN4_DIR` | Original MLX checkpoint for Qwen4 35B A3B 4bit Abliterated |
| `DFLASH2_DIR` | Matching Qwen4 DFlash2 draft, preferably on the same fast SSD |
| `QWEN38_DIR` | Qwen3.8 27B Abliterated MLX checkpoint |
| `MLX_VENV` | Python virtual environment for 27B (tested with `mlx==0.32.4` and `mlx-lm==0.32.2`) |

Run in the checkout. Skip the pull on a fresh clone.

```sh
git pull --ff-only
npm run start:macos-qwen -- --save \
  --runtime "$SPLASH_DIR" --weights "$QWEN4_DIR" --draft "$DFLASH2_DIR" \
  --mlx27 "$QWEN38_DIR" --python27 "$MLX_VENV/bin/python"
npm run start:macos-qwen -- --check
npm run start:macos-qwen
```

For 35B alone replace the entire `--mlx27` line with `--only35`. The first command with `--save` writes only to `~/Library/Application Support/OllamaForge/qwen-pair/settings.json`. Repeat it with new paths after moving drives. Without a saved profile the launcher can also use an existing per-user `qwen4/splash-backend.json` and standard model directories. The check validates paths and budgets without loading any weights. Existing adapters stay intact. Avoid starting a second copy on occupied ports.

Leave the process running and use `npm run deploy:macos-deepseek` in a second terminal for initial Harness discovery. Loopback chat endpoints on 3081 and 3091 serve `/v1/chat/completions`. Reserve 3082 and 3092 for internal workers. Switching waits for the active request to finish and releases its model first. Inspect `engine` and `startup_phase` at `/health`. Stop with Control C. The 27B worker uses 4 bit KV with 512 token chunks. The 35B worker uses int8 KV with DFlash2.

Defaults on a 48 GiB Mac are 30 GiB for Splash including a 17200 MiB expert cache. Smaller machines get reduced budgets. Override with `--memory-gib` and `--expert-mib`. Actual 128K capacity depends on available memory. First verification or moving drives can take longer. After 90 seconds a launch needs 45 seconds without new disk reads or warmup progress to time out. The hard limit is 240 seconds. Process exit or insufficient context fails early.

To opt into a compatible local 35B MLX VLM fallback add `--fallback35 "$MLX35_DIR" --python35 "$VLM_VENV/bin/python"` when saving. A Splash startup failure then selects the fallback with a five minute retry cooldown. An inference that already started is never replayed.

## Two Strata models in DeepSeek on Windows

Run `npm run deploy:dual-deepseek` in the existing checkout. This reuses a running 128K Flash Next IQ3_S endpoint or runs the 3.8 SC117 installer if absent. Allow about 90 GB for both models and components plus 10 GB free on the system drive for Compact conversion. For installed weights with Flash Next already serving, run `.\windows\Connect-DeepSeekQwen4.ps1 -Dual`.

Open **DeepSeek + Strata** with the same shortcut or **Ctrl+Alt+D**. New chats default to Flash Next IQ3_S on 8080. Select Qwen4 Compact Abliterated on 8084 in the model menu for speed. Both use 128K context, the same workspace, native controls, Chrome and the signed-in GitHub CLI. Flash Next supports screenshots. Compact uses text and the accessibility tree.

The first request after switching waits for outstanding inference, unloads the idle peer and loads the selected weights. The first prompt can reread conversation history. The five-minute idle timer remains enabled. Clients calling the inference endpoints directly do not use the Harness handoff.

## Hermes + Strata on Windows

After installing both models as described above, enable the Strata game supervisor and sign into GitHub CLI. Install Google Chrome. Run `npm run deploy:hermes` from that same checkout to add the pinned Hermes Agent, computer-use driver and desktop shortcut. Skip the DeepSeek installation if both engines are already set up. The default workspace is the parent directory of the checkout. Override it with `npm run deploy:hermes -- -Workspace "D:\Code"`.

Open **Hermes + Strata** or run `npm run start:hermes`. The Chinese dashboard opens in Chrome. New chats default to Flash Next IQ3_S. Both models have 128K context. Send one command in the Hermes chat to switch for that session.

```text
/model qwen4-35b-a3b-compact --provider custom:strata --session
/model qwen3.8-flash-next-iq3_s --provider custom:strata --session
```

The dashboard and router listen on loopback ports 9126 and 8096. Hermes shares Strata ports 8080 and 8084, waits for current work before switching and uses the existing five-minute idle unload and game pause. Resume a paused turn after the game exits. Desktop actions require interactive approval. GitHub uses `gh`. Hermes browser automation uses Chrome with its own automation state.

Settings and conversations live under `%LOCALAPPDATA%\OllamaForge\Hermes`. Setup leaves Codex, OpenClaw and DeepSeek settings and history alone. If Chrome refuses a new tab, use Ctrl+T then Ctrl+O in your existing window, open `%LOCALAPPDATA%\OllamaForge\Hermes\desktop-login\open.html` and double-click the shortcut again. This private file handles one-use sign-in. Do not share it. See `%LOCALAPPDATA%\OllamaForge\Open-HermesStrata.host.stderr.log` for launcher errors.

## Qwen4 Compact Abliterated on Windows

From the checkout on Windows x64, deploy the model and Harness together and create or refresh the **DeepSeek + Strata** desktop shortcut:

```powershell
npm run deploy:qwen4-deepseek
```

Use a supported Node.js/npm version, a CUDA 13-capable NVIDIA driver and a GPU with at least 12 GB of VRAM. Allow about 30 GB of disk space. Browser tools use an installed Google Chrome. GitHub tools use the authenticated local `gh` CLI. Run upgrades in the existing checkout to keep its workspace, conversations and tool settings. Open the same shortcut after signing in to Windows.

First-time deployment checks the new checkout's directory permissions before installing the runtime. If required, it grants the checkout's existing owner only the directory rights needed by the isolated PowerShell tool and backs up the original ACL. Existing Harness state skips this preflight.

For the standalone text-only loopback API, start SC117's Compact model with the command below. The installer verifies pinned model and runtime checksums.

```powershell
.\windows\Start-Qwen4Compact.ps1 -Install -Lazy
```

Open <http://127.0.0.1:8084/> or connect an OpenAI-compatible client to `http://127.0.0.1:8084/v1` with model ID `qwen4-35b-a3b-compact`. The default uses 131072 context, int8 KV, one slot, reasoning off and MTP off. Strata v0.2.49 uses its unified engine with prompt lookup. The 16 GB RTX 4090 Laptop profile with 64 GB of RAM uses 1024-token chunks. Add `-Context 262144` for longer inputs. Subsequent starts can omit `-Install`. Lazy loading releases VRAM after five idle minutes. Set `-DataDirectory` on installation and subsequent starts to use a different SSD. Existing DeepSeek and Codex connections keep their own settings.

On the tested laptop, three Chinese prompts with 256 generated tokens each reached 109–112 output tokens/s with plain decoding and 76–83 with MTP at 128K. A 21,545-token synthetic conversation took 7 seconds to first text, then 0.11 seconds on follow-up with 21,800 cached tokens. At 256K, one 259,632-token retrieval test returned the correct identifier after 93 seconds of initial prompt processing.

For a connection-only update after installing the model, run `.\windows\Connect-DeepSeekQwen4.ps1`. The shortcut starts the model service in the background on demand. Desktop controls use the Windows accessibility tree and browser controls use Chrome DevTools.

In DeepSeek Harness, the 128K Compact model can generate up to 16,384 tokens per request, shared between thinking and the answer. Compaction summaries retain their separate 2,048-token limit.

The launcher selects the supported NVIDIA GPU with the most VRAM. For an RTX 4090 Laptop GPU with 16 GB VRAM and 64 GB-class system memory, 128K automatically uses a 1024-token prefill chunk. Other hardware and context sizes use engine defaults. An existing `.runtime/qwen4-compact/prefill-chunk-128k.txt` takes precedence over hardware selection.

## Strata IQ3_S 128K on Windows

### One-command SC117 Abliterated deployment

On Windows x64, install a supported Node version (24.22.3+ on 24.x or 26.13.1+ on 26.x), the Codex-capable Ollama release and an NVIDIA driver. Open Codex once. Allow about 90 GiB free on SSD for a fresh install. The hardware check requires at least 60 GiB system RAM and an NVIDIA GPU with at least 11 GiB reported VRAM.

~~~powershell
npm run deploy:strata-abliterated
~~~

This deploys SC117's baked Qwen3.8 Flash Next IQ3_S, registers the login task, connects the local Codex profile and starts Chinese DeepSeek Harness with the **DeepSeek + Strata** desktop shortcut. Existing Strata clients (including OpenClaw and JARVIS) keep the same local model ID. For their optional first-time setup, see the assistants section below.

The default data directory is **Strata-data beside the checkout**. Pass `-DataDirectory` to select another SSD. Pass `-ModelDirectory` to use a folder containing the two original SC117 GGUF filenames. For example, `npm run deploy:strata-abliterated -- -DataDirectory "E:\AI data" -ModelDirectory "E:\Models\SC117\IQ3_S"`. The installer verifies both SHA-256 digests from a pinned revision, resumes incomplete downloads and builds a separate pack. It keeps existing weights. Context is 131,072 tokens, KV is Q4_0, MTP and drafting are off, and the baked model needs no external control vector. GPU selection and resident memory budget are calculated on the target machine.

On Windows, run `npm run check:strata` to preview the selected GPU and memory limits. With at least 63 GiB of visible physical RAM and 15,360 MiB of VRAM, the 64 GB class profile allows 30 GiB for resident experts. Other supported 64 GB configurations start at 28 GiB. The budget grows with RAM up to 48 GiB. The conversation cache uses one 2,048 MiB slot below that cap and two slots sharing 2,560 MiB at the cap. The installer reserves at least 2,048 MiB of VRAM and lets Strata choose the prefill chunk size.

The 9 GiB RAM reserve applies when allocating experts. Other buffers and applications can use more memory later. The engine can allocate less than the budget under pressure. On a 16 GB RTX 4090 Laptop, 30 GiB reduced file reads compared with 28 GiB, but shorter prompts did not consistently finish faster. The private Windows launcher asks Strata to probe memory flags omitted from engine help. It checks both the saved preset and the generated engine arguments during deployment and cold start.

Existing installations can pull the update and run `npm run restart:strata` when idle, or wait for the next explicit local start. The launcher upgrades recognized legacy SC117 defaults after a download-free plan check. Custom presets are left alone at login. An explicit deployment reapplies hardware defaults. Avoid running other memory-heavy workloads alongside long prompts.

[Model files at the pinned revision](https://huggingface.co/SC117/Qwen3.8-Flash-Next-GSQ-RCO-abliterated-GGUF/tree/90a3350cd800ec1fe0d1660a38414ad9e985782f/IQ3_S)

### Other Strata commands

~~~powershell
npm run check:strata
npm run download:strata -- -EnableStartup
npm run setup:strata
npm run startup:strata
npm run start:strata
npm run restart:strata
npm run startup:strata:disable
~~~

**On-demand loading and automatic VRAM release for Windows games** are included in `npm run deploy:strata-abliterated`.
For an installed IQ3_S 128K preset, use `npm run startup:strata`. After updating an
existing supervisor and gateway, sign out of Windows and back in to reload them.
Login starts the lightweight services without loading Strata weights. A local
Codex request or an explicit assistant launch can start the model. The first
request can take a few minutes. No local settings file is required.

After **five idle minutes** the server releases the weights on its next timer
check (typically 300–330 seconds after the last inference finishes). Active
and queued requests prevent unloading. Health checks do not reset the timer.
The API stays available and reloads on the next inference. Conversations are
preserved, but in-memory inference caches are released.

Use Strata Terminal with `--set idle-unload=300` support (tested on 0.1.66).
For compatible bundled Windows builds, OllamaForge prepares a private server
copy under `.runtime/strata-standby` using the existing interpreter and weights.
GPU sampling pauses about three seconds after requests finish and resumes on
demand. Custom interpreters and unrecognized samplers keep native monitoring.
To apply this to a running server, wait for a cold start or run
`npm run restart:strata` when no tasks are in progress.

The supervisor checks Game DVR executable paths, known games and the launcher
signal every five seconds. It waits for active and queued work to finish before
unloading weights. The 45-second cooldown after the last game only lifts the
request block. Weights stay unloaded until the next local request.
See `%LOCALAPPDATA%\OllamaForge\startup.log`.

Requires Strata request metrics and `/v1/unload` on the Windows
IQ3_S 128K service (8080). Codex locally pauses requests to this model while
cloud requests continue. Other clients accessing 8080 directly can still wake
the model. The supervisor also releases the idle 128K Compact service on 8084 for this checkout's converted tier. Standalone Ollama remains independent.

Download is explicit and needs compatible NVIDIA hardware, sufficient RAM and SSD
space. Existing runtime, preset and login tasks are preserved. Setup configures
only the local profile. Strata requests use the existing loopback bridge;
native cloud models never pass through it. Services run without terminal windows.
The existing context policy preserves computer, Chrome and GitHub tools; its
budgets apply only to local requests. OpenClaw/JARVIS/Harness connections remain
independent of the Codex cloud model list.

## Repair an original native chat without changing its ID

~~~sh
npm run repair:thread -- --thread <original-thread-UUID>
npm run repair:thread -- --thread <original-thread-UUID> --apply
~~~

Default diagnosis and apply never create another chat. If the original session
header says openai but its index was mislabeled ollamaforge by the old bridge,
the repair backs up the state database and full history, corrects exactly that
one index field, resumes the original ID and compares every previous turn/item.
History, files, timestamps and permission fields are not rewritten by the index
correction. Active source turns and unexpected provenance are refused.
Reopen the original link afterward to refresh any stale desktop provider label.

A genuine provider change is different from index drift. It is refused by the
same-ID repair. Only if a new history branch is explicitly wanted, add --fork to
--apply. A desktop-created branch can be checked with --verify <child-UUID>.
Private backups remain in ignored .runtime/original-thread-repair and
.runtime/thread-recovery. They include complete private conversations and can be large.
CLI discovery uses PATH or OLLAMAFORGE_CODEX_BIN; --codex can select an executable.
The command supports the inspected paginated state_5 schema and refuses a missing
state database rather than creating or guessing one.

## OpenClaw and LeetTutor JARVIS on Strata (Windows)

On Windows, optionally connect OpenClaw and LeetTutor JARVIS with
`npm run connect:assistants`, then `npm run launch:assistants`. Prepare the sibling
`Leetcode` checkout and its `.venv` first, or pass its full path to the connect
command. This installs a pinned official OpenClaw runtime, reuses Strata without
downloading weights, and creates hidden user login tasks and two desktop shortcuts.
OpenClaw retains local token authentication; JARVIS uses the existing bounded
loopback bridge on port 1234. Conflicting services are never replaced. Initial
OpenClaw startup can take several minutes; launchers wait for readiness. Each PC
creates its own credentials and Python environment. Private state stays untracked.

OpenClaw runs at normal priority with a hidden supervisor: it retries a failed
child after five seconds, and a repeating one-minute, single-instance trigger
recovers a dead supervisor. Login and recovery start the gateway without sending
a warmup chat. The shortcut verifies gateway ownership, service readiness and the
saved Strata endpoint. The first real message runs inference.

The default bundled skills cover Windows development, GitHub, debugging and
visualization, with continuous skill watching off. Explicit user skill/watch
choices take precedence; the existing computer/browser tool policy is retained.
The child environment deduplicates PATH, includes this checkout's private OpenClaw
CLI directory, and discovers installed Git/GitHub Desktop Git. Qwen uses the
official `qwen-chat-template` dialect to send a real
`enable_thinking=false` by default, while preserving selectable thinking levels.
Unconfigured recurring model heartbeats default to off to reduce contention;
explicit existing heartbeat settings are preserved.

Run `npm run test:openclaw` for authentication/readiness/failure tests, or
`npm run test:openclaw-live` for real first/follow-up replies and a random-file
read proof. Local timings are saved to ignored `.runtime/openclaw-latency.json`.
Initial long-prompt prefill and contention from other model clients still affect
latency.

## DeepSeek Harness with the same local model

With a local service available, pull into the **existing checkout** and run the following command to upgrade and launch.

```sh
npm run launch:deepseek
```

For a new Windows installation of Qwen3.8 Flash Next IQ3_S 128K, run `npm run deploy:strata-abliterated`. This sets up the hardware-specific Strata preset, a 300-second idle timeout and the **DeepSeek + Strata** shortcut. Unloading completes on the next timer check. A Harness-only upgrade keeps existing Strata settings. Install Chrome on the target machine and verify GitHub CLI login with `gh auth status`.

With a running local Strata or Ollama endpoint, run `npm run deploy:deepseek` after pulling to install or update Harness and its Windows shortcut without downloading weights. Double-click **DeepSeek + Strata** or press **Ctrl+Alt+D**. Click the startup panel to hide it. Verified single-model Strata deployments start Web and model services in parallel. Changed source, dependency manifests or profiles trigger setup checks again. If Chrome reports a busy profile, the shortcut opens the same local service in a separate Chrome profile without copying browser logins or extensions.

Both commands pin Harness and the desktop and Chrome plugins to **0.4.0-rc.2**. The installer stages and verifies the packages before checking for active Web tasks. If busy, retry after the task finishes. Failed profile validation rolls back the packages and configuration. Conversations, attachments, workspace selection and language preferences stay local to `.runtime/deepseek-harness`. A fresh clone does not transfer another computer's history or credentials.

If you already configured multiple local models, use
`npm run launch:deepseek -- --default-model <configured-model-id>` to set the
default for new Web and headless sessions. The launcher remembers the selection
without changing provider IDs or endpoint URLs. Existing conversations keep
their own selection until you change it in the conversation. Supplying a new
connection resets the default to its primary model unless you supply
`--default-model` as well.

For Strata IQ3_S 128K, the default Harness sends a small initial tool catalog. The model uses `load_tools` to enable the `desktop` or `chrome` group, or individual tools, for subsequent steps. GitHub uses the existing shell and authenticated `gh` CLI. Session titles use the first message so the single GPU can serve the conversation immediately. An explicitly selected tool profile takes precedence.

With the GPU idle, run `npm run test:deepseek-latency` for a live two-turn memory check in an isolated session. It reports engine time and tokens read and reused per turn. CLI wall time also includes starting the Harness process.

New Strata IQ3_S 128K connections default to Chat Completions. During resume, the model template skips completed turns' reasoning while retaining user and assistant text, tool calls, and results. Tool steps in the current turn can still use that turn's reasoning. The original session retains its event history and High / Off selection. Saved connections keep their protocol. To switch an existing Strata connection, run `npm run launch:deepseek -- --api openai-completions` while the model is idle.

On an i9-13950HX with a 16 GB RTX 4090 Laptop GPU and 64 GB RAM, a matched Web test with Strata v0.2.20 and the model already loaded reduced first-turn input from 41,411 to 2,361 tokens and time to a visible reply from 35.8 to 7.7 seconds. Two follow-ups read 30 and 25 new tokens and took 1.31 and 0.94 seconds. Two runs in the everyday workspace took 11.0–18.5 seconds for the first reply and 2.34–4.77 seconds for follow-ups. These historical timings used the previous memory settings.

Fresh deployments seed Chinese as the durable Web UI language, independent of
the browser's language. Later choices in Settings → General → Language are
preserved across reconnects and redeployments.

Choose a real project explicitly with
`npm run launch:deepseek -- --workspace /absolute/path/to/project` (on Windows,
use its full drive path). The selection is saved for the desktop launcher and
registered in the Web UI. Runtime/test directories are rejected as default
workspaces. Real headless checks use their own isolated Harness homes, so running
tests cannot make a test folder become the user's project.

For a 128K Ollama or Sushi model, compaction starts around 105K tokens,
reserves 8K of headroom and allows up to 8K for a summary. Strata keeps its
85% threshold and 2K summary cap. The progress panel shows elapsed time during
compaction and the output token count when available after completion.
Recovery checks the source, range and original call of each pruned result.
It counts content-only replacements once and blocks unverified results.
Full summaries have 3–7 minutes
to produce the first token, depending on context size. Text and reasoning
deltas reset a three-minute idle timer. The overall deadline is ten minutes.
If the local deadline expires below hard capacity, work continues. After
substantial context growth, the next automatic attempt uses a shorter transcript
with a three-minute limit. Empty or truncated summaries can also retry with
a shorter transcript within the remaining time. At hard capacity or after
a failed short attempt, a bounded extractive checkpoint can preserve progress.
Overflow recovery remains bounded. The same policy applies to each Web preset's isolated compaction
engine while preserving its tools and other customizations. Codex's cloud
connection settings are unchanged.

The Web composer shows the current step, tool outcomes and elapsed time.
A warning after 90 seconds without progress leaves the task running.

On macOS, Harness monitors local model requests in regular top-level Web
sessions. Before generation, the inactivity limit is 10 minutes, 20 minutes
for inputs estimated at 32K tokens or more or of unknown size, and 40 minutes
for MLX KV4. During generation the limit is three minutes. Each limit has
a further 30-second grace period. Text, reasoning, tool argument fragments
and increasing prefill or generation counters reset the timer. Empty pings
and repeated counters do not. Time spent running tools is excluded. A backend
that reports no progress at all can still time out during genuine work.

On expiry, Harness cancels just that inference request. Eligible turns follow
the continuation safeguards below and retry the current step at most once,
retaining previous tool results. The composer flags the retry. A second stall
ends the attempt and preserves the session. Harness, shared model services
and Codex keep running.

On Apple Silicon with the updated Flash Next router, Harness Web uses a private
Ollama or Sushi child on a dynamic loopback port behind `11441`. Queued calls
cannot retire another request's worker. On an abandoned inference or HTTP 5xx,
the serial router retires its private process before serving the next request.
An authorized retry starts the original model and checks its listener and model
ID. A manual stop never schedules a retry. Idle workers exit after two minutes.
The `harness` section of `/health` reports readiness, starts and retirements.

If system Ollama already has the same model resident, Harness reuses it with
request-only recovery. Other resident models and uncertain service state block
private loading to protect existing jobs. Older routers and direct endpoints
retain request-only recovery.

On macOS the existing controller owns the `11441` listener, connections,
queue, inference streams and model processes. The router child parses requests,
checks model selection and adapts tool schemas. A standard `/health` probe
includes a round trip to this child. Three misses trigger an in-place wake.
If probes still fail after the grace period and two checks confirm controller
ownership of the port, only the router child is replaced. Open clients,
streams and queued work stay with the controller. It can repeat preparation
once for unsent work, skips cancelled requests and never resends an inference.
Harness probes for running and queued requests can still read their status
during replacement, protecting long prefills.
At `http://127.0.0.1:11441/health`, `router.controllerPid` identifies the
listener and `router.pid` and `router.generation` identify the replaceable child.
The router and private workers
check the macOS TCP table with `netstat`. Each lookup has an independent
two-second deadline. A timeout or incomplete result cannot authorize a
restart. The supervisor continues polling and ignores late results.

The controller asks a separate monitor to check the router. With no reply
within five seconds it wakes the monitor, then replaces only that process
if five more seconds pass without a reply. A missed monitor reply never
counts against the router. After three monitor losses within a minute,
restarts pause until the oldest loss leaves that window. The health response
reports `monitor.pid`, `monitor.generation` and `monitor.state`.

For launchd installs the router also checks controller heartbeats. It tries
a wake after three missed intervals. After six it can let launchd relaunch
the controller only with no connected clients, pending requests, managed
models or lifecycle calls and two successful idle listener checks.
Deploy the router, `router-watchdog.mjs`, `router-monitor.mjs`, `harness-worker.mjs` and
`tcp-listener.mjs` together.

Harness Web probes every 15 seconds during local inference. Three failed
probes without inference progress release its connection. It waits up to
about two minutes for recovery before allowing a single guarded step retry.
Manual cancellation, uncertain tool effects and failure to reconnect prevent
resubmission. The supervisor itself never replays requests or tools.

On macOS, Harness Web checks an explicit local model `stop` at the turn
boundary. After a successful tool step, a short reply ending with a concrete
promise like “Let me read the output file” can resume the same turn. The
progress panel counts continuations. Conservative English and Chinese patterns
skip completion summaries, questions and conditional offers. Cancellation,
queued input and uncertain tool results also suppress continuation.

The live turn can keep using Shell and other tools under the same permissions.
It can resume up to three times with fresh progress between stops. After the
first resumption, 64 further steps, 128 tool attempts or three consecutive
steps without a successful tool trigger wrap-up. The guard reserves normalized
calls before dispatch and blocks repeat writes to the same file. Different
commands with equivalent effects may still evade deduplication. Closed turns
stay closed. Crash recovery has separate, stricter limits.

On macOS a login agent can periodically run `node deepseek-harness.mjs recover`.
If the Web process exited and its port is free, the saved runtime reopens.
A local Web task interrupted during model generation can continue once in the
same session, using the saved request and tool results. The composer marks this
turn as automatic. An unfinished tool, failed result, pending approval, queued
input or manual cancellation prevents automatic continuation. After a shell
command or external action, recovery allows only new native file inspections
and a text response. After native file edits, other files may still be edited.
Review uncertain effects manually. `npm run stop:deepseek` pauses recovery
until an explicit launch, which discards old continuation receipts.

For long Qwen 3.8 27B coding sessions, `src/harness/deepseek-working-context.mjs` can be
registered for an explicit session ID with a private compaction service.
It checks for large tool histories at step boundaries. It keeps user input,
prior checkpoints, recent work and the latest native edit in the active prompt.
Older tool spans are represented by invocation counts. Their original events
remain in the session log. This trades one cache rebuild for a smaller prompt
on subsequent steps. The model's 131,072-token input and output budget stays
unchanged. Run `node tests/test-deepseek-working-context.mjs` to check the selection
rules and, with Harness installed, a synthetic native session.

The local Web profile can load `src/harness/deepseek-mlx-watchdog.mjs` through a Cordis
plugin. Call `install(sdkModuleURL, record)` with the absolute file URL of the
installed pi-ai adapter and register the returned cleanup on disposal.
Only the local 27B chat endpoint on port 3091 receives progress credit.
Increasing prefill or decode counters reset the pending SDK idle timer.
Repeated comments, empty heartbeats and unrelated traffic do not. The
integration leaves the normal wire timeout and model output intact.
It checks the adapter call sites in memory and declines installation on an
unrecognized SDK. Run `node tests/test-deepseek-mlx-watchdog.mjs` with Harness
installed to exercise its actual timeout logic with synthetic streams.

The optional `harness_qwen_decode.py` helper runs in the dedicated MLX worker.
Calling `install()` before server startup groups the six query heads sharing
each key matrix for single-token decoding at 8K and above. It checks the MLX
versions, tensor shapes, mask and 4-bit cache format first. Set
`OLLAMAFORGE_QWEN_GROUPED_DECODE=0` for the worker to use stock operations
at its next start. Run `python tests/test-harness-qwen-decode.py` in the MLX
environment for synthetic kernel comparisons. End-to-end rates also depend
on the prompt, model weights, other layers and concurrent work.

`src/harness/deepseek-recovery.mjs` provides a conservative recovery helper: it snapshots a
valid session log, keeps source files, verifies copied files with SHA-256 and
refuses conflicting destination files before writing. `working_directory` changes
the effective directory, but does not change a session's sandbox write boundary.
For a legacy test session, `src/harness/deepseek-migrate-session.mjs` uses the official seed API
to create a continuation in the real project with its full event history inherited;
the original session remains available. Migration requests and receipts stay in the
ignored local runtime. Ordinary launches do not migrate other sessions.

The Windows isolated shell must provision a directory grant and integrity label.
Both `deploy:strata-abliterated` and `deploy:qwen4-deepseek` check the checkout
on first install and apply the backed-up, owner-only repair below when needed.
Existing Harness data or configuration skips this step.
If the current user owns the project but initialization reports
`grantWrite / SetNamedSecurityInfoW`, diagnose it with:

```powershell
npm run repair:deepseek-workspace -- --workspace 'D:\Documents\GitHub\your-project'
# Apply only if the diagnostic says it is needed:
npm run repair:deepseek-workspace -- --workspace 'D:\Documents\GitHub\your-project' --apply
```

This adds only the current owner's root-directory `ChangePermissions` and
`TakeOwnership` rights needed for sandbox provisioning. It does not recurse,
change ownership, remove other entries or enable full-access mode. The original
descriptor is backed up first under the ignored local
`.runtime/deepseek-harness/recovery/workspace-permissions/` directory.

This installs the pinned official `@deepseek-ai/dsh` runtime and its native
Cua Driver and Chrome DevTools providers, connects an existing local model, and
opens the authenticated Web UI at `http://127.0.0.1:3080`. On Windows it also
creates **DeepSeek + Strata** on the desktop and starts a user-owned
background task with no terminal window. The task starts on demand; the shortcut
also starts it after a reboot. It does not change Codex's startup or providers.

The desktop entry has a bundled whale/layers icon and Ctrl+Alt+D hotkey.
It starts the saved Strata preset when needed, reuses a running Harness, and
preserves its workspace and chats. To restore the shortcut without starting services:

~~~sh
npm run install:deepseek-shortcut
~~~

Strata is preferred when available: its actual model, context capacity and image
support are read from `/health`. Otherwise an already installed Ollama model is
selected. No model weights are downloaded. Harness packages, private startup
tokens, sessions, configuration and logs stay in the ignored
`.runtime/deepseek-harness/` directory; an existing `~/.dsh` is left alone.

```sh
npm run connect:deepseek
npm run test:deepseek
npm run test:deepseek-controls
npm run stop:deepseek
```

`connect:deepseek` only configures the connection. `test:deepseek` runs the real
Harness to read a random file, write a new file and reply with the marker.
`test:deepseek-controls` opens a disposable local page and verifies native
click/typing and Chrome fill/click using separate server receipts plus tool
events. It needs an unlocked, visible macOS or Windows desktop. Ordinary `npm test` runs
offline policy tests, not desktop actions or runtime installation.

To select another local endpoint, name its installed model and actual context:

```sh
npm run launch:deepseek -- --base-url http://127.0.0.1:8080/v1 --model qwen3.8-flash-next-iq3_s --context 131072 --api openai-responses
```

To offer another model already installed at that endpoint, add
`--extra-model <model> --extra-context <capacity>`. If a second local service
hosts that model, also pass `--extra-base-url http://127.0.0.1:<port>/v1`.
Both services must be reachable at launch. Each model receives its own
context and compaction policy. `--model` remains the default for new chats.
Selecting either model in the picker does not require restarting Harness.

Use `--port 3081` if 3080 belongs to another app, or `--no-open` to keep the Web UI
in the background. Configuration changes reserve an idle runtime before restarting
this checkout's owned Harness Web process. Running tasks block the restart.
Windows and Unix stop paths verify ownership before stopping processes.
For the first upgrade of an older server, wait for its tasks to finish, run
`npm run stop:deepseek`, then relaunch to load the restart guard.

Computer control uses Harness's own native driver, not Codex's private plugin,
permissions or browser connection. Chrome uses a separate, visible Chromium
instance for each live session. OS permissions still apply. Image tools require
a model endpoint with verified image support; text-only routes cannot interpret
screenshots. The providers are experimental. See the
[official Harness project](https://github.com/deepseek-ai/deepseek-harness).
The repository's small native adapter preserves the driver's structured snapshot
and element handles in the model-visible result, fixing the upstream text-only
projection. Both profiles require the native adapter and Chrome provider before
starting, so missing drivers cannot silently become a partial success.

### Optional paired WeChat client on macOS

The `local-controls` profile supports an existing paired desktop client in
both Web and headless sessions. To opt in on one Mac, create
`.runtime/deepseek-harness/wechat-mcp.json` with the absolute paths to the
Python interpreter and trusted client script. Keep credentials and device
selection in the paired client.

```json
{
  "command": "/absolute/path/to/python3",
  "script": "/absolute/path/to/WeChatMCP/stdio_client.py"
}
```

Launch with `npm run launch:deepseek -- --tool-profile local-controls`.
Mention WeChat, 微信, 朋友圈, or a tool name in a request to include all 25
tools directly. For example, ask “用微信 wechat_connection 查看连接状态”.
The model sees `mcp__wechat__wechat_connection`. The prompt filter also
recognizes follow-ups in the visible history. It helps limit prompt size
and does not enforce authorization. The client still handles permissions
and confirmations. A responding MCP service can report a disconnected app.
To disable this integration, remove the opt-in file and relaunch.

On macOS, the paired Web profile also shows **微信收件箱** above Settings.
The local JARVIS WeChat receiver maintains a private, atomic snapshot at
`~/.openclaw/wechat-bridge/forge-inbox.json` (schema version 1). This requires
the receiver with the OllamaForge inbox feature running under the same user.
The receiver stays connected when the browser is closed. Its single stream
serves both apps. The authenticated loopback page subscribes to counts and
connection status, then requests previews when you open the inbox.
The inbox retains up to 200 previews from the past 24 hours. Viewing them
only changes a browser-local counter. Incoming messages never initiate a
Harness task or an outgoing message. Run `npm run test:wechat-inbox` for
offline tests with synthetic messages.

After configuring Harness, run `node tests/test-deepseek-wechat.mjs` to exercise
all 25 routes with a simulated peer. The following modes provide more coverage.

| Option | What the test runs |
| --- | --- |
| `--ordinary` or `--offline` | An unrelated request or a failed simulated peer |
| `--contract` | Discovery on the paired device, then sample argument validation and 25 round trips against a simulated peer |
| `--live-status` | One real connection snapshot |
| `--live-readonly` | Seven read-only checks including status, fixed self-test markers, and empty list pages |
| `--live-status --local-models` | Local model selection without executing generated actions |
| `--model-roundtrip --port=3081` | Local model selection followed by a real connection snapshot only when the model chose exactly that call with empty arguments |

For model tests use `--port=3091` to select the alternate server or
`--wechat-only` to limit model input to the 25 WeChat declarations.

## Privacy and verification

Private backups, conversation history, accounts, models and runtime files stay
untracked. Each computer uses its own account, model files and installations.

~~~sh
npm test
npm run test:native
npm run test:thread-recovery
npm run test:strata
npm run test:strata-startup
~~~

Native preservation tests assert byte-identical configuration across setup,
launch and disconnect, protect future cloud models, and reject destructive
launcher behavior. Live cloud, local and historical-thread checks are separate
from unit fixtures. A source chat is retained when creating a continuation.

## License

Original OllamaForge code and documentation are available under the [MIT License](LICENSE). Commercial use, modification and redistribution are permitted with the copyright and permission notice retained. Third-party applications, dependencies, model weights and trademarks retain their own terms.
