$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'windows\Strata-WindowsRuntime.ps1')
& (Resolve-OllamaForgeNode) (Join-Path $PSScriptRoot 'src\openclaw\strata-assistants.mjs') launch jarvis
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
& (Resolve-OllamaForgeNode) (Join-Path $PSScriptRoot 'src\openclaw\strata-assistants.mjs') open-jarvis
