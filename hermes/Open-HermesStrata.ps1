[CmdletBinding()]
param([switch]$NoBrowser)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$windows = Join-Path $root 'windows'
if (!(Test-Path (Join-Path $windows 'Strata-WindowsRuntime.ps1'))) { $windows = $root }
. (Join-Path $windows 'Strata-WindowsRuntime.ps1')
$homeDir = Join-Path $env:LOCALAPPDATA 'OllamaForge\Hermes'
$src = Join-Path $homeDir 'hermes-agent'
$env:HERMES_HOME = $homeDir
$env:HERMES_WEB_DIST = Join-Path $homeDir 'web-zh'
$env:PYTHONUTF8 = '1'
$env:PYTHONIOENCODING = 'utf-8'
$env:HERMES_GIT_BASH_PATH = Get-ChildItem -Path "$homeDir\tools\git-*\bin\bash.exe" | Sort-Object LastWriteTime -Descending | Select-Object -First 1 -ExpandProperty FullName
if (!$env:HERMES_GIT_BASH_PATH) { throw 'Hermes Git Bash missing. Run npm run deploy:hermes.' }
$node = Get-ChildItem -Path "$homeDir\tools\node-*\node.exe" | Sort-Object LastWriteTime -Descending | Select-Object -First 1 -ExpandProperty FullName
if (!$node) { $node = Resolve-OllamaForgeNode }
$server = Join-Path $PSScriptRoot 'strata.mjs'
$ui = 'http://127.0.0.1:9126'
$python = [IO.File]::ReadAllText("$homeDir\strata-python.txt").Trim()
$key = [IO.File]::ReadAllText("$homeDir\strata.key").Trim()
function Get-HermesState {
    try { $info = Invoke-RestMethod 'http://127.0.0.1:8096/health' -Headers @{Authorization="Bearer $key"} -MaximumRedirection 0 -TimeoutSec 3 } catch { return $false }
    if ($info.service -ne 'ollamaforge-hermes' -or $info.root.TrimEnd('\') -ne $root.TrimEnd('\')) {
        throw 'Hermes router belongs to another checkout.'
    }
    return $true
}
function Test-HermesUI {
    try {
        $r = Invoke-WebRequest -UseBasicParsing "$ui/chat" -TimeoutSec 3 -MaximumRedirection 0
        return ($r.StatusCode -eq 200 -and $r.Content -match 'hermes-locale')
    } catch { return $false }
}
function Start-HermesService($Exe, $Options, $Name, $Folder, $Port, $Test) {
    if (& $Test) { return }
    $listener = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
    if ($listener) { throw "Port $Port occupied. Existing process left running." }
    $log = Join-Path $homeDir "$Name.stderr.log"
    $p = Start-Process -FilePath $Exe -ArgumentList $Options -WorkingDirectory $Folder -PassThru -WindowStyle Hidden -RedirectStandardInput "$homeDir\empty.stdin" -RedirectStandardOutput "$homeDir\$Name.stdout.log" -RedirectStandardError $log
    $deadline = (Get-Date).AddSeconds(150)
    while (!(& $Test)) {
        if ($p.HasExited -or (Get-Date) -gt $deadline) { throw "$Name did not start. See $log" }
        Start-Sleep -Milliseconds 500
    }
}
$mutex = New-Object Threading.Mutex($false,'Local\OllamaForgeHermesDesktop')
$held = $false
try {
    try { $held = $mutex.WaitOne(180000) } catch [Threading.AbandonedMutexException] { $held = $true }
    if (!$held) { throw 'Hermes startup timeout.' }
    if (!(Test-Path "$homeDir\empty.stdin")) { [IO.File]::WriteAllText("$homeDir\empty.stdin",'') }
    Start-HermesService $node ('"' + $server + '"') 'strata-router' $root 8096 { Get-HermesState }
    $env:OLLAMAFORGE_STRATA_KEY = $key
    try {
        $options = '-m hermes_cli.main dashboard --host 127.0.0.1 --port 9126 --skip-build --no-open'
        Start-HermesService $python $options 'dashboard' $src 9126 { Test-HermesUI }
    } finally { Remove-Item Env:OLLAMAFORGE_STRATA_KEY -ErrorAction SilentlyContinue }
    if ($NoBrowser) { return }
    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
    $acl = New-Object Security.AccessControl.DirectorySecurity
    $acl.SetAccessRuleProtection($true,$false)
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid,'FullControl','ContainerInherit,ObjectInherit','None','Allow'))
    $private = Join-Path $homeDir 'desktop-login'
    $dir = [IO.Directory]::CreateDirectory($private,$acl)
    Push-Location $src
    try {
        $rules = $dir.GetAccessControl().GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])
        if ($rules.Count -ne 1 -or $rules[0].IdentityReference -ne $sid -or ($dir.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Private directory unavailable.' }
        $chrome = [IO.File]::ReadAllText("$homeDir\strata-chrome.txt").Trim()
        & $python -B (Join-Path $PSScriptRoot 'desktop.py') $private $chrome
        if ($LASTEXITCODE) { throw 'Could not open the Hermes dashboard.' }
    } finally {
        Pop-Location
    }
} finally {
    if ($held) { $mutex.ReleaseMutex() }
    $mutex.Dispose()
}
