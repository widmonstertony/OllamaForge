function Get-StrataFlashTuning($Hardware) {
    $tuning = [ordered]@{
        'resident-budget-gib' = $Hardware.ResidentBudgetGiB
        'ram-keep-gib' = $Hardware.RamKeepGiB
        'vram-reserve-mib' = $Hardware.VramReserveMiB
        'conversation-cache-mib' = $Hardware.ConversationCacheMiB
        'conversation-cache-slots' = $Hardware.ConversationCacheSlots
        'conversation-cache-min-tokens' = 1024
        'idle-unload' = Get-StrataIdleSeconds
    }
    if ($Hardware.GpuName -match 'RTX 4090 Laptop GPU' -and $Hardware.CpuName -match 'i9-13950HX' -and
        $Hardware.RamGiB -le 65) { $tuning['pcie-frac'] = 0 }
    return $tuning
}

function Test-StrataFlashTuning($Settings, $Tuning) {
    if ($Settings.extra.'--prefill' -and $Settings.extra.'--prefill' -ne 'auto') { return $false }
    foreach ($entry in $Tuning.GetEnumerator()) {
        $flag = '--' + $entry.Key
        $value = 0.0
        if (-not [double]::TryParse([string]$Settings.extra.$flag, [Globalization.NumberStyles]::Float,
            [Globalization.CultureInfo]::InvariantCulture, [ref]$value) -or $value -ne $entry.Value) { return $false }
    }
    return $true
}

# Only upgrade the old OllamaForge SC117 defaults on cold start. Let Strata
# merge the changed flags so paths, device selection and other options survive.
function Get-StrataFlashUpgrade($Plan) {
    $s = $Plan.plan.settings
    $e = $s.extra
    if (-not $Plan.plan.model.own_files -or $s.model -ne 'IQ3_S' -or $s.context -ne 131072 -or
        $s.port -ne 8080 -or $s.kv -ne 'q4_0' -or $s.mtp -ne 'off' -or $s.drafting -ne 'off' -or
        [IO.Path]::GetFileName($s.model_path) -ne 'Qwen3.8-Flash-Next-GSQ-RCO-abliterated-IQ3_S-00001-of-00002.gguf' -or
        $e.STRATA_PIN_BY_NEED -ne '1' -or $e.STRATA_IQ3S_MT1 -ne '1' -or $e.'--adapt-async' -ne '1' -or
        $e.'--conversation-cache-min-tokens' -ne '1024' -or $e.'--ram-keep-gib' -or
        $e.'--vram-reserve-mib' -notin @('1280','2048')) { return }
    $single = $e.'--conversation-cache-slots' -eq '1' -and $e.'--conversation-cache-mib' -eq '2048'
    $dual = $e.'--conversation-cache-slots' -eq '2' -and $e.'--conversation-cache-mib' -eq '2560'
    if (!$single -and !$dual) { return }
    $oldLaptop = $e.'--resident-budget-gib' -eq '36' -and $e.'--prefill' -eq '8192' -and $e.'--pcie-frac' -eq '0'
    if ($oldLaptop -and !$dual) { return }
    if (!$oldLaptop -and $e.'--prefill' -and $e.'--prefill' -ne 'auto') { return }
    $hardware = Read-StrataHardwareProfile
    if ($null -ne $s.gpus -and (@($s.gpus).Count -ne 1 -or $s.gpus[0] -ne $hardware.GpuIndex)) { return }
    $oldBudget = [int][math]::Min(48, [math]::Floor($hardware.RamGiB - 23))
    $previous = [int][math]::Min(48, [math]::Max(28, [math]::Floor($hardware.RamGiB - 37)))
    $previousDefault = $e.'--resident-budget-gib' -eq [string]$previous -and $single -eq ($previous -lt 48) -and
        $e.'--vram-reserve-mib' -eq '2048'
    if (!$oldLaptop -and !$previousDefault -and !($dual -and $e.'--resident-budget-gib' -eq [string]$oldBudget)) { return }
    $tuning = Get-StrataFlashTuning $hardware
    if ($e.'--pcie-frac' -and $e.'--pcie-frac' -ne '0') { return }
    if ($oldLaptop) { $tuning['prefill'] = 'auto' }
    foreach ($entry in $tuning.GetEnumerator()) {
        $flag = '--' + $entry.Key
        if ($e.$flag -ne [string]$entry.Value) { '--set'; "$($entry.Key)=$($entry.Value)" }
    }
}

function Start-StrataSavedPreset($Terminal, $Plan) {
    Assert-OllamaForgeStrataPlanReady $Plan
    $preset = 'Codex IQ3_S 128K'
    $upgrade = @(Get-StrataFlashUpgrade $Plan)
    $settings = $Plan.plan.settings
    $seconds = Get-StrataIdleSeconds
    $idle = "idle-unload=$seconds"
    if ($settings.model -eq 'IQ3_S' -and $settings.port -eq 8080 -and $settings.context -eq 131072 -and
        $settings.extra.'--idle-unload' -ne [string]$seconds -and $upgrade -notcontains $idle) {
        $upgrade += @('--set',$idle)
    }
    if ($upgrade.Count) {
        $upgrade += @('--save-preset',$preset)
        $preview = (& $Terminal launch --preset $preset @upgrade --plan --no-tui --output json | Out-String) | ConvertFrom-Json
        if ($LASTEXITCODE -or $preview.plan.settings.model_path -ne $Plan.plan.settings.model_path -or
            $preview.plan.settings.context -ne 131072) {
            throw 'Strata could not validate the preset upgrade for the saved weights.'
        }
        Assert-OllamaForgeStrataPlanReady $preview
        for ($i = 0; $i -lt $upgrade.Count - 2; $i += 2) {
            $key, $value = $upgrade[$i+1] -split '=', 2
            $flag = '--' + $key
            if ($preview.plan.settings.extra.$flag -ne $value) { throw "Strata ignored $flag in the upgrade plan." }
        }
        Write-Host 'Updating the saved Strata IQ3_S settings for this computer.'
    }
    $launch = @('launch','--preset',$preset) + $upgrade
    if ($launch -notcontains $idle) { $launch += @('--set',$idle) }
    Invoke-StrataStandbyLaunch $Terminal ($launch + @('--yes','--no-tui'))
    if ($LASTEXITCODE -ne 0) { throw "Strata startup failed: $LASTEXITCODE" }
    if ($upgrade.Count) { $settings = $preview.plan.settings }
    if ($settings.model -eq 'IQ3_S' -and $settings.port -eq 8080) {
        Assert-StrataFlashMemory $settings.extra.'--resident-budget-gib' $settings.extra.'--ram-keep-gib'
    }
}

# Install the baked SC117 checkpoint under the stable API model ID used by clients.
function Install-StrataAbliterated($Terminal, $Node, $Hardware, [string]$DataDirectory, [string]$ModelDirectory) {
    $preset = 'Codex IQ3_S 128K'
    $model = 'qwen3.8-flash-next-iq3_s'
    $endpoint = 'http://127.0.0.1:8080'
    $homeDir = Join-Path $DataDirectory 'models\SC117-Qwen3.8-Flash-Next-GSQ-RCO-abliterated'
    $ModelDirectory = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($ModelDirectory)
    $first = Join-Path $ModelDirectory 'Qwen3.8-Flash-Next-GSQ-RCO-abliterated-IQ3_S-00001-of-00002.gguf'
    $propsUri = "$endpoint/props?model=$model&autoload=false"
    $taskName = 'OllamaForgeStrataStartup'
    $task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
    if ($task -and -not (Test-OllamaForgeBackgroundTask $task (Join-Path (Split-Path -Parent $PSScriptRoot) 'Start-StrataBackground.ps1'))) {
        throw 'The existing Strata startup task belongs to another checkout.'
    }
    $lock = New-Object Threading.Mutex($false, 'Local\OllamaForgeInstallSC117')
    $held = $false
    $resume = $false
    $stopped = $false
    try {
        try { $held = $lock.WaitOne(0) } catch [Threading.AbandonedMutexException] { $held = $true }
        if (-not $held) { throw 'Another SC117 deployment is in progress.' }
        & $Node (Join-Path (Split-Path -Parent $PSScriptRoot) 'src\strata\strata-abliterated.mjs') $ModelDirectory
        if ($LASTEXITCODE) { throw 'SC117 shard verification failed.' }

        # Upstream setup looks for packs/iq3_s across installs. Give this revision
        # its own first-choice pack so the stock GGUF offsets cannot be reused.
        $runtime = Join-Path $homeDir 'runtime-90a3350c'
        $pack = Join-Path $runtime 'packs\iq3_s'
        New-Item -ItemType Directory -Path $pack -Force | Out-Null
        $manifest = Join-Path $pack 'conversions.json'
        if (Test-Path -LiteralPath (Join-Path $pack 'native_experts.txt')) {
            $sources = @((Get-Content -Raw -Encoding UTF8 -LiteralPath $manifest | ConvertFrom-Json).source_shards)
            $weights = @(Get-ChildItem -LiteralPath $ModelDirectory -Filter '*.gguf' -File | Sort-Object Name)
            if ($sources.Count -ne 2) { throw "Unexpected pack in $pack" }
            for ($i = 0; $i -lt 2; $i++) {
                if ($sources[$i].name -ne $weights[$i].Name -or $sources[$i].size -ne $weights[$i].Length) { throw "Pack source mismatch in $pack" }
            }
        }
        $tuning = Get-StrataFlashTuning $Hardware
        $launch = @('launch','--family','qwen','--model','iq3_s','--model-path',$first,'--data-dir',$runtime,
            '--context','128k','--kv','q4_0','--mtp','off','--drafting','off','--vision','cpu','--parallel','1',
            '--access','local','--port','8080','--gpu',[string]$Hardware.GpuIndex,
            '--set','adapt-async=1','--set','STRATA_PIN_BY_NEED=1','--set','STRATA_IQ3S_MT1=1',
            '--save-preset',$preset,'--yes','--no-tui')
        $health = $null
        try { $health = Invoke-RestMethod "$endpoint/health" -TimeoutSec 3 } catch { }
        if ($health) {
            $metrics = Invoke-RestMethod "$endpoint/metrics" -TimeoutSec 5
            $props = Invoke-RestMethod $propsUri -TimeoutSec 10
            $savedJson = & $Terminal launch --preset $preset --plan --no-tui --output json
            if ($LASTEXITCODE) { throw 'Port 8080 is occupied and this checkout has no matching saved preset.' }
            $savedPlan = ($savedJson | Out-String) | ConvertFrom-Json
            $s = $savedPlan.plan.settings
            # Keep a larger reserve on the same GPU, never the old 1280 MiB.
            if ($props.model_path -eq $first -and ($s.gpus -contains $Hardware.GpuIndex -or
                ($null -eq $s.gpus -and $Hardware.GpuIndex -eq 0)) -and $s.extra.'--vram-reserve-mib' -match '^\d+$') {
                $tuning['vram-reserve-mib'] = [math]::Max([int]$Hardware.VramReserveMiB, [int]$s.extra.'--vram-reserve-mib')
            }
            $tuningMatches = Test-StrataFlashTuning $s $tuning
            if ($tuningMatches -and (Test-StrataFlashMemory $Hardware.ResidentBudgetGiB $Hardware.RamKeepGiB) -and
                $health.service -eq 'strata' -and $health.model -eq $model -and $props.model_path -eq $first -and
                $metrics.engine.context -eq 131072 -and $metrics.engine.kv -eq 'q4_0' -and $metrics.engine.drafting -eq 'off' -and
                $metrics.engine.cvec -in @($null,0,'off','none') -and $s.model_path -eq $first -and
                $s.context -eq 131072 -and $s.kv -eq 'q4_0' -and $s.mtp -eq 'off' -and $s.drafting -eq 'off' -and
                -not $s.extra.'--control-vector-scaled' -and -not $s.extra.'--control-vector') {
                Assert-OllamaForgeStrataPlanReady $savedPlan
                Write-Host 'Verified SC117 128K is already serving from the saved preset.'
                return
            }
            Assert-OllamaForgeStrataRestart $health $metrics
            $inventory = ((& $Terminal models list --output json) | Out-String) | ConvertFrom-Json
            $oldConfig = @($inventory.models | Where-Object { [IO.Path]::GetFileName($_.source_config) -eq 'strata-iq3_s.json' })[0]
            if (-not $oldConfig) { throw 'Cannot locate the installed IQ3_S configuration for rollback.' }
            $baseFile = Join-Path $inventory.install_dir 'strata-iq3_s.json'
            $baseBytes = [IO.File]::ReadAllBytes($oldConfig.source_config)
            $presetFile = Get-StrataFlashPresetPath
            $presetBytes = [IO.File]::ReadAllBytes($presetFile)
        }
        foreach ($entry in $tuning.GetEnumerator()) { $launch += @('--set', "$($entry.Key)=$($entry.Value)") }
        $plan = ((& $Terminal @launch --plan --output json) | Out-String) | ConvertFrom-Json
        if ($LASTEXITCODE -or -not $plan.ok -or $plan.plan.settings.model_path -ne $first -or -not $plan.plan.model.own_files -or
            -not (Test-StrataFlashTuning $plan.plan.settings $tuning)) {
            throw 'Installed Strata Terminal cannot plan this local GGUF deployment.'
        }
        if ($task -and $task.State -eq 'Running') { Stop-ScheduledTask -TaskName $taskName; $resume = $true }
        if ($health) {
            Assert-OllamaForgeStrataRestart (Invoke-RestMethod "$endpoint/health") (Invoke-RestMethod "$endpoint/metrics")
            # Stop only the named launch. --restart may also replace other profiles sharing this port.
            & $Terminal launch --stop --preset $preset --yes --no-tui
            if ($LASTEXITCODE) { throw 'Could not stop the existing Strata preset.' }
            $stopped = $true
        }
        Invoke-StrataStandbyLaunch $Terminal $launch
        if ($LASTEXITCODE) { throw 'Strata could not deploy the selected SC117 files.' }
        Assert-StrataFlashMemory $Hardware.ResidentBudgetGiB $Hardware.RamKeepGiB
        $props = Invoke-RestMethod $propsUri -TimeoutSec 15
        $engine = (Invoke-RestMethod "$endpoint/metrics" -TimeoutSec 10).engine
        if ($props.model_path -ne $first -or $engine.model -ne $model -or $engine.context -ne 131072 -or
            $engine.kv -ne 'q4_0' -or $engine.drafting -ne 'off' -or $engine.cvec -notin @($null,0,'off','none')) {
            throw 'Strata did not serve the verified baked weights with the requested 128K settings.'
        }
    } catch {
        if ($stopped) {
            & $Terminal launch --stop --preset $preset --yes --no-tui | Out-Host
            [IO.File]::WriteAllBytes($baseFile,$baseBytes)
            [IO.File]::WriteAllBytes($presetFile,$presetBytes)
            Invoke-StrataStandbyLaunch $Terminal @('launch','--preset',$preset,'--yes','--no-tui') | Out-Host
            if ($LASTEXITCODE) { Write-Warning 'Previous configuration restored; its runtime did not become ready.' }
        }
        throw
    } finally {
        try { if ($resume) { Start-ScheduledTask -TaskName $taskName } }
        finally { if ($held) { $lock.ReleaseMutex() }; $lock.Dispose() }
    }
}
