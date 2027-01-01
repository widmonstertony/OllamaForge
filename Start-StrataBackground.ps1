[CmdletBinding()]
param([switch]$Once)
$ErrorActionPreference = 'Stop'
$stateDir = Join-Path $env:LOCALAPPDATA 'OllamaForge'
New-Item -ItemType Directory -Path $stateDir -Force | Out-Null
$log = Join-Path $stateDir 'startup.log'
$transcript = if ($Once) { 'start-details.log' } else { 'startup-details.log' }
Start-Transcript -Path (Join-Path $stateDir $transcript) -Append | Out-Null
function Write-State([string]$Message) {
    Add-Content -LiteralPath $log -Value ("{0:u} {1}" -f (Get-Date), $Message) -Encoding UTF8
}
function Get-Health([string]$Url) {
    try { Invoke-RestMethod -Uri $Url -TimeoutSec 3 } catch { $null }
}
. (Join-Path $PSScriptRoot 'windows\Strata-GameMode.ps1')
$previousState = ''
Write-State 'Supervisor started with game detection for the local IQ3_S model. No downloads or Codex restart.'
Write-State 'ON DEMAND: no automatic model load at login or after gaming.'
do {
    $pauseReason = $null
    try {
        $pauseReason = Get-GamePauseReason
        if ($Once -and ($pauseReason -or (Test-StrataGameLease))) {
            throw 'Local Strata is paused for a game. Try again after game exit. Cloud Codex remains available.'
        }
        if (!$Once) { Set-StrataGameLease ([bool]$pauseReason) }
        $strata = Get-Health 'http://127.0.0.1:8080/health'
        if ($pauseReason) {
            $metrics = if (Test-GameStrataPreset $strata) { Get-Health 'http://127.0.0.1:8080/metrics' }
            $state = Update-StrataGameMode $pauseReason $strata $metrics
            if (Test-Path (Join-Path $PSScriptRoot '.runtime\qwen4-compact\main-args.json')) {
                $fast = Get-Health 'http://127.0.0.1:8084/health'
                if ($fast.loaded -and $fast.service -eq 'strata' -and $fast.model -eq 'qwen4-35b-a3b-compact' -and $fast.max_context -eq 131072) {
                    $activity = Get-Health 'http://127.0.0.1:8084/metrics'
                    if ($activity.live.state -eq 'idle' -and $activity.live.queued -eq 0) {
                        $null = Invoke-RestMethod -Method Post -Uri 'http://127.0.0.1:8084/v1/unload?wait=0' -MaximumRedirection 0 -TimeoutSec 30 -ContentType 'application/json' -Body '{"model":"qwen4-35b-a3b-compact"}'
                    }
                }
            }
        } else {
            $ollama = Get-Health 'http://127.0.0.1:11434/api/version'
            $bridge = Get-Health 'http://127.0.0.1:11436/health'
            if (-not $ollama.version -or $bridge.service -ne 'ollamaforge-strata-bridge' -or $bridge.contextPolicy -ne 'desktop-v1' -or $bridge.desktopControl -ne 'native-v1') {
                & (Join-Path $PSScriptRoot 'windows\Setup-Strata.ps1') -InfrastructureOnly
            }
            # Explicit launchers (-Once) and local Codex requests can still cold-start.
            if ($Once -and !$strata) {
                Write-State 'Starting the saved Strata preset.'
                & (Join-Path $PSScriptRoot 'windows\Setup-Strata.ps1') -RuntimeOnly
                $strata = Get-Health 'http://127.0.0.1:8080/health'
            }
            # Do not replace another model or restart a model that is still loading.
            $expected = Test-GameStrataPreset $strata
            $standby = $false
            if ($expected -and -not $strata.loaded) {
                $metrics = Get-Health 'http://127.0.0.1:8080/metrics'
                $standby = $metrics.live.state -eq 'unloaded' -and $metrics.live.queued -eq 0
            }
            if (!$Once -and !$strata) {
                $state = 'DEFERRED: Strata starts on the first local request.'
            } elseif ($expected -and $strata.loaded) {
                $state = 'READY: cloud gateway, loopback bridge, IQ3_S 128K.'
            } elseif ($standby) {
                $state = 'READY: IQ3_S 128K server in standby; the next request reloads the model automatically.'
            } else {
                $state = "WAIT: Strata reports loaded=$($strata.loaded), model=$($strata.model), context=$($strata.max_context). Existing runtime left running."
                if ($Once) { throw $state }
            }
        }
        if ($state -ne $previousState) { Write-State $state; $previousState = $state }
    } catch {
        $state = 'RETRY: ' + $_.Exception.Message
        if ($state -ne $previousState) { Write-State $state; $previousState = $state }
        if ($Once) { throw }
    }
    if ($Once) { Write-Host $state; Stop-Transcript | Out-Null }
    else {
        # Poll cheaply while waiting for the next normal 30-second health check.
        for ($tick = 0; $tick -lt 6; $tick++) {
            Start-Sleep -Seconds 5
            if ($pauseReason -or (Get-RunningGame)) { break }
        }
    }
} while (-not $Once)
