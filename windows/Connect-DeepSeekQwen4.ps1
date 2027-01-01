[CmdletBinding()]
param([switch]$EnsureServiceOnly,[switch]$Install,[switch]$Dual)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'Strata-WindowsRuntime.ps1')
$service = 'http://127.0.0.1:8084'
$model = 'qwen4-35b-a3b-compact'
$runner = Join-Path $PSScriptRoot 'Start-Qwen4Compact.ps1'
$data = Join-Path (Split-Path -Parent $PSScriptRoot) '.runtime\qwen4-compact'
if (-not $EnsureServiceOnly) { $node = Resolve-OllamaForgeNode }
if ($Dual) {
    if ($EnsureServiceOnly) { throw 'Dual deployment requires a Harness connection.' }
    $flash = try { Invoke-RestMethod 'http://127.0.0.1:8080/health' -TimeoutSec 3 } catch { $null }
    if (!$flash -and $Install) {
        & (Join-Path $PSScriptRoot 'Setup-Strata.ps1') -Install -Abliterated -RuntimeOnly -EnableStartup -SkipHarness
        $flash = Invoke-RestMethod 'http://127.0.0.1:8080/health' -TimeoutSec 5
    }
    if ($flash.service -ne 'strata' -or $flash.model -ne 'qwen3.8-flash-next-iq3_s' -or $flash.max_context -ne 131072) {
        throw 'Dual mode requires the 128K Flash Next IQ3_S preset on port 8080.'
    }
}
if ($Install) {
    if (-not $EnsureServiceOnly) { & (Join-Path $PSScriptRoot 'Initialize-DeepSeekWorkspace.ps1') }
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
        if (!(Test-Path "$data\control-0.1.101\python\python.exe") -and !(Test-Path "$data\control\python\python.exe")) { throw 'Install the Qwen4 Compact runtime with npm run deploy:qwen4-deepseek first.' }
        $powershell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
        $proc = Start-Process $powershell -ArgumentList @('-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',('"' + $runner + '"'),'-Lazy') -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $data 'shortcut.log') -RedirectStandardError (Join-Path $data 'shortcut-error.log')
        $deadline = (Get-Date).AddSeconds(80)
        while (-not (Test-CompactService)) {
            if ($proc.HasExited -or (Get-Date) -gt $deadline) { throw "Qwen4 did not become ready. See $data\shortcut-error.log" }
            Start-Sleep -Milliseconds 500
        }
    }
    if ($Dual) {
        & $node (Join-Path (Split-Path -Parent $PSScriptRoot) 'deepseek-harness.mjs') launch --no-open --base-url 'http://127.0.0.1:8080/v1' --model 'qwen3.8-flash-next-iq3_s' --context 131072 --extra-base-url "$service/v1" --extra-model $model --extra-context 131072 --api openai-completions
        if ($LASTEXITCODE) { throw 'Dual Harness connection failed.' }
    } elseif (-not $EnsureServiceOnly) {
        & $node (Join-Path (Split-Path -Parent $PSScriptRoot) 'deepseek-harness.mjs') connect --base-url "$service/v1" --model $model --context 131072 --api openai-completions
        if ($LASTEXITCODE) { throw 'Harness connection failed.' }
        & (Join-Path $PSScriptRoot 'Install-DeepSeekShortcut.ps1')
    }
} finally {
    if ($held) { $lock.ReleaseMutex() }
    $lock.Dispose()
}
