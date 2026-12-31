# Windows Game DVR paths are per-user. Process-name fallbacks cover known
# clients even before the first launch has been recorded by Windows.
$gamePaths = @{}
$gameLease = Join-Path (Split-Path -Parent $PSScriptRoot) '.runtime\strata-game.pause'
$nextDiscovery = [datetime]::MinValue
$resumeAt = [datetime]::MinValue
$gameClients = @('vodka','darner','larp','victory','SB-Win64-Shipping','ForzaHorizon4','ForzaHorizon5','NeedForSpeedHeat','NeedForSpeedUnbound','StarRail')
function Get-RunningGame {
    # Short-lived hint from the launcher, before GPU allocation starts.
    $pending = $null
    if ([Threading.EventWaitHandle]::TryOpenExisting('Local\OllamaForge.GameStarting', [ref]$pending)) {
        try { if ($pending.WaitOne(0)) { return 'game startup' } }
        finally { $pending.Dispose() }
    }
    if ([datetime]::UtcNow -ge $script:nextDiscovery) {
        $script:nextDiscovery = [datetime]::UtcNow.AddMinutes(2)
        $script:gamePaths = @{}
        foreach ($entry in (Get-ChildItem 'HKCU:\System\GameConfigStore\Children' -ErrorAction SilentlyContinue)) {
            try { $path = $entry.GetValue('MatchedExeFullPath') } catch { continue }
            if ($path -and $path -match '\.exe$' -and $path -notmatch '\\(crosvm|iRacingUI|steam|steamwebhelper|EpicGamesLauncher|GameBar|GameBarFTServer|XboxPcApp|EADesktop|Battle.net|explorer|chrome|msedge|Codex|Discord)\.exe$') {
                $key = [IO.Path]::GetFileNameWithoutExtension($path)
                $script:gamePaths[$key] = @($script:gamePaths[$key]) + $path
            }
        }
    }
    # Avoid enumerating unrelated processes (and opening their executable paths).
    $names = @($gameClients) + @($gamePaths.Keys | ForEach-Object { [WildcardPattern]::Escape($_) })
    foreach ($proc in (Get-Process -Name $names -ErrorAction SilentlyContinue)) {
        if ($gameClients -contains $proc.ProcessName) { return $proc.ProcessName }
        if ($gamePaths.ContainsKey($proc.ProcessName) -and $proc.Path -and $gamePaths[$proc.ProcessName] -contains $proc.Path) {
            return $proc.ProcessName
        }
    }
}
function Get-GamePauseReason($Game = (Get-RunningGame), [datetime]$Now = [datetime]::UtcNow) {
    if ($game) {
        $script:resumeAt = $Now.AddSeconds(45)
        return $game
    }
    if ($Now -lt $script:resumeAt) { return 'waiting for game exit to settle' }
}

# The lease applies to this checkout's local Strata route only. A crashed or
# disabled supervisor cannot leave requests blocked indefinitely.
function Test-StrataGameLease {
    $age = ([datetime]::UtcNow - [IO.File]::GetLastWriteTimeUtc($script:gameLease)).TotalSeconds
    return ($age -ge 0 -and $age -lt 30)
}

function Set-StrataGameLease([bool]$Active) {
    if ($Active) {
        [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($script:gameLease)) | Out-Null
        [IO.File]::WriteAllText($script:gameLease, 'paused')
    } elseif ([IO.File]::Exists($script:gameLease)) {
        [IO.File]::Delete($script:gameLease)
    }
}

function Test-GameStrataPreset($Health) {
    return ($Health.service -eq 'strata' -and $Health.model -eq 'qwen3.8-flash-next-iq3_s' -and $Health.max_context -eq 131072)
}

function Update-StrataGameMode([string]$Reason, $Health, $Metrics) {
    if (!$Reason) { return }
    if (!(Test-GameStrataPreset $Health)) { return 'GAME: missing or different runtime left alone.' }
    if ($Metrics.live.state -eq 'unloaded') { return "GAME: $Reason - local model in standby." }
    if (!$Health.loaded -or $Metrics.live.state -ne 'idle' -or $null -eq $Metrics.live.queued -or $Metrics.live.queued -ne 0) {
        return 'GAME: waiting for local requests.'
    }
    # Strata rechecks the queue under its request lock. Only a new local
    # request should bring weights back, even after the game cooldown.
    $reply = Invoke-RestMethod -Method Post -Uri 'http://127.0.0.1:8080/v1/unload?wait=0' -MaximumRedirection 0 -TimeoutSec 30 -ContentType 'application/json' -Body '{"model":"qwen3.8-flash-next-iq3_s"}'
    return "GAME: $Reason - unload result: $($reply.status)."
}
