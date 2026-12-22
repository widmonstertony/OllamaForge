$ErrorActionPreference = 'Stop'
$state = Join-Path $PSScriptRoot '.runtime\desktop-hybrid\local.json'
$settings = Get-Content -LiteralPath $state -Raw -Encoding UTF8 | ConvertFrom-Json
if (-not (Test-Path -LiteralPath $settings.node -PathType Leaf)) { throw 'Reinstall the gateway with a working Node version.' }
& $settings.node (Join-Path $PSScriptRoot 'desktop-hybrid.mjs')
exit $LASTEXITCODE
