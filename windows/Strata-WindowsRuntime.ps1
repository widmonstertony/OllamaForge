function Update-OllamaForgeShortcut([string]$Path, [switch]$Deleted) {
    if (-not ('OllamaForge.ShellShortcuts' -as [type])) {
        Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
namespace OllamaForge {
    public static class ShellShortcuts {
        [DllImport("shell32.dll", CharSet=CharSet.Unicode)]
        public static extern void SHChangeNotify(uint change, uint flags, string item1, IntPtr item2);
    }
}
'@
    }
    # Notify the desktop shell about both installed and removed links. A file
    # deletion without a shell event can leave an obsolete desktop icon visible.
    if ($Deleted) {
        [OllamaForge.ShellShortcuts]::SHChangeNotify(0x00000004, 0x1005, $Path, [IntPtr]::Zero)
        [OllamaForge.ShellShortcuts]::SHChangeNotify(0x00001000, 0x1005, [IO.Path]::GetDirectoryName($Path), [IntPtr]::Zero)
    } else {
        [OllamaForge.ShellShortcuts]::SHChangeNotify(0x00000002, 0x1005, $Path, [IntPtr]::Zero)
        [OllamaForge.ShellShortcuts]::SHChangeNotify(0x00002000, 0x1005, $Path, [IntPtr]::Zero)
    }
}

function Get-OllamaForgeBackgroundAction([string]$Runner, [string]$StateDirectory = (Join-Path $env:LOCALAPPDATA 'OllamaForge')) {
    $source = Join-Path $PSScriptRoot 'Strata-BackgroundHost.cs'
    $sha = [Security.Cryptography.SHA256]::Create()
    try { $hash = [BitConverter]::ToString($sha.ComputeHash([IO.File]::ReadAllBytes($source))).Replace('-','').ToLowerInvariant() }
    finally { $sha.Dispose() }
    $directory = Join-Path $StateDirectory ('background-host\' + $hash.Substring(0,16))
    $executable = Join-Path $directory 'OllamaForge.BackgroundHost.exe'
    if (-not (Test-Path -LiteralPath $executable)) {
        New-Item -ItemType Directory -Path $directory -Force | Out-Null
        # Windows PowerShell 5.1 compiles with the installed .NET Framework;
        # no download, administrator access, or prebuilt repository binary.
        $mutex = New-Object Threading.Mutex($false, ('Local\OllamaForgeBackground-' + $hash))
        $locked = $false
        $temporary = Join-Path $directory ([guid]::NewGuid().ToString('N').Substring(0,12) + '.exe')
        try {
            $locked = $mutex.WaitOne(30000)
            if (-not $locked) { throw 'Timed out building the background host.' }
            if (-not (Test-Path -LiteralPath $executable)) {
                Add-Type -TypeDefinition (Get-Content -LiteralPath $source -Raw) -OutputAssembly $temporary -OutputType WindowsApplication
                Move-Item -LiteralPath $temporary -Destination $executable
            }
        } finally {
            if (Test-Path -LiteralPath $temporary) { Remove-Item -LiteralPath $temporary -Force }
            if ($locked) { $mutex.ReleaseMutex() }
            $mutex.Dispose()
        }
    }
    return [pscustomobject]@{Execute=$executable;Arguments=('"' + $Runner + '"')}
}

function Test-OllamaForgeBackgroundTask($Task, [string]$Runner, $Action) {
    if (-not $Task) { return $false }
    $powershell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $legacyArguments = '-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "' + $Runner + '"'
    # Accept only this checkout's exact script path, including on host upgrades.
    $hostRoot = (Join-Path $env:LOCALAPPDATA 'OllamaForge\background-host').TrimEnd('\') + '\'
    foreach ($entry in $Task.Actions) {
        if ($entry.Execute -eq $powershell -and $entry.Arguments -eq $legacyArguments) { return $true }
        if ($entry.Arguments -eq ('"' + $Runner + '"') -and
            (($Action -and $entry.Execute -eq $Action.Execute) -or
             ($entry.Execute.StartsWith($hostRoot, [StringComparison]::OrdinalIgnoreCase) -and
              [IO.Path]::GetFileName($entry.Execute) -eq 'OllamaForge.BackgroundHost.exe'))) { return $true }
    }
    return $false
}

function Test-OllamaForgeNodeVersion([version]$Version) {
    return (($Version -ge [version]'24.22.3' -and $Version.Major -eq 24) -or
        ($Version -ge [version]'26.13.1' -and $Version.Major -eq 26))
}

function Resolve-OllamaForgeNode {
    $candidates = @()
    if ($env:ProgramFiles) { $candidates += Join-Path $env:ProgramFiles 'nodejs\node.exe' }
    if ($env:LOCALAPPDATA) { $candidates += Join-Path $env:LOCALAPPDATA 'Programs\nodejs\node.exe' }
    $command = Get-Command node -ErrorAction SilentlyContinue
    if ($command) { $candidates += $command.Source }
    foreach ($candidate in ($candidates | Select-Object -Unique)) {
        if (Test-Path -LiteralPath $candidate) {
            try {
                $version = & $candidate -p 'process.versions.node'
                if ($LASTEXITCODE -eq 0 -and (Test-OllamaForgeNodeVersion ([version]$version))) { return $candidate }
            } catch { }
        }
    }
    throw 'Install supported Node.js: 24.22.3+ (24.x) or 26.13.1+ (26.x), then retry.'
}

function Resolve-OllamaForgeOllama {
    $command = Get-Command ollama -ErrorAction SilentlyContinue
    if ($command) { return $command.Source }
    foreach ($candidate in @(
        (Join-Path $env:LOCALAPPDATA 'Programs\Ollama\ollama.exe'),
        (Join-Path $env:LOCALAPPDATA 'Microsoft\WinGet\Links\ollama.exe'),
        (Join-Path $env:ProgramFiles 'Ollama\ollama.exe')
    )) {
        if (Test-Path -LiteralPath $candidate) { return $candidate }
    }
    throw 'Install Ollama with ollama launch chatgpt support, then retry.'
}

function Start-OllamaForgeGateway([string]$Ollama, [string]$StateDirectory) {
    try { $ready = Invoke-RestMethod 'http://127.0.0.1:11434/api/version' -TimeoutSec 2 } catch { $ready = $null }
    if (-not $ready.version) {
        Start-Process -FilePath $Ollama -ArgumentList 'serve' -WindowStyle Hidden `
            -RedirectStandardOutput (Join-Path $StateDirectory 'ollama-serve.stdout.log') `
            -RedirectStandardError (Join-Path $StateDirectory 'ollama-serve.stderr.log') | Out-Null
        $deadline = (Get-Date).AddSeconds(45)
        do {
            Start-Sleep -Milliseconds 500
            try { $ready = Invoke-RestMethod 'http://127.0.0.1:11434/api/version' -TimeoutSec 2 } catch { $ready = $null }
        } while (-not $ready.version -and (Get-Date) -lt $deadline)
        if (-not $ready.version) { throw 'Ollama did not start. Check the OllamaForge logs.' }
    }
    try { $gateway = Invoke-RestMethod 'http://127.0.0.1:11434/api/codex/_health' -TimeoutSec 3 } catch { $gateway = $null }
    if (-not $gateway.ok) { throw 'This Ollama release has no Codex gateway. Update Ollama to a release supporting ollama launch chatgpt, then retry.' }
}

function Get-StrataTerminalPath([string[]]$Roots) {
    foreach ($root in $Roots) {
        if (-not (Test-Path -LiteralPath $root)) { continue }
        $versions = @(Get-ChildItem -LiteralPath $root -Directory | Where-Object { $_.Name -match '^\d+(\.\d+){1,3}$' } |
            Sort-Object { [version]$_.Name } -Descending)
        foreach ($folder in (@($versions | ForEach-Object { $_.FullName }) + @(Join-Path $root 'current'))) {
            foreach ($entry in @('strata-direct.ps1','strata.ps1','strata.cmd')) {
                $candidate = Join-Path $folder ('bin\' + $entry)
                if (Test-Path -LiteralPath $candidate -PathType Leaf) { return $candidate }
            }
        }
    }
    return $null
}

function Initialize-OllamaForgeStrata([switch]$SkipRuntimeRepair) {
    $packageCache = Join-Path ([Environment]::GetFolderPath('UserProfile')) 'AppData\Local\Packages\OpenAI.Codex_2p2nqsd0c76g0\LocalCache'
    if ($env:STRATA_TERMINAL_PATH) {
        if (-not (Test-Path -LiteralPath $env:STRATA_TERMINAL_PATH)) { throw 'STRATA_TERMINAL_PATH does not exist.' }
        $launcher = $env:STRATA_TERMINAL_PATH
    } else {
        $launcher = Get-StrataTerminalPath -Roots @(
            (Join-Path $packageCache 'Local\Strata\terminal'),
            (Join-Path $env:LOCALAPPDATA 'Strata\terminal')
        )
        if (-not $launcher) {
            $command = Get-Command strata -ErrorAction SilentlyContinue
            if ($command) { $launcher = $command.Source }
        }
    }
    if (-not $launcher) { return $null }
    if ($launcher.StartsWith($packageCache, [StringComparison]::OrdinalIgnoreCase)) {
        $presetCache = Join-Path $packageCache 'Roaming\Strata\launch-presets'
        if (-not $env:STRATA_PROFILE_DIR -and (Test-Path -LiteralPath (Join-Path $presetCache 'codex-iq3_s-128k.json'))) {
            $env:STRATA_PROFILE_DIR = Join-Path $packageCache 'Roaming\Strata\profiles'
            if (-not $env:STRATA_LAUNCH_PRESET_DIR) { $env:STRATA_LAUNCH_PRESET_DIR = $presetCache }
        }
        foreach ($pair in @(@('STRATA_COMPONENTS_DIR','Local\Strata\components'), @('STRATA_RUNTIME_DIR','Local\Strata\runtime'))) {
            $candidate = Join-Path $packageCache $pair[1]
            if (-not [Environment]::GetEnvironmentVariable($pair[0]) -and (Test-Path -LiteralPath $candidate)) {
                [Environment]::SetEnvironmentVariable($pair[0], $candidate, 'Process')
            }
        }
    }
    if (-not $SkipRuntimeRepair) {
        . (Join-Path $PSScriptRoot 'Repair-StrataRuntimeAlias.ps1')
        Repair-StrataRuntimeAlias $packageCache | Out-Host
    }
    return $launcher
}

# Shared across new deployments and cold starts of existing Windows presets.
function Get-StrataIdleSeconds { return 300 }

function Get-StrataFlashPresetPath {
    $dir = $env:STRATA_LAUNCH_PRESET_DIR
    if (!$dir) {
        $configDir = if ($env:STRATA_PROFILE_DIR) { Split-Path $env:STRATA_PROFILE_DIR } else { Join-Path $env:APPDATA 'Strata' }
        $dir = Join-Path $configDir 'launch-presets'
    }
    Join-Path $dir 'codex-iq3_s-128k.json'
}

# A successful plan can still lose flags when Terminal builds its run config.
# Check both persistence and the argument vector used on each lazy reload.
function Test-StrataFlashMemory($Budget, $Keep) {
    $path = Join-Path $env:LOCALAPPDATA 'Strata\launch\codex-iq3_s-128k.json'
    try {
        $live = Get-Content -LiteralPath $path -Raw -Encoding UTF8 -ErrorAction Stop | ConvertFrom-Json -ErrorAction Stop
        $saved = Get-Content -LiteralPath (Get-StrataFlashPresetPath) -Raw -Encoding UTF8 -ErrorAction Stop | ConvertFrom-Json -ErrorAction Stop
    } catch { return $false }
    if ($live.model_name -ne 'qwen3.8-flash-next-iq3_s' -or $live.port -ne 8080 -or !$live.args) { return $false }
    $expected = @{'--resident-budget-gib'=$Budget; '--ram-keep-gib'=$Keep}
    foreach ($flag in $expected.Keys) {
        $value = [string]$expected[$flag]
        if (!$value) { continue }
        $i = [array]::IndexOf($live.args, $flag)
        if ($i -lt 0 -or $i -ne [array]::LastIndexOf($live.args, $flag) -or
            [string]$live.args[$i+1] -ne $value -or [string]$saved.extra.$flag -ne $value) { return $false }
    }
    return $true
}

function Assert-StrataFlashMemory($Budget, $Keep) {
    if (($Budget -or $Keep) -and !(Test-StrataFlashMemory $Budget $Keep)) {
        throw "Strata memory settings missing from saved preset or engine arguments (resident-budget-gib=$Budget, ram-keep-gib=$Keep). Check the Terminal and engine versions."
    }
}

function Invoke-StrataStandbyLaunch($Terminal, [object[]]$LaunchArgs) {
    # Only the official bundled Terminal has a private Python and known layout.
    # Other launchers keep Strata's own idle timer without the sampler change.
    $pythonEnvironment = @($env:STRATA_PYTHON, $env:PYTHONNOUSERSITE, $env:PYTHONHOME, $env:PYTHONPATH)
    try {
        if ($Terminal -is [string] -and (Split-Path $Terminal -Leaf) -eq 'strata-direct.ps1' -and !$env:STRATA_PYTHON) {
            $root = Split-Path (Split-Path $Terminal)
            $python = Join-Path $root 'python\python.exe'
            $cache = Join-Path (Split-Path -Parent $PSScriptRoot) '.runtime\strata-standby'
            if (Test-Path -LiteralPath $python) {
                $id = & $python -I (Join-Path $PSScriptRoot 'strata-standby.py') $root $cache
                if (!$LASTEXITCODE -and $id -match '^[0-9a-f]{20}$') {
                    $Terminal = Join-Path $cache "$id\bin\strata-direct.ps1"
                    $env:STRATA_PYTHON = $python
                    $env:PYTHONNOUSERSITE = '1'
                    $env:PYTHONHOME = $env:PYTHONPATH = $null
                } else { Write-Warning 'Strata sampler unchanged. Using native idle unload only.' }
            }
        }
        & $Terminal @LaunchArgs
    } finally {
        $env:STRATA_PYTHON, $env:PYTHONNOUSERSITE, $env:PYTHONHOME, $env:PYTHONPATH = $pythonEnvironment
    }
}

function Assert-OllamaForgeStrataPlanReady($Plan) {
    if (-not $Plan.ok -or $null -eq $Plan.plan.download -or $Plan.plan.download.gb -gt 0 -or
        @($Plan.plan.download.parts).Count -gt 0 -or $Plan.plan.download.engine_missing -or -not $Plan.plan.download.engine_usable) {
        throw 'Saved Strata runtime has missing components or model files. Start/restart never downloads; run npm run download:strata explicitly.'
    }
}

function Assert-OllamaForgeStrataRestart($Health, $Metrics, [switch]$Force) {
    if ($Health) {
        if ($Health.service -ne 'strata' -or ($Health.model -and $Health.model -ne 'qwen3.8-flash-next-iq3_s') -or
            ($Health.max_context -and $Health.max_context -ne 131072)) {
            throw 'Port 8080 does not report the expected Strata IQ3_S 128K preset. Refusing to replace another runtime.'
        }
        if (-not $Force) {
            $safeState = $Metrics.live -and ($Metrics.live.state -eq 'unloaded' -or ($Health.loaded -and $Metrics.live.state -eq 'idle'))
            if (-not $safeState -or $Metrics.live.queued -gt 0) {
                throw 'Strata is loading, busy, or its request state cannot be checked. Stop the local task first, or explicitly use npm run restart:strata -- -Force.'
            }
        }
    }
}

function Get-StrataHardwareProfile([double]$RamGiB, [object[]]$Gpus, [string]$Architecture = 'AMD64', [string]$CpuName = '') {
    if ($Architecture -notin @('AMD64','x64')) { throw 'This optional Strata installer requires Windows x64. Use npm run setup for other supported Ollama desktop systems.' }
    if ($RamGiB -lt 60) { throw 'The IQ3_S 125B preset requires a 64GB-class RAM system. Use npm run setup with a smaller installed Ollama model on this PC.' }
    $gpu = $Gpus | Where-Object { $_.MemoryMiB -ge 11264 } | Sort-Object MemoryMiB -Descending | Select-Object -First 1
    if (-not $gpu) { throw 'The IQ3_S 128K preset requires a supported NVIDIA GPU with at least 12GB VRAM. Use npm run setup for other GPUs.' }
    # The expert pool is only part of the engine's commit. Leave space for
    # long prompts, CUDA allocations, Windows and the browser on 64 GB hosts.
    # 64 GB systems usually expose a little under 64 GiB. On 16 GB-class
    # GPUs and up, 30 GiB reduced file reads while 32 left too little RAM.
    $floor = if ($RamGiB -ge 63 -and $gpu.MemoryMiB -ge 15360) { 30 } else { 28 }
    $budget = [int][math]::Min(48, [math]::Max($floor, [math]::Floor($RamGiB - 37)))
    return [pscustomobject]@{
        RamGiB = $RamGiB
        GpuIndex = [int]$gpu.Index
        GpuName = [string]$gpu.Name
        CpuName = $CpuName
        VramMiB = [int]$gpu.MemoryMiB
        ResidentBudgetGiB = $budget
        RamKeepGiB = 9
        VramReserveMiB = 2048
        ConversationCacheMiB = if ($budget -lt 48) { 2048 } else { 2560 }
        ConversationCacheSlots = if ($budget -lt 48) { 1 } else { 2 }
    }
}

function Read-OllamaForgeNvidiaGpus {
    $smi = Get-Command nvidia-smi -ErrorAction SilentlyContinue
    if (-not $smi) { throw 'NVIDIA driver/nvidia-smi is missing. This Strata preset requires NVIDIA.' }
    $lines = & $smi.Source --query-gpu=index,name,memory.total,uuid --format=csv,noheader,nounits
    if ($LASTEXITCODE -ne 0) { throw 'Cannot query NVIDIA GPUs. Check the NVIDIA driver before installing Strata.' }
    $lines | ConvertFrom-Csv -Header Index,Name,MemoryMiB,Uuid | ForEach-Object {
        [pscustomobject]@{ Index = [int]$_.Index.Trim(); Name = $_.Name.Trim(); MemoryMiB = [int]$_.MemoryMiB.Trim(); Uuid = $_.Uuid.Trim() }
    }
}

function Read-StrataHardwareProfile {
    $ramGiB = (Get-CimInstance Win32_ComputerSystem -ErrorAction Stop).TotalPhysicalMemory / 1GB
    $gpus = @(Read-OllamaForgeNvidiaGpus)
    $cpu = Get-CimInstance Win32_Processor -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty Name
    Get-StrataHardwareProfile -RamGiB $ramGiB -Gpus $gpus -Architecture $env:PROCESSOR_ARCHITECTURE -CpuName $cpu
}

function Get-Qwen4CompactHardwareProfile([object[]]$Gpus, [double]$RamGiB, [Nullable[int]]$GpuIndex) {
    $gpu = $Gpus | Where-Object { $null -eq $GpuIndex -or $_.Index -eq $GpuIndex } |
        Sort-Object -Property @{Expression='MemoryMiB';Descending=$true},Index | Select-Object -First 1
    if (-not $gpu -or $gpu.MemoryMiB -lt 11264) {
        throw 'Qwen4 Compact requires an available NVIDIA GPU with 12 GB of VRAM.'
    }
    $prefill = $null
    if ($gpu.Name -match '\bRTX 4090 Laptop GPU$' -and $gpu.MemoryMiB -ge 15360 -and $RamGiB -ge 60) {
        $prefill = '1024'
    }
    [pscustomobject]@{Gpu=$gpu; PrefillChunk128K=$prefill}
}

function Get-Qwen4CompactPrefill([int]$Context, [string]$DataDirectory, $Hardware) {
    if ($Context -ne 131072) { return }
    $prefillPath = Join-Path $DataDirectory 'prefill-chunk-128k.txt'
    if (Test-Path -LiteralPath $prefillPath -PathType Leaf) {
        $prefill = [IO.File]::ReadAllText($prefillPath).Trim()
        if ($prefill -match '^(512|1024|2048|4096)$') { return $prefill }
        Write-Warning "Ignoring invalid prefill chunk in $prefillPath"
    }
    $Hardware.PrefillChunk128K
}
