#!/bin/zsh
set -eu
cd "${0:A:h:h}"
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
if ! command -v npm >/dev/null; then
  echo '请先安装 Node.js 24 和 npm'
  exit 1
fi
npm run deploy:macos-deepseek
npm run start:macos-deepseek
