[CmdletBinding()]
param([switch]$EnsureServiceOnly,[switch]$Install)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'Strata-WindowsRuntime.ps1')
$service = 'http://127.0.0.1:8084'
$model = 'qwen4-35b-a3b-compact'
$runner = Join-Path $PSScriptRoot 'Start-Qwen4Compact.ps1'
$data = Join-Path $PSScriptRoot '.runtime\qwen4-compact'
if (-not $EnsureServiceOnly) { $node = Resolve-OllamaForgeNode }
if ($Install) {
    $harnessState = Join-Path $PSScriptRoot '.runtime\deepseek-harness'
    $hasWorkspace = (Test-Path -LiteralPath (Join-Path $harnessState 'connection.json')) -or
        (Test-Path -LiteralPath (Join-Path $harnessState 'home')) -or
        (Test-Path -LiteralPath (Join-Path $harnessState 'ollamaforge.patch.yml'))
    if (-not $EnsureServiceOnly -and -not $hasWorkspace) {
        # A new Harness defaults to the checkout as its workspace.
        & (Join-Path $PSScriptRoot 'Repair-DeepSeekWorkspace.ps1') -Path $PSScriptRoot -Apply `
            -BackupDirectory (Join-Path $harnessState 'recovery\workspace-permissions')
    }
    & $runner -Install -InstallOnly
}
function Test-CompactService {
    try { $health = Invoke-RestMethod "$service/health" -TimeoutSec 3 } catch { return $false }
    if ($health.service -ne 'strata' -or $health.model -ne $model -or $health.max_context -ne 131072) {
        throw 'Port 8084 is serving another model or context.'
    }
    return $true
}
$lock = New-Object Threading.Mutex($false,'Local\OllamaForgeDeepSeekCompactLaunch')
$held = $false
try {
    try { $held = $lock.WaitOne(90000) } catch [Threading.AbandonedMutexException] { $held = $true }
    if (-not $held) { throw 'Another Qwen4 startup is still in progress.' }
    if (-not (Test-CompactService)) {
        if (-not (Test-Path -LiteralPath (Join-Path $data 'control\python\python.exe'))) { throw 'Install the Qwen4 Compact runtime with npm run deploy:qwen4-deepseek first.' }
        $powershell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
        $proc = Start-Process $powershell -ArgumentList @('-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',('"' + $runner + '"'),'-Lazy') -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $data 'shortcut.log') -RedirectStandardError (Join-Path $data 'shortcut-error.log')
        $deadline = (Get-Date).AddSeconds(80)
        while (-not (Test-CompactService)) {
            if ($proc.HasExited -or (Get-Date) -gt $deadline) { throw "Qwen4 did not become ready. See $data\shortcut-error.log" }
            Start-Sleep -Milliseconds 500
        }
    }
    if (-not $EnsureServiceOnly) {
        & $node (Join-Path $PSScriptRoot 'deepseek-harness.mjs') connect --base-url "$service/v1" --model $model --context 131072 --api openai-completions
        if ($LASTEXITCODE) { throw 'Harness connection failed.' }
        & (Join-Path $PSScriptRoot 'Install-DeepSeekShortcut.ps1')
    }
} finally {
    if ($held) { $lock.ReleaseMutex() }
    $lock.Dispose()
}
