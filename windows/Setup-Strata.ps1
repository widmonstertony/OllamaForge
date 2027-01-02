[CmdletBinding()]
param(
    [switch]$Install,
    [switch]$Abliterated,
    [string]$ModelDirectory,
    [switch]$SkipHarness,
    [switch]$RuntimeOnly,
    [switch]$InfrastructureOnly,
    [switch]$EnableStartup,
    [switch]$CheckRuntimePaths,
    [switch]$CheckHardware,
    [string]$DataDirectory
)
$ErrorActionPreference = 'Stop'
if ($RuntimeOnly -and !$InfrastructureOnly) {
    . (Join-Path $PSScriptRoot 'Strata-GameMode.ps1')
    if ((Test-StrataGameLease) -or (Get-RunningGame)) {
        throw 'Local Strata is paused for a game. Cloud Codex remains available.'
    }
}
if (($Abliterated -and -not $Install) -or ($ModelDirectory -and -not $Abliterated)) { throw 'Use -Install -Abliterated for SC117 model deployment.' }
if ($Abliterated) {
    $installReceipt = Join-Path (Split-Path -Parent $PSScriptRoot) '.runtime\strata-sc117-install.json'
    if (-not $DataDirectory -and (Test-Path -LiteralPath $installReceipt)) {
        $last = Get-Content -LiteralPath $installReceipt -Raw -Encoding UTF8 | ConvertFrom-Json
        $DataDirectory = $last.dataDirectory
        if (-not $ModelDirectory) { $ModelDirectory = $last.modelDirectory }
    }
}
if (-not $DataDirectory) { $DataDirectory = Join-Path (Split-Path (Split-Path -Parent $PSScriptRoot) -Parent) 'Strata-data' }
$DataDirectory = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($DataDirectory)
$stateDir = Join-Path $env:LOCALAPPDATA 'OllamaForge'
New-Item -ItemType Directory -Path $stateDir -Force | Out-Null

. (Join-Path $PSScriptRoot 'Strata-WindowsRuntime.ps1')
function Test-Strata {
    try { $h = Invoke-RestMethod 'http://127.0.0.1:8080/health' -TimeoutSec 3; return ($h.service -eq 'strata' -and $h.loaded -and $h.max_context -eq 131072 -and $h.model -eq 'qwen3.8-flash-next-iq3_s') }
    catch { return $false }
}
$node = Resolve-OllamaForgeNode
$hardware = if ($Install -or $CheckHardware) { Read-StrataHardwareProfile } else { $null }
if ($CheckHardware) { $hardware | ConvertTo-Json; return }
if ($Install -and $Abliterated -and -not $CheckRuntimePaths) {
    & (Join-Path $PSScriptRoot 'Initialize-DeepSeekWorkspace.ps1')
}
$ollama = Resolve-OllamaForgeOllama
Start-OllamaForgeGateway -Ollama $ollama -StateDirectory $stateDir
$strata = Initialize-OllamaForgeStrata -SkipRuntimeRepair:$InfrastructureOnly
if (-not $strata -and $Install) {
    $installer = Join-Path $stateDir 'install-strata-terminal.ps1'
    Invoke-WebRequest -UseBasicParsing -Uri 'https://github.com/Niko1221/Strata/releases/latest/download/install.ps1' -OutFile $installer
    # Upstream verifies the Terminal archive SHA-256 and the signed release feed.
    & $installer
    $strata = Initialize-OllamaForgeStrata
}
if ($Install) {
    if (-not $strata) { throw 'Strata Terminal was not installed.' }
    Write-Host ("IQ3_S profile: {0:N1} GiB RAM; {1}; expert RAM budget {2} GiB." -f $hardware.RamGiB, $hardware.GpuName, $hardware.ResidentBudgetGiB)
    if ($Abliterated) {
        . (Join-Path $PSScriptRoot 'Strata-Abliterated.ps1')
        if (-not $ModelDirectory) { $ModelDirectory = Join-Path $DataDirectory 'models\SC117-Qwen3.8-Flash-Next-GSQ-RCO-abliterated\IQ3_S' }
        $ModelDirectory = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($ModelDirectory)
        Install-StrataAbliterated $strata $node $hardware $DataDirectory $ModelDirectory
        New-Item -ItemType Directory -Path (Split-Path $installReceipt) -Force | Out-Null
        $receipt = @{dataDirectory=$DataDirectory; modelDirectory=$ModelDirectory} | ConvertTo-Json
        $tempReceipt = $installReceipt + '.' + [guid]::NewGuid().ToString('N') + '.tmp'
        [IO.File]::WriteAllText($tempReceipt,$receipt)
        Move-Item -Force -LiteralPath $tempReceipt -Destination $installReceipt
    } else {
        Invoke-StrataStandbyLaunch $strata @('launch','--family','qwen','--model','iq3_s','--context','128k',
            '--kv','q4_0','--mtp','off','--drafting','off','--gpu',$hardware.GpuIndex,'--vision','cpu','--parallel',1,
            '--set',"vram-reserve-mib=$($hardware.VramReserveMiB)",'--set',"resident-budget-gib=$($hardware.ResidentBudgetGiB)",
            '--set',"ram-keep-gib=$($hardware.RamKeepGiB)",
            '--set',"idle-unload=$(Get-StrataIdleSeconds)",'--access','local','--port',8080,'--data-dir',$DataDirectory,
            '--save-preset','Codex IQ3_S 128K','--yes','--no-tui')
        if ($LASTEXITCODE -ne 0) { throw "Strata installation failed: $LASTEXITCODE" }
        Assert-StrataFlashMemory $hardware.ResidentBudgetGiB $hardware.RamKeepGiB
    }
} elseif ($RuntimeOnly -and -not $InfrastructureOnly -and -not (Test-Strata)) {
    if (-not $strata) { throw 'Strata is missing. Run npm run download:strata once.' }
    $planText = (& $strata launch --preset 'Codex IQ3_S 128K' --plan --no-tui --output json | Out-String)
    if ($LASTEXITCODE -ne 0) { throw 'Cannot inspect the saved Strata preset before startup.' }
    . (Join-Path $PSScriptRoot 'Strata-Abliterated.ps1')
    Start-StrataSavedPreset $strata ($planText | ConvertFrom-Json)
}
if (-not $InfrastructureOnly -and -not (Test-Strata)) { throw 'Start the Strata Codex IQ3_S 128K preset first, or run npm run download:strata to install it.' }
if ($CheckRuntimePaths) {
    if (-not $strata) { throw 'The desktop context cannot find Strata Terminal.' }
    & $strata launch --preset 'Codex IQ3_S 128K' --plan --no-tui --output json
    if ($LASTEXITCODE -ne 0) { throw 'The desktop context cannot read the IQ3_S preset.' }
}

$bridgeReady = $false
try { $h = Invoke-RestMethod 'http://127.0.0.1:11436/health' -TimeoutSec 2; $bridgeReady = ($h.service -eq 'ollamaforge-strata-bridge' -and $h.model -eq 'qwen3.8-flash-next-iq3_s' -and $h.contextPolicy -eq 'desktop-v1' -and $h.desktopControl -eq 'native-v1') } catch {}
$bridge = Join-Path (Split-Path -Parent $PSScriptRoot) 'src\strata\strata-codex-bridge.mjs'
$taskName = 'OllamaForgeStrataBridge'
$runner = Join-Path (Split-Path -Parent $PSScriptRoot) 'Run-StrataBridge.ps1'
$background = Get-OllamaForgeBackgroundAction $runner -StateDirectory $stateDir
$task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
$legacyNode = $task -and ($task.Actions | Where-Object { $_.Arguments -eq ('"' + $bridge + '"') -and $_.Execute -eq $node })
$ownedTask = Test-OllamaForgeBackgroundTask $task $runner $background
if ($task -and -not $legacyNode -and -not $ownedTask) {
    throw "Scheduled task $taskName belongs to another checkout/runtime. Refusing to overwrite it."
}
$upgradeTask = $task -and -not ($task.Actions | Where-Object { $_.Execute -eq $background.Execute -and $_.Arguments -eq $background.Arguments })
if (-not $task -or $upgradeTask) {
    # A scheduler-owned process survives closing/reopening the Codex application.
    $action = New-ScheduledTaskAction -Execute $background.Execute -Argument $background.Arguments -WorkingDirectory (Split-Path -Parent $PSScriptRoot)
    $principal = New-ScheduledTaskPrincipal -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel Limited
    $settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Seconds 0) -MultipleInstances IgnoreNew `
        -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
    if ($upgradeTask) {
        Stop-ScheduledTask -TaskName $taskName
        $task = Set-ScheduledTask -TaskName $taskName -Action $action -Settings $settings
        $bridgeReady = $false
    } else {
        $task = Register-ScheduledTask -TaskName $taskName -Action $action -Principal $principal -Settings $settings `
            -Description 'User-owned OllamaForge Strata/cloud loopback bridge; started on demand'
    }
    if ($bridgeReady) {
        $listener = Get-NetTCPConnection -LocalPort 11436 -State Listen -ErrorAction Stop | Select-Object -First 1
        $owner = Get-CimInstance Win32_Process -Filter "ProcessId = $($listener.OwningProcess)"
        if ($owner.Name -notmatch '^node(\.exe)?$' -or $owner.CommandLine -notlike "*$bridge*") {
            throw 'Port 11436 is not owned by this bridge. Refusing to replace it.'
        }
        Stop-Process -Id $listener.OwningProcess -ErrorAction Stop
        $bridgeReady = $false
    }
}
if (-not $bridgeReady) {
    if ($task.State -eq 'Running') { Stop-ScheduledTask -TaskName $taskName; Start-Sleep -Milliseconds 500 }
    # Stopping a scheduler-owned PowerShell can leave its native node child alive.
    # Replace only a listener whose executable and command line identify this repo.
    $stale = Get-NetTCPConnection -LocalPort 11436 -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($stale) {
        $owner = Get-CimInstance Win32_Process -Filter "ProcessId = $($stale.OwningProcess)"
        if ($owner.Name -notmatch '^node(\.exe)?$' -or $owner.CommandLine -notlike "*$bridge*") {
            throw 'Port 11436 is occupied by another application. Refusing to stop it.'
        }
        Stop-Process -Id $stale.OwningProcess -ErrorAction Stop
        Start-Sleep -Milliseconds 500
    }
    if (-not $task.Settings.Enabled) { Enable-ScheduledTask -TaskName $taskName | Out-Null }
    Start-ScheduledTask -TaskName $taskName
    $deadline = (Get-Date).AddSeconds(45)
    do {
        Start-Sleep -Milliseconds 300
        try { $h = Invoke-RestMethod 'http://127.0.0.1:11436/health' -TimeoutSec 2 } catch { $h = $null }
    } while (($h.service -ne 'ollamaforge-strata-bridge' -or $h.model -ne 'qwen3.8-flash-next-iq3_s' -or $h.contextPolicy -ne 'desktop-v1' -or $h.desktopControl -ne 'native-v1') -and (Get-Date) -lt $deadline)
    if ($h.service -ne 'ollamaforge-strata-bridge' -or $h.model -ne 'qwen3.8-flash-next-iq3_s' -or $h.contextPolicy -ne 'desktop-v1' -or $h.desktopControl -ne 'native-v1') { throw 'OllamaForge Strata bridge failed to start. Check the bridge stderr log.' }
}
if (-not $RuntimeOnly -and -not $InfrastructureOnly) {
    & $node (Join-Path (Split-Path -Parent $PSScriptRoot) 'src\strata\strata-setup.mjs')
    if ($LASTEXITCODE -ne 0) { throw 'Strata Codex connection failed.' }
}
if ($EnableStartup) {
    & (Join-Path $PSScriptRoot 'Install-StrataStartup.ps1')
}
if ($Abliterated -and !$SkipHarness) {
    $harnessArgs = @('launch','--no-open')
    $connectionFile = Join-Path (Split-Path -Parent $PSScriptRoot) '.runtime\deepseek-harness\connection.json'
    $current = if (Test-Path -LiteralPath $connectionFile) { Get-Content -Raw -Encoding UTF8 -LiteralPath $connectionFile | ConvertFrom-Json }
    if ($current.baseURL -ne 'http://127.0.0.1:8080/v1' -or $current.model -ne 'qwen3.8-flash-next-iq3_s' -or $current.contextWindow -ne 131072) {
        $harnessArgs += @('--base-url','http://127.0.0.1:8080/v1','--model','qwen3.8-flash-next-iq3_s','--context','131072')
    }
    & $node (Join-Path (Split-Path -Parent $PSScriptRoot) 'deepseek-harness.mjs') @harnessArgs
    if ($LASTEXITCODE) { throw 'DeepSeek Harness startup failed.' }
}
if ($InfrastructureOnly) { Write-Host 'Ready: Ollama and the loopback bridge. Local model loading is independent.' }
else { Write-Host 'Ready: Strata - Qwen3.8 Flash 128K (IQ3_S). The cloud default is preserved.' }
