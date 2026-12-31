$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'windows\Strata-WindowsRuntime.ps1')
$node = Resolve-OllamaForgeNode
& $node (Join-Path $PSScriptRoot 'src\openclaw\strata-assistants.mjs') serve-jarvis
exit $LASTEXITCODE
