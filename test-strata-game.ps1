param([Parameter(Mandatory)][string]$TestRoot)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'Strata-GameMode.ps1')
$gameLease = Join-Path $TestRoot 'test-game.pause'
Set-StrataGameLease $true
if (!(Test-StrataGameLease)) { throw 'Missing game pause signal.' }
[IO.File]::SetLastWriteTimeUtc($gameLease, [datetime]::UtcNow.AddSeconds(-35))
if (Test-StrataGameLease) { throw 'Stale game pause signal.' }
Set-StrataGameLease $false

& {
    # Exercise the real process matcher with synthetic processes, without
    # installing fixtures in the user's Game DVR registry.
    $script:nextDiscovery = [datetime]::MaxValue
    $script:gamePaths = @{client=@('X:\Games\Example\client.exe')}
    function Get-Process($Name) { $script:sample }
    $script:sample = @{ProcessName='client'; Path='X:\Other\client.exe'}
    if (Get-RunningGame) { throw 'A same-name application must not be a game.' }
    $script:sample.Path = 'X:\Games\Example\client.exe'
    if ((Get-RunningGame) -ne 'client') { throw 'Failed to recognize an exact game path.' }
    $script:sample = @{ProcessName='ForzaHorizon4'}
    if ((Get-RunningGame) -ne 'ForzaHorizon4') { throw 'Known game fallback failed.' }
}

$now = [datetime]::UtcNow.AddMinutes(-5)
$null = Get-GamePauseReason 'first' $now
$null = Get-GamePauseReason 'second' ($now.AddSeconds(40))
if (!(Get-GamePauseReason $null ($now.AddSeconds(84))) -or
    (Get-GamePauseReason $null ($now.AddSeconds(86)))) { throw 'Cooldown must follow the last game.' }

function Get-RunningGame { return $script:fakeGame }
function Invoke-GameModelAction($Action) {
    $script:actions += $Action
    if ($script:simulateBusy) { return 'busy' }
    if ($Action -eq 'unload') { return 'unloaded' }
    return 'loaded'
}
$actions = @()
$h = @{service='strata'; model='qwen3.8-flash-next-iq3_s'; max_context=131072; loaded=$true}
$m = @{engine=@{arena_mib=28672}; live=@{state='idle';queued=0};
    hardware=@{ram_total=64GB;ram_used=16GB;gpu_mem_total=16GB;gpu_mem_used=1GB}}
$other = $h.Clone()
$other.model = 'different'
foreach ($bad in @(@{}, @{service='other'}, $other)) {
    $null = Update-StrataGameMode 'game' $bad $m
}
foreach ($live in @(@{},@{state='busy';queued=0},@{state='loading';queued=0},@{state='idle';queued=1},
                    @{state='idle'},@{state='unloaded';queued=0})) {
    $m.live = $live
    $null = Update-StrataGameMode 'game' $h $m
}
if ($actions.Count -or $null -ne $resumeArenaMiB) { throw 'An unknown, busy or dormant model was changed.' }
$m.live = @{state='idle';queued=0}
$simulateBusy = $true
$null = Update-StrataGameMode 'game' $h $m
if ($null -ne $resumeArenaMiB) { throw 'A racing request must cancel unload.' }
$simulateBusy = $false
$actions = @()
$null = Update-StrataGameMode 'game' $h $m
$h.loaded = $false
$m.live.state = 'unloaded'
$null = Update-StrataGameMode 'game' $h $m
if ($resumeArenaMiB -ne 28672) { throw 'Lost the laptop arena size.' }
$m.hardware.gpu_mem_used = 5GB
$null = Update-StrataGameMode '' $h $m
$m.hardware.gpu_mem_used = 1GB
$m.hardware.ram_used = 40GB
$null = Update-StrataGameMode '' $h $m
$m.hardware.ram_used = 16GB
$fakeGame = 'new game'
$null = Update-StrataGameMode '' $h $m
if (($actions -join ',') -ne 'unload') { throw 'Reloaded while busy or with insufficient resources.' }
$fakeGame = $null
$resumeAt = [datetime]::MinValue
$null = Update-StrataGameMode '' $h $m
if (($actions -join ',') -ne 'unload,load' -or $null -ne $resumeArenaMiB) { throw 'Failed to resume exactly once.' }
foreach ($size in @(12GB,16GB,24GB)) {
    $m.hardware.gpu_mem_total = $size
    $m.hardware.gpu_mem_used = 1GB
    if (Get-StrataResumeBlocker $m 28672) { throw 'A free GPU should be usable.' }
    $m.hardware.gpu_mem_used = 3GB
    if (!(Get-StrataResumeBlocker $m 28672)) { throw 'Insufficient VRAM.' }
}
$m.hardware.ram_total = 96GB
$m.hardware_static = @{gpu_count=2}
$m.hardware.gpus = @(@{mem_total=24GB;mem_used=1GB},@{mem_total=12GB;mem_used=2GB})
if (!(Get-StrataResumeBlocker $m 49152)) { throw 'Ignored the second GPU.' }
$m.hardware.gpus[1].mem_used = 1GB
if (Get-StrataResumeBlocker $m 49152) { throw 'Free desktop GPUs were blocked.' }
$m.hardware.gpus = @()
if (!(Get-StrataResumeBlocker $m 49152)) { throw 'Missing multi-GPU telemetry must not start a load.' }
Write-Host 'PASS: game pause, cooldown, idle-only unload, RAM/VRAM checks, multi-GPU and exact resume.'
