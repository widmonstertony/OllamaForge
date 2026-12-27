# Windows Game DVR paths are per-user. Process-name fallbacks cover known
# clients even before the first launch has been recorded by Windows.
$gamePaths = @{}
$gameLease = Join-Path $PSScriptRoot '.runtime\strata-game.pause'
$resumeArenaMiB = $null
$nextDiscovery = [datetime]::MinValue
$resumeAt = [datetime]::MinValue
$gameClients = @('vodka','darner','larp','victory','SB-Win64-Shipping','ForzaHorizon4','ForzaHorizon5','NeedForSpeedHeat','NeedForSpeedUnbound')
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

function Get-StrataResumeBlocker($Metrics, [int]$ArenaMiB) {
    # Strata reports its selected device(s), not the first adapter in Windows.
    $hw = $Metrics.hardware
    $cards = @($hw.gpus | Where-Object { $null -ne $_ })
    if ($Metrics.hardware_static.gpu_count -gt $cards.Count -and $Metrics.hardware_static.gpu_count -gt 1) {
        return 'waiting for per-GPU telemetry'
    }
    if (!$cards.Count) { $cards = @(@{mem_total=$hw.gpu_mem_total; mem_used=$hw.gpu_mem_used}) }
    foreach ($card in $cards) {
        if (!$card.mem_total -or $null -eq $card.mem_used -or $card.mem_used -lt 0) { return 'waiting for GPU telemetry' }
        # Allow desktop usage of 1/8 of VRAM, capped at the preset's 2 GiB reserve.
        if ($card.mem_used -gt [math]::Min([double](2GB), $card.mem_total / 8.0)) { return 'waiting for free VRAM' }
    }
    if (!$hw.ram_total -or $null -eq $hw.ram_used -or $hw.ram_used -lt 0) { return 'waiting for RAM telemetry' }
    # Use the actual expert arena, plus headroom for the engine and host apps.
    if (($hw.ram_total - $hw.ram_used) -lt ($ArenaMiB * 1MB + 8GB)) { return 'waiting for free RAM' }
}

function Invoke-GameModelAction([ValidateSet('load','unload')][string]$Action) {
    $route = if ($Action -eq 'unload') { 'unload?wait=0' } else { 'load' }
    $timeout = if ($Action -eq 'unload') { 30 } else { 600 }
    $reply = Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:8080/v1/$route" -MaximumRedirection 0 -TimeoutSec $timeout -ContentType 'application/json' -Body '{"model":"qwen3.8-flash-next-iq3_s"}'
    return $reply.status
}

function Update-StrataGameMode([string]$Reason, $Health, $Metrics) {
    if (!(Test-GameStrataPreset $Health)) { return 'GAME: missing or different runtime left alone.' }
    if ($null -eq $Metrics.live.queued -or $Metrics.live.queued -ne 0) { return 'GAME: waiting for local requests.' }
    if ($Reason) {
        if ($Metrics.live.state -eq 'unloaded') { return "GAME: $Reason - local model in standby." }
        if (!$Health.loaded -or $Metrics.live.state -ne 'idle') { return 'GAME: waiting for local requests.' }
        # The server takes its request lock and rechecks idle/queue state. Never
        # stop a process or replace its preset based on an earlier metrics sample.
        $status = Invoke-GameModelAction unload
        if ($status -eq 'unloaded') {
            $script:resumeArenaMiB = [int]$Metrics.engine.arena_mib
            if ($script:resumeArenaMiB -le 0) { $script:resumeArenaMiB = 28672 }
        }
        return "GAME: $Reason - unload result: $status."
    }
    if ($null -eq $script:resumeArenaMiB) { return }
    if ($Health.loaded) {
        $script:resumeArenaMiB = $null
        return 'READY: local model already restored.'
    }
    if ($Metrics.live.state -ne 'unloaded') { return 'GAME: waiting for standby.' }
    $blocker = Get-StrataResumeBlocker $Metrics $script:resumeArenaMiB
    if ($blocker) { return "GAME: $blocker." }
    if (Get-GamePauseReason) { return 'GAME: new game detected.' }
    $status = Invoke-GameModelAction load
    if ($status -ne 'loaded') { throw "Strata game restore failed: $status" }
    $script:resumeArenaMiB = $null
    return 'READY: restored the local model after game exit.'
}
