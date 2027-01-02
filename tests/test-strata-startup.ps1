$ErrorActionPreference = 'Stop'
. (Join-Path (Split-Path -Parent $PSScriptRoot) 'windows\Repair-StrataRuntimeAlias.ps1')
. (Join-Path (Split-Path -Parent $PSScriptRoot) 'windows\Strata-WindowsRuntime.ps1')
$originalRuntime = $env:STRATA_RUNTIME_DIR
$originalLocal = $env:LOCALAPPDATA
$originalPresets = $env:STRATA_LAUNCH_PRESET_DIR
$originalFixture = $env:OLLAMAFORGE_RESTART_FIXTURE
$testRoot = Join-Path ([IO.Path]::GetTempPath()) ('of-runtime-' + [guid]::NewGuid().ToString('N').Substring(0,16))
$physical = Join-Path $testRoot 'Local\Strata\runtime'
New-Item -ItemType Directory -Path $physical -Force | Out-Null
try {
    & (Join-Path $PSScriptRoot 'test-strata-game.ps1') -TestRoot $testRoot
    $gpus = @(
        [pscustomobject]@{Index=2;Name='NVIDIA GeForce RTX 4090 Laptop GPU';MemoryMiB=16376;Uuid='GPU-laptop'},
        [pscustomobject]@{Index=0;Name='NVIDIA GeForce RTX 4060 Laptop GPU';MemoryMiB=8192;Uuid='GPU-low'},
        [pscustomobject]@{Index=1;Name='NVIDIA GeForce RTX 5070 Ti';MemoryMiB=16303;Uuid='GPU-desktop'}
    )
    $laptop = Get-Qwen4CompactHardwareProfile -Gpus $gpus -RamGiB 64
    $desktop = Get-Qwen4CompactHardwareProfile -Gpus $gpus -RamGiB 64 -GpuIndex 1
    $limitedRam = Get-Qwen4CompactHardwareProfile -Gpus $gpus -RamGiB 32
    if ($laptop.Gpu.Uuid -ne 'GPU-laptop' -or (Get-Qwen4CompactPrefill 131072 $testRoot $laptop) -ne '1024') {
        throw 'The matching 64 GB laptop must select its own GPU and the tested 1024 prefill chunk.'
    }
    if ($desktop.Gpu.Uuid -ne 'GPU-desktop' -or (Get-Qwen4CompactPrefill 131072 $testRoot $desktop) -or
        (Get-Qwen4CompactPrefill 131072 $testRoot $limitedRam) -or (Get-Qwen4CompactPrefill 262144 $testRoot $laptop)) {
        throw 'Other hardware and 256K must use engine defaults.'
    }
    $override = Join-Path $testRoot 'prefill-chunk-128k.txt'
    [IO.File]::WriteAllText($override,'512')
    if ((Get-Qwen4CompactPrefill 131072 $testRoot $laptop) -ne '512') { throw 'The saved override must win.' }
    [IO.File]::WriteAllText($override,'')
    if ((Get-Qwen4CompactPrefill 131072 $testRoot $laptop 3>$null) -ne '1024') {
        throw 'An empty override must fall back to the hardware profile.'
    }
    $rejected = $false
    try { $null = Get-Qwen4CompactHardwareProfile -Gpus $gpus -RamGiB 64 -GpuIndex 0 } catch { $rejected = $true }
    if (-not $rejected) { throw 'An explicitly selected undersized GPU must be rejected.' }
    Write-Host 'PASS: Compact GPU selection, 128K tuning, fallback and saved override.'
    foreach ($case in @(
        @{Name='fresh'; State=''; ServiceOnly=$false; Fail=$false; Expected='acl,install,connect,shortcut'},
        @{Name='configured'; State='connection.json'; ServiceOnly=$false; Fail=$false; Expected='install,connect,shortcut'},
        @{Name='existing-home'; State='home'; ServiceOnly=$false; Fail=$false; Expected='install,connect,shortcut'},
        @{Name='existing-patch'; State='ollamaforge.patch.yml'; ServiceOnly=$false; Fail=$false; Expected='install,connect,shortcut'},
        @{Name='service-only'; State=''; ServiceOnly=$true; Fail=$false; Expected='install'},
        @{Name='dual'; State='home'; ServiceOnly=$false; Dual=$true; Fail=$false; Expected='install,dual'},
        @{Name='denied'; State=''; ServiceOnly=$false; Fail=$true; Expected='acl'}
    )) {
        $deployRoot = New-Item -ItemType Directory (Join-Path $testRoot ('Compact deploy ' + $case.Name))
        $deployFixture = New-Item -ItemType Directory (Join-Path $deployRoot.FullName 'windows')
        Copy-Item (Join-Path (Split-Path -Parent $PSScriptRoot) 'windows\Connect-DeepSeekQwen4.ps1') $deployFixture.FullName
        Copy-Item (Join-Path (Split-Path -Parent $PSScriptRoot) 'windows\Initialize-DeepSeekWorkspace.ps1') $deployFixture.FullName
        Copy-Item (Join-Path (Split-Path -Parent $PSScriptRoot) 'windows\Setup-Strata.ps1') $deployFixture.FullName
        if ($case.State) {
            $state = New-Item -ItemType Directory -Force (Join-Path $deployRoot.FullName '.runtime\deepseek-harness')
            $type = if ($case.State -eq 'home') { 'Directory' } else { 'File' }
            New-Item -ItemType $type -Path (Join-Path $state.FullName $case.State) | Out-Null
        }
        if ($case.Fail) { New-Item -ItemType File (Join-Path $deployFixture.FullName 'deny-acl') | Out-Null }
        @'
function Resolve-OllamaForgeNode { Join-Path $PSScriptRoot 'Test-Node.ps1' }
function Read-StrataHardwareProfile { @{} }
function Resolve-OllamaForgeOllama { throw 'Reached Strata prerequisites' }
function Invoke-RestMethod { param($Uri,$TimeoutSec)
    $model = if ($Uri -match ':8080/') { 'qwen3.8-flash-next-iq3_s' } else { 'qwen4-35b-a3b-compact' }
    @{service='strata';model=$model;max_context=131072}
}
'@ | Set-Content (Join-Path $deployFixture.FullName 'Strata-WindowsRuntime.ps1')
        @'
param([string]$Path,[switch]$Apply,[string]$BackupDirectory)
if (-not $Apply -or $Path -ne (Split-Path -Parent $PSScriptRoot) -or $BackupDirectory -ne (Join-Path (Split-Path -Parent $PSScriptRoot) '.runtime\deepseek-harness\recovery\workspace-permissions')) {
    throw 'Unexpected ACL scope'
}
Add-Content (Join-Path $PSScriptRoot 'events.txt') 'acl'
if (Test-Path (Join-Path $PSScriptRoot 'deny-acl')) { throw 'Simulated access denied' }
'@ | Set-Content (Join-Path $deployFixture.FullName 'Repair-DeepSeekWorkspace.ps1')
        @'
param([switch]$Install,[switch]$InstallOnly)
if (-not ($Install -and $InstallOnly)) { throw 'Unexpected model installer mode' }
Add-Content (Join-Path $PSScriptRoot 'events.txt') 'install'
'@ | Set-Content (Join-Path $deployFixture.FullName 'Start-Qwen4Compact.ps1')
        @'
$event = 'connect'
if ($args -contains '--extra-model') {
    if (($args[1..($args.Count-1)] -join ' ') -ne 'launch --no-open --base-url http://127.0.0.1:8080/v1 --model qwen3.8-flash-next-iq3_s --context 131072 --extra-base-url http://127.0.0.1:8084/v1 --extra-model qwen4-35b-a3b-compact --extra-context 131072 --api openai-completions') {
        throw 'Unexpected dual endpoint or default model'
    }
    $event = 'dual'
}
Add-Content (Join-Path $PSScriptRoot 'events.txt') $event
$global:LASTEXITCODE = 0
'@ | Set-Content (Join-Path $deployFixture.FullName 'Test-Node.ps1')
        'Add-Content (Join-Path $PSScriptRoot "events.txt") "shortcut"' |
            Set-Content (Join-Path $deployFixture.FullName 'Install-DeepSeekShortcut.ps1')
        $failed = $false
        try { & (Join-Path $deployFixture.FullName 'Connect-DeepSeekQwen4.ps1') -Install -EnsureServiceOnly:$case.ServiceOnly -Dual:([bool]$case.Dual) }
        catch { $failed = $true; if (-not $case.Fail -or $_.Exception.Message -ne 'Simulated access denied') { throw } }
        $events = (Get-Content (Join-Path $deployFixture.FullName 'events.txt')) -join ','
        if ($failed -ne $case.Fail -or $events -ne $case.Expected) { throw "Unexpected Compact deploy flow for $($case.Name): $events" }
        if (-not $case.ServiceOnly) {
            $eventFile = Join-Path $deployFixture.FullName 'events.txt'
            Clear-Content -LiteralPath $eventFile
            $result = ''
            try { & (Join-Path $deployFixture.FullName 'Setup-Strata.ps1') -Install -Abliterated }
            catch { $result = $_.Exception.Message }
            $expectedResult = if ($case.Fail) { 'Simulated access denied' } else { 'Reached Strata prerequisites' }
            $expectedEvents = if ($case.State) { '' } else { 'acl' }
            if ($result -ne $expectedResult -or ((Get-Content $eventFile) -join ',') -ne $expectedEvents) {
                throw "Unexpected Flash Next workspace setup for $($case.Name): $result"
            }
        }
    }
    Write-Host 'PASS: Compact and Flash Next deployments check fresh workspace permissions and preserve existing state.'
    $hostFixture = Join-Path $testRoot ('Host with spaces '+[char]0x7528+[char]0x6237)
    New-Item -ItemType Directory -Path $hostFixture | Out-Null
    $probeSource = 'using System; using System.Runtime.InteropServices; public static class ConsoleProbe { [DllImport("kernel32.dll")] public static extern IntPtr GetConsoleWindow(); }'
    Set-Content (Join-Path $hostFixture 'probe.cs') $probeSource -Encoding UTF8
    @'
Add-Type -Path (Join-Path $PSScriptRoot 'probe.cs')
[ConsoleProbe]::GetConsoleWindow().ToInt64() | Set-Content (Join-Path $PSScriptRoot 'native-console.txt')
'@ | Set-Content (Join-Path $hostFixture 'native.ps1') -Encoding UTF8
    @'
Add-Type -Path (Join-Path $PSScriptRoot 'probe.cs')
[ConsoleProbe]::GetConsoleWindow().ToInt64() | Set-Content (Join-Path $PSScriptRoot 'host-console.txt')
& (Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe') -NoProfile -NonInteractive -File (Join-Path $PSScriptRoot 'native.ps1')
Write-Output 'HOST_STDOUT'
Write-Error 'HOST_STDERR' -ErrorAction Continue
exit 23
'@ | Set-Content (Join-Path $hostFixture 'probe.ps1') -Encoding UTF8
    $probeRunner = Join-Path $hostFixture 'probe.ps1'
    $hostAction = Get-OllamaForgeBackgroundAction $probeRunner -StateDirectory $hostFixture
    $bytes = [IO.File]::ReadAllBytes($hostAction.Execute)
    $pe = [BitConverter]::ToInt32($bytes, 0x3c)
    if ([BitConverter]::ToUInt16($bytes, $pe + 24 + 68) -ne 2) { throw 'Background host must be a Windows GUI executable.' }
    $hostRun = Start-Process -FilePath $hostAction.Execute -ArgumentList $hostAction.Arguments -Wait -PassThru
    if ($hostRun.ExitCode -ne 23) { throw 'Background host must propagate PowerShell failures.' }
    foreach ($result in @('host-console.txt','native-console.txt')) {
        if ((Get-Content (Join-Path $hostFixture $result) -Raw).Trim() -ne '0') { throw "A console was allocated: $result" }
    }
    if ((Get-Content (Join-Path $hostFixture 'probe.host.stdout.log') -Raw) -notmatch 'HOST_STDOUT' -or
        (Get-Content (Join-Path $hostFixture 'probe.host.stderr.log') -Raw) -notmatch 'HOST_STDERR') { throw 'Background output must be logged.' }
    $ownTask = [pscustomobject]@{Actions=@($hostAction)}
    if (-not (Test-OllamaForgeBackgroundTask $ownTask $probeRunner $hostAction)) { throw 'Background task ownership was lost.' }
    if (Test-OllamaForgeBackgroundTask $ownTask ($probeRunner + '.other') $hostAction) { throw 'Another checkout must be refused.' }
    Write-Host 'PASS: GUI host, no console in PowerShell/native child, Unicode paths, output logs, exit code and task ownership.'
    @'
$PID | Set-Content (Join-Path $PSScriptRoot 'waiting-pid.txt')
Start-Sleep -Seconds 60
'@ | Set-Content (Join-Path $hostFixture 'waiting.ps1') -Encoding UTF8
    $waitingHost=$null; $waitingChild=$null
    try {
        $waitingScript = Join-Path $hostFixture 'waiting.ps1'
        $waitingHost = Start-Process -FilePath $hostAction.Execute -ArgumentList ('"'+$waitingScript+'"') -PassThru
        $deadline = (Get-Date).AddSeconds(15)
        $pidFile = Join-Path $hostFixture 'waiting-pid.txt'
        while (-not (Test-Path -LiteralPath $pidFile) -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 100 }
        $waitingChild = Get-Process -Id ([int](Get-Content $pidFile -Raw)) -ErrorAction Stop
        $waitingHost.Kill()
        if (-not $waitingChild.WaitForExit(5000)) { throw 'Stopping the GUI host left its supervisor running.' }
    } finally {
        if ($waitingHost -and -not $waitingHost.HasExited) { $waitingHost.Kill() }
        if ($waitingChild -and -not $waitingChild.HasExited) { $waitingChild.Kill() }
    }
    Write-Host 'PASS: stopping the GUI host also stops its supervisor.'
    $readyPlan = [pscustomobject]@{ok=$true;plan=[pscustomobject]@{download=[pscustomobject]@{gb=0;parts=@();engine_missing=$false;engine_usable=$true}}}
    Assert-OllamaForgeStrataPlanReady $readyPlan
    $readyPlan.plan.download.gb = 1
    $rejected=$false
    try { Assert-OllamaForgeStrataPlanReady $readyPlan } catch { $rejected=$true }
    if (-not $rejected) { throw 'Restart must not download missing model files.' }
    $health = [pscustomobject]@{service='strata';model='qwen3.8-flash-next-iq3_s';loaded=$true;max_context=131072}
    $metrics = [pscustomobject]@{live=[pscustomobject]@{state='idle';queued=0}}
    Assert-OllamaForgeStrataRestart $health $metrics
    $health.loaded=$false
    $metrics.live.state='unloaded'
    Assert-OllamaForgeStrataRestart $health $metrics
    $health.loaded=$true
    $metrics.live.state='generating'
    $rejected=$false
    try { Assert-OllamaForgeStrataRestart $health $metrics } catch { $rejected=$true }
    if (-not $rejected) { throw 'Restart must protect an active local request.' }
    Assert-OllamaForgeStrataRestart $health $metrics -Force
    $health.model='another-model'
    $rejected=$false
    try { Assert-OllamaForgeStrataRestart $health $metrics -Force } catch { $rejected=$true }
    if (-not $rejected) { throw 'Even forced restart must not replace another model.' }
    Write-Host 'PASS: restart rejects missing files, protects active requests, and refuses another runtime.'
    $fixture = Join-Path $testRoot 'Restart fixture with spaces'
    New-Item -ItemType Directory -Path $fixture | Out-Null
    $env:OLLAMAFORGE_RESTART_FIXTURE = $fixture
    Copy-Item -LiteralPath (Join-Path (Split-Path -Parent $PSScriptRoot) 'windows\Restart-Strata.ps1') -Destination (Join-Path $fixture 'Restart-Strata.ps1')
    $common = (Join-Path (Split-Path -Parent $PSScriptRoot) 'windows\Strata-WindowsRuntime.ps1').Replace("'", "''")
    $stub = ". '$common'`n" + @'
function Initialize-OllamaForgeStrata { Join-Path $env:OLLAMAFORGE_RESTART_FIXTURE 'fake-strata.ps1' }
function Invoke-RestMethod { param($Uri,$TimeoutSec)
    if ($Uri -like '*/metrics') {
        $case = Get-Content (Join-Path $env:OLLAMAFORGE_RESTART_FIXTURE 'case.json') -Raw | ConvertFrom-Json
        $events = Get-Content (Join-Path $env:OLLAMAFORGE_RESTART_FIXTURE 'events.txt') -Raw
        $queued = [int]($case.Busy -and $events -match 'infra')
        return [pscustomobject]@{live=[pscustomobject]@{state='idle';queued=$queued}}
    }
    return [pscustomobject]@{service='strata';model='qwen3.8-flash-next-iq3_s';loaded=$true;max_context=131072}
}
function Get-ScheduledTask { param($TaskName,$ErrorAction)
    $case = Get-Content (Join-Path $env:OLLAMAFORGE_RESTART_FIXTURE 'case.json') -Raw | ConvertFrom-Json
    $runner = Join-Path (Split-Path -Parent $env:OLLAMAFORGE_RESTART_FIXTURE) 'Start-StrataBackground.ps1'
    $arguments = '-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "' + $runner + '"'
    if ($case.Foreign) { $arguments = 'another-checkout' }
    return [pscustomobject]@{State=$(if($case.Enabled){'Running'}else{'Disabled'});Settings=[pscustomobject]@{Enabled=$case.Enabled};Actions=@([pscustomobject]@{Execute=(Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe');Arguments=$arguments})}
}
function Stop-ScheduledTask { param($TaskName) Add-Content (Join-Path $env:OLLAMAFORGE_RESTART_FIXTURE 'events.txt') 'pause' }
function Start-ScheduledTask { param($TaskName) Add-Content (Join-Path $env:OLLAMAFORGE_RESTART_FIXTURE 'events.txt') 'resume' }
'@
    Set-Content -LiteralPath (Join-Path $fixture 'Strata-WindowsRuntime.ps1') -Value $stub -Encoding UTF8
    @'
$global:LASTEXITCODE = 0
if ($args -contains '--plan') {
    '{"ok":true,"plan":{"download":{"gb":0,"parts":[],"engine_missing":false,"engine_usable":true}}}'
} elseif ($args -contains '--stop') { Add-Content (Join-Path $env:OLLAMAFORGE_RESTART_FIXTURE 'events.txt') 'stop-owned-profile' }
'@ | Set-Content -LiteralPath (Join-Path $fixture 'fake-strata.ps1') -Encoding UTF8
    @'
param([switch]$InfrastructureOnly,[switch]$RuntimeOnly)
$case = Get-Content (Join-Path $env:OLLAMAFORGE_RESTART_FIXTURE 'case.json') -Raw | ConvertFrom-Json
if ($InfrastructureOnly) { Add-Content (Join-Path $env:OLLAMAFORGE_RESTART_FIXTURE 'events.txt') 'infra' }
if ($RuntimeOnly) {
    Add-Content (Join-Path $env:OLLAMAFORGE_RESTART_FIXTURE 'events.txt') 'load'
    if ($case.FailLoad) { throw 'Simulated model load failure' }
}
'@ | Set-Content -LiteralPath (Join-Path $fixture 'Setup-Strata.ps1') -Encoding UTF8
    foreach ($case in @(
        @{Enabled=$true;FailLoad=$false;Foreign=$false;Fails=$false;Events='pause,infra,stop-owned-profile,load,resume'},
        @{Enabled=$true;FailLoad=$true;Foreign=$false;Fails=$true;Events='pause,infra,stop-owned-profile,load,resume'},
        @{Enabled=$true;Busy=$true;Foreign=$false;Fails=$true;Events='pause,infra,resume'},
        @{Enabled=$false;FailLoad=$false;Foreign=$false;Fails=$false;Events='infra,stop-owned-profile,load'},
        @{Enabled=$true;FailLoad=$false;Foreign=$true;Fails=$true;Events=''}
    )) {
        $case | ConvertTo-Json | Set-Content (Join-Path $fixture 'case.json') -Encoding UTF8
        Set-Content (Join-Path $fixture 'events.txt') -Value '' -Encoding UTF8
        $failed = $false
        try { & (Join-Path $fixture 'Restart-Strata.ps1') } catch { $failed = $true }
        if ($failed -ne $case.Fails) { throw 'Restart failure propagation mismatch.' }
        $events = (@(Get-Content (Join-Path $fixture 'events.txt') | Where-Object { $_ }) -join ',')
        if ($events -ne $case.Events) { throw "Restart lifecycle mismatch: $events" }
    }
    Write-Host 'PASS: restart resumes its supervisor after success/failure, keeps disabled startup off and refuses another checkout.'
    foreach ($version in @('24.22.3','24.99.0','26.13.1')) {
        if (-not (Test-OllamaForgeNodeVersion ([version]$version))) { throw "Supported Node version rejected: $version" }
    }
    foreach ($version in @('22.0.0','24.22.2','25.0.0','26.13.0','27.0.0')) {
        if (Test-OllamaForgeNodeVersion ([version]$version)) { throw "Unsupported Node version accepted: $version" }
    }
    $gpuSet = @(
        [pscustomobject]@{Index=0;Name='GPU small';MemoryMiB=8192},
        [pscustomobject]@{Index=1;Name='GPU larger';MemoryMiB=24576}
    )
    $profile = Get-StrataHardwareProfile -RamGiB 63.6 -Gpus $gpuSet
    if ($profile.GpuIndex -ne 1 -or $profile.ResidentBudgetGiB -ne 30) { throw 'Wrong GPU or RAM budget selected.' }
    $smallGpu = Get-StrataHardwareProfile 64 @(@{Index=0; Name='12 GB'; MemoryMiB=12288})
    if ($smallGpu.ResidentBudgetGiB -ne 28) { throw 'Keep the conservative budget on 12 GB cards.' }
    foreach ($case in @(@(60,28,1),@(62.9,28,1),@(63,30,1),@(64,30,1),@(65,30,1),@(79.5,42,1),@(95.5,48,2),@(128,48,2))) {
        $hw = Get-StrataHardwareProfile $case[0] $gpuSet
        if ($hw.ResidentBudgetGiB -ne $case[1] -or $hw.ConversationCacheSlots -ne $case[2] -or
            $hw.VramReserveMiB -ne 2048 -or $hw.RamKeepGiB -ne 9) { throw "Incorrect memory profile at $($case[0]) GiB." }
    }
    $largeProfile = Get-StrataHardwareProfile -RamGiB 127.5 -Gpus $gpuSet
    if ($largeProfile.ResidentBudgetGiB -ne 48) { throw 'Expert RAM budget must adapt on larger PCs.' }
    foreach ($case in @(@{RamGiB=32;Gpus=$gpuSet}, @{RamGiB=64;Gpus=@($gpuSet[0])}, @{RamGiB=64;Gpus=$gpuSet;Architecture='ARM64'})) {
        $rejected = $false
        try { $null = Get-StrataHardwareProfile @case } catch { $rejected = $true }
        if (-not $rejected) { throw 'Incompatible hardware must fail before model download.' }
    }
    $terminal = Join-Path $testRoot ('Other User With Spaces '+[char]0x7528+[char]0x6237+'\Strata\terminal')
    foreach ($version in @('0.1.9','0.1.49.2','current','0.2.0-beta')) {
        $bin = Join-Path (Join-Path $terminal $version) 'bin'
        New-Item -ItemType Directory -Path $bin -Force | Out-Null
        Set-Content -LiteralPath (Join-Path $bin 'strata.ps1') -Value '# fixture' -Encoding UTF8
    }
    if ((Get-StrataTerminalPath -Roots @((Join-Path $testRoot 'missing'), $terminal)) -ne (Join-Path $terminal '0.1.49.2\bin\strata.ps1')) { throw 'Version discovery must work with spaces and ignore non-version folders.' }
    $newBin = New-Item -Type Directory -Path (Join-Path $terminal '0.1.66\bin') -Force
    $direct = Join-Path $newBin.FullName 'strata-direct.ps1'
    Set-Content -LiteralPath $direct -Value '# fixture'
    if ((Get-StrataTerminalPath -Roots @($terminal)) -ne $direct) { throw 'Current official Terminal must win over the legacy launcher.' }
    Write-Host 'PASS: Node version policy, 64/128GB RAM, multi-GPU selection, incompatible hardware and custom installation paths.'
    & {
        . (Join-Path (Split-Path -Parent $PSScriptRoot) 'windows\Strata-Abliterated.ps1')
        $dataRoot = Join-Path $testRoot ('other SSD ' + [char]0x6A21)
        $customModels = Join-Path $testRoot ('external model ' + [char]0x578B)
        $fixtureFirst = Join-Path $customModels 'Qwen3.8-Flash-Next-GSQ-RCO-abliterated-IQ3_S-00001-of-00002.gguf'
        $state = @{online=$false; calls=0; wrong=$false}
        $env:LOCALAPPDATA = $testRoot
        $env:STRATA_LAUNCH_PRESET_DIR = Join-Path $testRoot 'preset dir'
        $launchDir = Join-Path $testRoot 'Strata\launch'
        $runFile = Join-Path $launchDir 'codex-iq3_s-128k.json'
        New-Item -ItemType Directory -Path $launchDir,$env:STRATA_LAUNCH_PRESET_DIR -Force | Out-Null
        function Write-FlashFixture($extra) {
            @{extra=$extra} | ConvertTo-Json | Set-Content -LiteralPath (Get-StrataFlashPresetPath)
            $options = @('--resident-budget-gib',$extra.'--resident-budget-gib','--ram-keep-gib',$extra.'--ram-keep-gib')
            if ($state.drop) { $options = $options[2..3] }
            @{port=8080;model_name='qwen3.8-flash-next-iq3_s';args=$options} | ConvertTo-Json | Set-Content -LiteralPath $runFile
        }
        function New-Object {
            param($TypeName,$ArgumentList)
            if ($TypeName -ne 'Threading.Mutex') { throw "Unexpected fixture constructor: $TypeName" }
            return [Threading.Mutex]::new($false)
        }
        function Get-ScheduledTask { param($TaskName,$ErrorAction) }
        function Invoke-RestMethod {
            param($Uri,$TimeoutSec)
            if (-not $state.online) { throw 'Offline fixture' }
            if ($Uri -like '*/props?*') {
                if ($state.wrong) { return @{model_path='stock.gguf'} }
                return @{model_path=$fixtureFirst}
            }
            if ($Uri -like '*/health') { return @{service='strata';model='qwen3.8-flash-next-iq3_s';loaded=$true;max_context=131072} }
            return @{engine=@{context=131072;model='qwen3.8-flash-next-iq3_s';kv='q4_0';drafting='off';cvec=0};live=@{state='idle';queued=0}}
        }
        $stage = {
            if ($args[1] -ne $customModels) { throw 'Model folder was not forwarded as one argument.' }
            $global:LASTEXITCODE = 0
        }
        $launch = {
            $global:LASTEXITCODE = 0
            $extra = @{}
            for ($i = 0; $i -lt $args.Count - 1; $i++) {
                if ($args[$i] -eq '--set') {
                    $key,$value = $args[$i+1] -split '=',2
                    $key = if ($key -like 'STRATA_*') { $key } else { '--' + $key }
                    if ($extra.ContainsKey($key)) { throw "Duplicate flag $key." }
                    $extra[$key] = $value
                }
            }
            if ($args -contains '--plan') {
                if ($args -contains '--preset') { $extra = $state.extra }
                return (@{ok=$true;plan=@{model=@{own_files=$true};settings=@{model_path=$fixtureFirst;context=131072;kv='q4_0';mtp='off';drafting='off';extra=$extra;gpus=@(1)};download=@{gb=0;parts=@();engine_usable=$true}}} | ConvertTo-Json -Depth 8 -Compress)
            }
            $flag = [array]::IndexOf($args,'--model-path')
            if ($flag -lt 0 -or $args[$flag+1] -ne $fixtureFirst) { throw 'A stock or missing model path reached Strata.' }
            foreach ($entry in @(@('--context','128k'),@('--kv','q4_0'),@('--mtp','off'),@('--drafting','off'),@('--gpu','1'))) {
                $i = [array]::IndexOf($args,$entry[0])
                if ($i -lt 0 -or $args[$i+1] -ne $entry[1]) { throw "Wrong launch option $($entry[0])" }
            }
            $state.extra = $extra
            Write-FlashFixture $extra
            if ($extra.'--idle-unload' -ne '300') { throw 'Fresh deployment must unload after five minutes.' }
            if ($args -notcontains 'conversation-cache-min-tokens=1024') { throw 'Small conversation cache missing.' }
            $state.online=$true; $state.calls++
        }
        Install-StrataAbliterated $launch $stage $largeProfile $dataRoot $customModels
        Install-StrataAbliterated $launch $stage $largeProfile $dataRoot $customModels
        if ($state.calls -ne 1) { throw 'A verified identical deployment restarted the model.' }
        if ($state.extra.'--resident-budget-gib' -ne 48 -or $state.extra.ContainsKey('--pcie-frac')) { throw 'Unexpected tuning on the larger PC.' }
        $state.online = $false
        $laptop = Get-StrataHardwareProfile 63.6 @(@{Index=1; Name='NVIDIA GeForce RTX 4090 Laptop GPU'; MemoryMiB=16376}) 'AMD64' 'Intel Core i9-13950HX'
        Install-StrataAbliterated $launch $stage $laptop $dataRoot $customModels
        if ($state.extra.'--resident-budget-gib' -ne 30 -or $state.extra.'--ram-keep-gib' -ne 9 -or $state.extra.ContainsKey('--prefill') -or
            $state.extra.'--vram-reserve-mib' -ne 2048 -or $state.extra.'--conversation-cache-mib' -ne 2048 -or
            $state.extra.'--conversation-cache-slots' -ne 1 -or $state.extra.'--pcie-frac' -ne '0') { throw 'Missing laptop tuning.' }
        $state.extra.'--vram-reserve-mib' = '3072'
        Install-StrataAbliterated $launch $stage $laptop $dataRoot $customModels
        if ($state.calls -ne 2) { throw 'A larger saved reserve must be kept.' }
        $legacy = $state.extra.Clone()
        $legacy.Remove('--ram-keep-gib')
        $legacy.Remove('--idle-unload')
        $legacy.'--resident-budget-gib' = '36'
        $legacy.'--prefill' = '8192'
        $legacy.'--conversation-cache-mib' = '2560'
        $legacy.'--conversation-cache-slots' = '2'
        $legacy.'--vram-reserve-mib' = '1280'
        $saved = @{model='IQ3_S';model_path=$fixtureFirst;port=8080;context=131072;kv='q4_0';mtp='off';drafting='off';extra=$legacy}
        $plan = @{ok=$true;plan=@{settings=$saved;model=@{own_files=$true};download=@{gb=0;parts=@();engine_usable=$true}}}
        function Read-StrataHardwareProfile { $laptop }
        $upgrade = @(Get-StrataFlashUpgrade $plan)
        foreach ($setting in @('resident-budget-gib=30','ram-keep-gib=9','prefill=auto','conversation-cache-mib=2048','conversation-cache-slots=1','vram-reserve-mib=2048')) {
            if ($upgrade -notcontains $setting) { throw "Missing legacy upgrade $setting." }
        }
        foreach ($option in @('--prefill','--vram-reserve-mib','--conversation-cache-slots','--conversation-cache-mib')) {
            $one = $state.extra.Clone()
            $one.'--vram-reserve-mib' = '2048'
            $one[$option] = $legacy[$option]
            if (Test-StrataFlashTuning @{extra=$one} (Get-StrataFlashTuning $laptop)) { throw "Ignored stale $option." }
        }
        $saved.extra = $legacy.Clone()
        $saved.extra.'--prefill' = '4096'
        if (@(Get-StrataFlashUpgrade $plan).Count) { throw 'Custom prefill must be left alone.' }
        $saved.extra = $legacy.Clone()
        $saved.model_path = 'another-model.gguf'
        if (@(Get-StrataFlashUpgrade $plan).Count) { throw 'Foreign weights must be left alone.' }
        $saved.model_path = $fixtureFirst
        $saved.gpus = @(0)
        if (@(Get-StrataFlashUpgrade $plan).Count) { throw 'A different GPU must be left alone.' }
        $saved.gpus = @(1)
        $starts = @{count=0; dropped=$true; saves=0}
        $cold = {
            $global:LASTEXITCODE = 0
            $next = $plan | ConvertTo-Json -Depth 8 | ConvertFrom-Json
            for ($i=0; $i -lt $args.Count; $i++) {
                if ($args[$i] -ne '--set') { continue }
                $key,$value = $args[$i+1] -split '=',2
                if ($starts.dropped -and $key -eq 'prefill') { continue }
                $flag = '--' + $key
                $next.plan.settings.extra | Add-Member -NotePropertyName $flag -NotePropertyValue $value -Force
            }
            if ($args -contains '--plan') { return ($next | ConvertTo-Json -Depth 8 -Compress) }
            if (@($args | Where-Object { $_ -eq 'idle-unload=300' }).Count -ne 1) {
                throw 'Cold startup must request the idle timer exactly once, even for older presets.'
            }
            if ($args -contains '--save-preset') {
                $starts.saves++
                $saved.extra = $next.plan.settings.extra
            }
            Write-FlashFixture $next.plan.settings.extra
            $starts.count++
        }
        $failed = $false
        try { Start-StrataSavedPreset $cold $plan } catch { $failed = $_.Exception.Message -like '*ignored --prefill*' }
        if (-not $failed -or $starts.count) { throw 'Ignored flags must fail before saving the preset.' }
        $starts.dropped = $false
        Start-StrataSavedPreset $cold $plan
        Start-StrataSavedPreset $cold $plan
        if ($starts.saves -ne 1 -or $starts.count -ne 2 -or -not (Test-StrataFlashTuning $saved (Get-StrataFlashTuning $laptop))) {
            throw 'A second startup must reuse the upgraded preset.'
        }
        $saved.extra.'--idle-unload' = '900'
        $saved.extra.'--prefill' = '4096'
        Start-StrataSavedPreset $cold $plan
        Start-StrataSavedPreset $cold $plan
        if ($starts.saves -ne 2 -or $saved.extra.'--idle-unload' -ne '300' -or $saved.extra.'--prefill' -ne '4096') {
            throw 'Migrate the old 900s timer once and preserve unrelated settings.'
        }
        $saved.extra = $state.extra.Clone()
        $saved.extra.'--vram-reserve-mib' = '2048'
        $saved.extra.Remove('--ram-keep-gib')
        $saved.extra.'--resident-budget-gib' = '29'
        if (@(Get-StrataFlashUpgrade $plan).Count) { throw 'Custom budget overwritten.' }
        $saved.extra.'--resident-budget-gib' = '28'
        $saved.extra.'--ram-keep-gib' = '12'
        if (@(Get-StrataFlashUpgrade $plan).Count) { throw 'Custom RAM reserve overwritten.' }
        $saved.extra.Remove('--ram-keep-gib')
        Start-StrataSavedPreset $cold $plan
        Start-StrataSavedPreset $cold $plan
        if ($starts.saves -ne 3 -or !(Test-StrataFlashMemory 30 9)) { throw '28 GiB migration must persist across restart.' }
        $state.drop = $true
        $failed = $false
        try { Start-StrataSavedPreset $cold $plan } catch { $failed = $_.Exception.Message -like '*engine arguments*' }
        if (!$failed) { throw 'A successful plan and preset cannot hide a dropped budget at launch.' }
        $state.drop = $false
        Start-StrataSavedPreset $cold $plan
        $fixturePreset = Get-StrataFlashPresetPath
        $bad = Get-Content -LiteralPath $fixturePreset -Raw | ConvertFrom-Json
        $bad.extra.'--ram-keep-gib' = '0'
        $bad | ConvertTo-Json | Set-Content -LiteralPath $fixturePreset
        if (Test-StrataFlashMemory 30 9) { throw 'A correct running engine must not hide an incorrect saved reserve.' }
        Write-FlashFixture $saved.extra
        $bad = Get-Content -LiteralPath $runFile -Raw | ConvertFrom-Json
        $bad.args += @('--resident-budget-gib','36')
        $bad | ConvertTo-Json | Set-Content -LiteralPath $runFile
        if (Test-StrataFlashMemory 30 9) { throw 'Duplicate budgets must not pass validation.' }
        Write-Host 'PASS: SC117 memory tiers, safe legacy upgrade, repeat startup, dropped arguments and custom settings.'
        $state.online=$false; $state.wrong=$true
        $failed=$false
        try { Install-StrataAbliterated $launch $stage $largeProfile $dataRoot $customModels } catch { $failed=$_.Exception.Message -like '*verified baked weights*' }
        if (-not $failed) { throw 'A stock backend using the same alias must not pass readiness.' }
        Write-Host 'PASS: clean SC117 deployment, custom paths, multi-GPU settings, repeat install and wrong-weight detection.'
    }
    $env:LOCALAPPDATA = $originalLocal
    $env:STRATA_LAUNCH_PRESET_DIR = $originalPresets
    $env:STRATA_RUNTIME_DIR = $physical
    $token = 'a' * 64
    $name = 'launch-codex-iq3_s-128k-' + ('b' * 32) + '.ready.json'
    $alias = Join-Path ([Environment]::GetFolderPath('UserProfile')) ('AppData\Local\Strata\runtime\' + $name)
    $marker = Join-Path $physical ('launch-codex-iq3_s-128k-' + $token + '.child.json')
    @{profile='launch-codex-iq3_s-128k';token=$token} | ConvertTo-Json | Set-Content (Join-Path $physical 'launch-codex-iq3_s-128k.json') -Encoding UTF8
    @{host_token=$token;phase='owned';pid=12345;ready=$alias} | ConvertTo-Json | Set-Content $marker -Encoding UTF8
    @{pid=12345;model_id='qwen3.8-flash-next-iq3_s'} | ConvertTo-Json | Set-Content (Join-Path $physical $name) -Encoding UTF8
    Repair-StrataRuntimeAlias $testRoot
    $result = Get-Content -Raw $marker | ConvertFrom-Json
    if ($result.ready -ne (Join-Path $physical $name)) { throw 'Alias was not normalized.' }
    $backup = Get-Content -Raw ($marker + '.ollamaforge.bak') | ConvertFrom-Json
    if ($backup.ready -ne $alias) { throw 'Original owner marker was not preserved.' }
    $before = Get-Content -Raw $marker
    Repair-StrataRuntimeAlias $testRoot
    if ((Get-Content -Raw $marker) -ne $before) { throw 'Repeated repair must be a no-op.' }
    $result.ready = $alias
    $result.pid = 99999
    $result | ConvertTo-Json | Set-Content $marker -Encoding UTF8
    Repair-StrataRuntimeAlias $testRoot
    if ((Get-Content -Raw $marker | ConvertFrom-Json).ready -ne $alias) { throw 'Mismatched ready file must not be adopted.' }
    $unicodeUser = Join-Path $testRoot ('User '+[char]0x7528+[char]0x6237)
    $unicodeAlias = Join-Path $unicodeUser ('AppData\Local\Strata\runtime\' + $name)
    $result.ready = $unicodeAlias
    $result.pid = 12345
    [IO.File]::WriteAllText($marker, ($result | ConvertTo-Json -Compress), (New-Object Text.UTF8Encoding $false))
    Repair-StrataRuntimeAlias -PackageCache $testRoot -UserProfile $unicodeUser
    if ((Get-Content -Raw -Encoding UTF8 $marker | ConvertFrom-Json).ready -ne (Join-Path $physical $name)) { throw 'UTF-8 owner records with Unicode user names must be recovered.' }
    Write-Host 'PASS: UTF-8 JSON without BOM and Unicode user profiles under Windows PowerShell 5.1.'
    Write-Host 'PASS: Store/desktop runtime alias recovery, backup, idempotence and mismatched-child refusal.'
} finally {
    $env:STRATA_RUNTIME_DIR = $originalRuntime
    $env:LOCALAPPDATA = $originalLocal
    $env:STRATA_LAUNCH_PRESET_DIR = $originalPresets
    $env:OLLAMAFORGE_RESTART_FIXTURE = $originalFixture
    # The generated absolute fixture directory is the sole recursive cleanup target.
    $resolved = [IO.Path]::GetFullPath($testRoot)
    $tempRoot = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\') + '\'
    if (-not $resolved.StartsWith($tempRoot, [StringComparison]::OrdinalIgnoreCase) -or
        [IO.Path]::GetFileName($resolved) -notlike 'of-runtime-*') { throw 'Unexpected fixture cleanup path.' }
    Remove-Item -LiteralPath $resolved -Recurse -Force
}
