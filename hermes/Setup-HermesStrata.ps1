[CmdletBinding()]
param([string]$Workspace, [switch]$NoOpen)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$windows = Join-Path $root 'windows'
if (!(Test-Path (Join-Path $windows 'Strata-WindowsRuntime.ps1'))) { $windows = $root }
. (Join-Path $windows 'Strata-WindowsRuntime.ps1')
$homeDir = Join-Path $env:LOCALAPPDATA 'OllamaForge\Hermes'
$env:HERMES_HOME = $homeDir
$env:PYTHONUTF8 = '1'
$src = Join-Path $homeDir 'hermes-agent'
$commit = '2973acab88a1580343b65a9811748f0c3e14840f'
$installer = Join-Path $homeDir 'install.ps1'
$dist = Join-Path $src 'hermes_cli\web_dist'
if (!$Workspace) { $Workspace = Split-Path -Parent $root }
$Workspace = (Resolve-Path -LiteralPath $Workspace).Path
$chrome = @("$env:ProgramFiles\Google\Chrome\Application\chrome.exe",
    "$env:LOCALAPPDATA\Google\Chrome\Application\chrome.exe",
    "$([Environment]::GetFolderPath('ProgramFilesX86'))\Google\Chrome\Application\chrome.exe") |
    Where-Object {Test-Path -LiteralPath $_} | Select-Object -First 1
if (!$chrome) { throw 'Install Google Chrome first.' }
if (!(Get-Command gh.exe -ErrorAction SilentlyContinue)) { throw 'Install GitHub CLI first, then run gh auth login.' }
& gh.exe api user --jq .login | Out-Null
if ($LASTEXITCODE) { throw 'GitHub CLI is not ready. Check the network and gh auth status.' }
$task = Get-ScheduledTask -TaskName OllamaForgeStrataStartup -ErrorAction SilentlyContinue
if (!$task -or !$task.Settings.Enabled -or !(Test-OllamaForgeBackgroundTask $task (Join-Path $root 'Start-StrataBackground.ps1'))) {
    throw 'Enable the Strata game supervisor in this checkout first (npm run startup:strata).'
}
if (!(Test-Path (Join-Path $root '.runtime\qwen4-compact\main-args.json'))) {
    throw 'Install the Qwen4 Compact runtime in this checkout first.'
}
$terminal = Initialize-OllamaForgeStrata -SkipRuntimeRepair
if (!$terminal) { throw 'Set up Flash Next first.' }
$plan = (& $terminal launch --preset 'Codex IQ3_S 128K' --plan --no-tui --output json |Out-String) |ConvertFrom-Json
Assert-OllamaForgeStrataPlanReady $plan
if ($plan.plan.settings.context -ne 131072 -or $plan.plan.settings.port -ne 8080) { throw 'Expected Flash Next 128K on port 8080.' }
New-Item -ItemType Directory -Path $homeDir -Force | Out-Null
if (!(Test-Path -LiteralPath "$dist\index.html")) {
    if (!(Test-Path -LiteralPath $installer)) {
        Invoke-WebRequest -UseBasicParsing "https://raw.githubusercontent.com/NousResearch/hermes-agent/$commit/scripts/install.ps1" -OutFile $installer
    }
    if ((Get-FileHash $installer).Hash -ne 'EE899E7228C6657B4C9533F2073C45C941FB7E435B2F917397E4A3C86E389719') {
        throw 'Hermes installer hash mismatch.'
    }
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $installer -Commit $commit -NonInteractive -NoGatewayService -HermesHome $homeDir -InstallDir $src
    if ($LASTEXITCODE) { throw 'Hermes installation failed.' }
}
$bootstrap = Get-ChildItem -Path "$homeDir\tools\python-*\python.exe" | Sort-Object LastWriteTime -Descending | Select-Object -First 1
if (!$bootstrap) { throw 'Hermes managed Python missing.' }
Push-Location $src
try {
    $python = & $bootstrap.FullName -B -c 'from pathlib import Path; from pm.environments import project_python; print(project_python(Path.cwd()))'
    if ($LASTEXITCODE -or !$python -or !(Test-Path -LiteralPath $python)) { throw 'Hermes interpreter missing.' }
    $env:PYTHONPATH = $src
    & $python -B (Join-Path $PSScriptRoot 'configure.py') $Workspace $chrome $dist
    if ($LASTEXITCODE) { throw 'Hermes configuration failed.' }
    [IO.File]::WriteAllText("$homeDir\strata-python.txt",$python)
    [IO.File]::WriteAllText("$homeDir\strata-chrome.txt",$chrome)
} finally { Pop-Location }
$runner = Join-Path $PSScriptRoot 'Open-HermesStrata.ps1'
$action = Get-OllamaForgeBackgroundAction $runner
$shortcut = Join-Path ([Environment]::GetFolderPath('DesktopDirectory')) 'Hermes + Strata.lnk'
$link = (New-Object -ComObject WScript.Shell).CreateShortcut($shortcut)
if ($link.TargetPath -and $link.Arguments -ne $action.Arguments) { throw 'Existing shortcut belongs to another launcher.' }
$link.TargetPath = $action.Execute
$link.Arguments = $action.Arguments
$link.IconLocation = "$src\apps\desktop\assets\icon.ico,0"
$link.WorkingDirectory = $root
$link.Description = 'Hermes + Strata | Flash Next / Qwen4 Compact 128K'
$link.Save()
Update-OllamaForgeShortcut $shortcut
if (!$NoOpen) { Start-Process -FilePath $action.Execute -ArgumentList $action.Arguments -WindowStyle Hidden }
Write-Host "Ready: $shortcut"
