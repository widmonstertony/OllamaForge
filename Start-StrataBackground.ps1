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
. (Join-Path $PSScriptRoot 'Strata-GameMode.ps1')
$previousState = ''
Write-State 'Supervisor started with game detection for the local IQ3_S model. No downloads or Codex restart.'
do {
    $pauseReason = $null
    try {
        $pauseReason = Get-GamePauseReason
        if ($Once -and ($pauseReason -or (Test-StrataGameLease))) {
            throw 'Local Strata is paused for a game. Try again after game exit. Cloud Codex remains available.'
        }
        if (!$Once) { Set-StrataGameLease ([bool]$pauseReason) }
        $strata = Get-Health 'http://127.0.0.1:8080/health'
        if ($pauseReason -or ($null -ne $resumeArenaMiB -and $strata)) {
            $metrics = if (Test-GameStrataPreset $strata) { Get-Health 'http://127.0.0.1:8080/metrics' }
            $state = Update-StrataGameMode $pauseReason $strata $metrics
        } else {
            $ollama = Get-Health 'http://127.0.0.1:11434/api/version'
            $bridge = Get-Health 'http://127.0.0.1:11436/health'
            if (-not $ollama.version -or $bridge.service -ne 'ollamaforge-strata-bridge' -or $bridge.contextPolicy -ne 'desktop-v1' -or $bridge.desktopControl -ne 'native-v1') {
                & (Join-Path $PSScriptRoot 'Setup-Strata.ps1') -InfrastructureOnly
            }
            # A previously loaded server that exited during play needs a cold
            # start. A never-used hybrid model should remain deferred.
            if (!$Once -and $null -eq $resumeArenaMiB -and !$strata -and (Test-Path -LiteralPath (Join-Path $PSScriptRoot '.runtime\desktop-hybrid\local.json'))) {
                if ($previousState -ne 'DEFERRED') { Write-State 'DEFERRED: Strata starts on the first local request.' }
                $previousState = 'DEFERRED'
                Start-Sleep -Seconds 5
                continue
            }
            if (-not $strata) {
                Write-State 'Starting the saved Strata preset.'
                & (Join-Path $PSScriptRoot 'Setup-Strata.ps1') -RuntimeOnly
                $strata = Get-Health 'http://127.0.0.1:8080/health'
            }
            # Do not replace another model or restart a model that is still loading.
            $expected = Test-GameStrataPreset $strata
            $standby = $false
            if ($expected -and -not $strata.loaded) {
                $metrics = Get-Health 'http://127.0.0.1:8080/metrics'
                $standby = $metrics.live.state -eq 'unloaded' -and $metrics.live.queued -eq 0
            }
            if ($expected -and $strata.loaded) {
                $resumeArenaMiB = $null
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
            if ($pauseReason -or $null -ne $resumeArenaMiB -or (Get-RunningGame)) { break }
        }
    }
} while (-not $Once)
