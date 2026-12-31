$ErrorActionPreference = 'Stop'
# Only a first-time deployment defaults to this checkout as its workspace.
# Never change permissions on a saved project or on an existing Harness home.
$state = Join-Path (Split-Path -Parent $PSScriptRoot) '.runtime\deepseek-harness'
foreach ($name in @('connection.json', 'home', 'ollamaforge.patch.yml')) {
    if (Test-Path -LiteralPath (Join-Path $state $name)) { return }
}
& (Join-Path $PSScriptRoot 'Repair-DeepSeekWorkspace.ps1') -Path (Split-Path -Parent $PSScriptRoot) -Apply `
    -BackupDirectory (Join-Path $state 'recovery\workspace-permissions')
