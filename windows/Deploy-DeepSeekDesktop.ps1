[CmdletBinding()]
param(
    [ValidateRange(1,65535)][int]$Port,
    [string]$DesktopDirectory = [Environment]::GetFolderPath('Desktop')
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'Strata-WindowsRuntime.ps1')
$node = Resolve-OllamaForgeNode
$root = Split-Path -Parent $PSScriptRoot
& (Join-Path $PSScriptRoot 'Initialize-DeepSeekWorkspace.ps1')
# Reuse the saved endpoint or discover the running local service. No model
# download, login task, provider switch or inference is needed for this install.
$options = @('connect')
if ($Port) { $options += @('--port', [string]$Port) }
& $node (Join-Path $root 'deepseek-harness.mjs') @options
if ($LASTEXITCODE) { throw 'Could not connect Harness. Check the local Strata or Ollama endpoint.' }
& (Join-Path $PSScriptRoot 'Install-DeepSeekShortcut.ps1') -DesktopDirectory $DesktopDirectory
