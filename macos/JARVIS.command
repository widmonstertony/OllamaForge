#!/bin/zsh
set -eu
cd "$(dirname "$0")/.."
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
if ! command -v node >/dev/null; then
  echo '请先安装 Node.js 24 LTS 和 npm。'
  exit 1
fi
echo 'OllamaForge  /  个人助理'
node macos/openclaw.mjs status
echo
echo '1  打开原有 OpenClaw 控制台'
echo '2  一键安装并打开独立 OpenClaw'
echo '3  接入 QQ 机器人'
echo '4  接入微信 ClawBot'
echo '5  检查本机模型回复'
echo '回车退出。接入已有渠道时会保留原账号。'
read -r "choice?请选择 > "
case "$choice" in
  1) if ! command -v openclaw >/dev/null; then
       echo '未找到原有 OpenClaw 命令。请选择独立安装。'
       exit 1
     fi
     openclaw dashboard >/dev/null ;;
  2) exec node macos/openclaw.mjs launch ;;
  3) exec node macos/openclaw.mjs qq ;;
  4) exec node macos/openclaw.mjs wechat ;;
  5) exec node macos/openclaw.mjs test ;;
esac
