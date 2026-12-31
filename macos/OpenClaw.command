#!/bin/zsh
set -eu
cd "$(dirname "$0")/.."
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
if ! command -v node >/dev/null || ! command -v npm >/dev/null; then
  echo '请先安装 Node.js 24 LTS 和 npm。'
  exit 1
fi
exec node macos/openclaw.mjs launch
