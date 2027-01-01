param([Parameter(Mandatory)][string]$TestRoot)
$ErrorActionPreference = 'Stop'
. (Join-Path (Split-Path -Parent $PSScriptRoot) 'windows\Strata-GameMode.ps1')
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
    $script:sample = @{ProcessName='StarRail'}
    if ((Get-RunningGame) -ne 'StarRail') { throw 'Star Rail must be detected without a Game DVR entry.' }
}

$now = [datetime]::UtcNow.AddMinutes(-5)
$null = Get-GamePauseReason 'first' $now
$null = Get-GamePauseReason 'second' ($now.AddSeconds(40))
if (!(Get-GamePauseReason $null ($now.AddSeconds(84))) -or
    (Get-GamePauseReason $null ($now.AddSeconds(86)))) { throw 'Cooldown must follow the last game.' }

function Invoke-RestMethod($Method,$Uri,$MaximumRedirection,$TimeoutSec,$ContentType,$Body) {
    if ($Method -ne 'Post' -or $Uri -ne 'http://127.0.0.1:8080/v1/unload?wait=0' -or
        ($Body | ConvertFrom-Json).model -ne $h.model) { throw 'Expected nonblocking unload of the saved model only.' }
    $script:unloads++
    if ($script:simulateBusy) { throw 'busy' }
    return @{status='unloaded'}
}
$unloads = 0
$h = @{service='strata'; model='qwen3.8-flash-next-iq3_s'; max_context=131072; loaded=$true}
$m = @{live=@{state='idle';queued=0}}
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
if ($unloads) { throw 'An unknown, busy or dormant model was changed.' }
$m.live = @{state='idle';queued=0}
$simulateBusy = $true
try { $null = Update-StrataGameMode 'game' $h $m; throw 'Expected a racing request to block unload.' }
catch { if ($_.Exception.Message -ne 'busy') { throw } }
$simulateBusy = $false
$null = Update-StrataGameMode 'game' $h $m
$null = Update-StrataGameMode '' $h $m
if ($unloads -ne 2) { throw 'Unexpected calls after game exit.' }

# Run the actual supervisor with no hybrid manifest or machine-specific settings.
# Substitute only process detection, HTTP, elapsed time and the setup command.
& {
    $fixture = New-Item -ItemType Directory -Path (Join-Path $TestRoot 'game login')
    $watcher = Join-Path $fixture.FullName 'Start-StrataBackground.ps1'
    Copy-Item (Join-Path (Split-Path -Parent $PSScriptRoot) 'Start-StrataBackground.ps1') $watcher
    $windows = New-Item -ItemType Directory -Path (Join-Path $fixture.FullName 'windows')
    $helper = Join-Path $windows.FullName 'Strata-GameMode.ps1'
    Copy-Item (Join-Path (Split-Path -Parent $PSScriptRoot) 'windows\Strata-GameMode.ps1') $helper
    Add-Content $helper 'function Get-RunningGame { if ($scenario.play) { return "test game" } }'
    Set-Content (Join-Path $windows.FullName 'Setup-Strata.ps1') 'param([switch]$RuntimeOnly) if ($RuntimeOnly) { $scenario.starts++; $scenario.server=$true; $scenario.loaded=$true }'
    $scenario = @{starts=0; unloads=0; loads=0; server=$false; loaded=$false; play=$false}
    New-Item -ItemType File -Force (Join-Path $fixture.FullName '.runtime\qwen4-compact\main-args.json') | Out-Null
    $scenario.fast = $true
    $scenario.pending = 1
    function Start-Transcript {}
    function Stop-Transcript {}
    function Start-Sleep { throw 'tick complete' }
    function Invoke-RestMethod($Method,$Uri) {
        switch ($Uri) {
            'http://127.0.0.1:11434/api/version' { return @{version='test'} }
            'http://127.0.0.1:11436/health' { return @{service='ollamaforge-strata-bridge';contextPolicy='desktop-v1';desktopControl='native-v1'} }
            'http://127.0.0.1:8080/health' {
                if (!$scenario.server) { return }
                return @{service='strata';model=$h.model;max_context=131072;loaded=$scenario.loaded}
            }
            'http://127.0.0.1:8080/metrics' {
                $state = if ($scenario.loaded) { 'idle' } else { 'unloaded' }
                return @{live=@{state=$state;queued=0}}
            }
            'http://127.0.0.1:8080/v1/unload?wait=0' {
                $scenario.unloads++; $scenario.loaded=$false
                return @{status='unloaded'}
            }
            'http://127.0.0.1:8084/health' {
                return @{service='strata';model='qwen4-35b-a3b-compact';max_context=131072;loaded=$scenario.fast}
            }
            'http://127.0.0.1:8084/metrics' { return @{live=@{state='idle';queued=$scenario.pending}} }
            'http://127.0.0.1:8084/v1/unload?wait=0' { $scenario.fast=$false; return @{status='unloaded'} }
            default { $scenario.loads++; throw "Unexpected HTTP $Uri" }
        }
    }
    function Invoke-WatcherTick {
        try { & $watcher } catch { if ($_.Exception.Message -ne 'tick complete') { throw } }
    }
    $originalLocal = $env:LOCALAPPDATA
    try {
        $env:LOCALAPPDATA = $fixture.FullName
        Invoke-WatcherTick
        if ($scenario.starts) { throw 'Login started the model without a request.' }
        & $watcher -Once
        if (!$scenario.loaded -or $scenario.starts -ne 1) { throw 'Explicit local launch failed.' }
        $scenario.play=$true
        Invoke-WatcherTick
        if (!$scenario.fast) { throw 'Compact had a queued request.' }
        $scenario.pending=0
        Invoke-WatcherTick
        if ($scenario.fast) { throw 'Compact stayed loaded during gaming.' }
        $scenario.play=$false
        Invoke-WatcherTick
        $scenario.server=$false
        Invoke-WatcherTick
        if ($scenario.unloads -ne 1 -or $scenario.starts -ne 1 -or $scenario.loaded -or $scenario.loads) {
            throw 'The model must stay unloaded even if its service exits after gaming.'
        }
    } finally { $env:LOCALAPPDATA = $originalLocal }
}
Write-Host 'PASS: clean login defers model, explicit cold start works, game unload never schedules a reload.'
