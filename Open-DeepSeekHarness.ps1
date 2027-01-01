$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'windows\Strata-WindowsRuntime.ps1')
# Hold the launch reservation through browser readiness, not just npm setup.
# A second click or hotkey press shares the first launch. Windows releases the
# mutex if a launcher exits unexpectedly. Keep separate checkouts independent.
$sha = [Security.Cryptography.SHA256]::Create()
try { $key = [BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($PSScriptRoot.ToUpperInvariant()))) }
finally { $sha.Dispose() }
$launch = New-Object Threading.Mutex($false, ('Local\OllamaForge.DeepSeek.Open.' + $key))
$held = $false
$status = [hashtable]::Synchronized(@{ Phase='connect'; Done=$false; Clock=[Diagnostics.Stopwatch]::StartNew() })
$ui = $worker = $pending = $null
try {
    try { $held = $launch.WaitOne(0) }
    catch [Threading.AbandonedMutexException] { $held = $true }
    if (-not $held) {
        return
    }
    # Keep the status responsive while startup blocks on Strata and Node.
    # A missing desktop or unavailable WPF must never block the launcher.
    if ([Environment]::UserInteractive) {
        try {
            $source = [IO.File]::ReadAllText((Join-Path $PSScriptRoot 'windows\DeepSeek-LaunchStatus.ps1'))
            $ui = [runspacefactory]::CreateRunspace()
            $ui.ApartmentState = 'STA'
            $ui.ThreadOptions = 'ReuseThread'
            $ui.Open()
            $worker = [powershell]::Create()
            $worker.Runspace = $ui
            $null = $worker.AddScript($source).AddArgument($status)
            $pending = $worker.BeginInvoke()
        } catch { Write-Verbose $_.Exception.Message }
    }
    $node = Resolve-OllamaForgeNode
    Set-Location -LiteralPath $PSScriptRoot
    $settingsFile = Join-Path $PSScriptRoot '.runtime\deepseek-harness\connection.json'
    $reuse = $false
    if (Test-Path -LiteralPath $settingsFile) {
        $saved = Get-Content -LiteralPath $settingsFile -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($saved.baseURL -in 'http://127.0.0.1:8080/v1','http://127.0.0.1:8084/v1') {
            $valid = & $node --input-type=module -e "import { canReuseDesktop } from './deepseek-harness.mjs'; console.log(canReuseDesktop());"
            $reuse = $LASTEXITCODE -eq 0 -and $valid -eq 'true'
        }
        # Starting the task returns before the Web plugins finish loading.
        # Only overlap a previously verified installation with model startup.
        if ($reuse) {
            & (Join-Path $PSScriptRoot 'windows\Start-DeepSeekHarness.ps1') -Desktop
            Write-Output ("Web dispatched at {0:N1}s" -f $status.Clock.Elapsed.TotalSeconds)
        }
        if ($saved.baseURL -eq 'http://127.0.0.1:8084/v1' -and $saved.model -eq 'qwen4-35b-a3b-compact') {
            & (Join-Path $PSScriptRoot 'windows\Connect-DeepSeekQwen4.ps1') -EnsureServiceOnly
        } elseif ($saved.baseURL -eq 'http://127.0.0.1:8080/v1') {
            if ($saved.additionalModels | Where-Object { $_.baseURL -eq 'http://127.0.0.1:8084/v1' -and $_.model -eq 'qwen4-35b-a3b-compact' }) {
                & (Join-Path $PSScriptRoot 'windows\Connect-DeepSeekQwen4.ps1') -EnsureServiceOnly
            }
            $health = $null
            try { $health = Invoke-RestMethod 'http://127.0.0.1:8080/health' -TimeoutSec 3 } catch { }
            if (-not $health) {
                & (Join-Path $PSScriptRoot 'Start-StrataBackground.ps1') -Once
                $health = Invoke-RestMethod 'http://127.0.0.1:8080/health' -TimeoutSec 3
            }
            if ($health.service -ne 'strata' -or $health.model -ne $saved.model -or $health.max_context -lt $saved.contextWindow) { throw 'Port 8080 is serving a different model or context. Existing service was preserved.' }
        }
    }
    $status.Phase = 'web'
    if (!$reuse) {
        & $node (Join-Path $PSScriptRoot 'deepseek-harness.mjs') connect
        if ($LASTEXITCODE -ne 0) { throw 'DeepSeek Harness could not verify the installation.' }
        & (Join-Path $PSScriptRoot 'windows\Start-DeepSeekHarness.ps1') -Desktop
    }
    Write-Output ("Model service ready at {0:N1}s" -f $status.Clock.Elapsed.TotalSeconds)
    $port = [int](Get-Content -LiteralPath $settingsFile -Raw -Encoding UTF8 | ConvertFrom-Json).port
    & $node --input-type=module -e "import { waitForHarness } from './deepseek-harness.mjs'; await waitForHarness({port:Number(process.argv[1]),noOpen:true});" ([string]$port)
    if ($LASTEXITCODE -ne 0) { throw 'DeepSeek Harness could not start. See the launcher log for details.' }
    # Only the console should be hidden. Ask the Windows shell to display the
    # authenticated page normally even if the default browser is minimized.
    $entry = & $node --input-type=module -e "import { getHarnessWebURL } from './deepseek-harness.mjs'; console.log(getHarnessWebURL(Number(process.argv[1])));" ([string]$port)
    if ($LASTEXITCODE -ne 0 -or $entry -isnot [string] -or $entry -cnotmatch "^http://127\.0\.0\.1:$port/\?token=[A-Za-z0-9_-]+$") {
        throw 'Could not verify the local Harness sign-in address.'
    }
    try {
        $browser = New-Object Diagnostics.ProcessStartInfo
        $browser.UseShellExecute = $true
        $browser.WindowStyle = 'Normal'
        $browser.FileName = $entry
        $handler = Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\Shell\Associations\UrlAssociations\http\UserChoice' -ErrorAction SilentlyContinue
        $chrome = Join-Path $env:ProgramFiles 'Google\Chrome\Application\chrome.exe'
        $useChrome = $handler.ProgId -eq 'ChromeHTML' -and (Test-Path -LiteralPath $chrome)
        if ($useChrome) {
            $browser.FileName = $chrome
            $browser.Arguments = "--new-window $entry"
        }
        # Keep ShellExecute enabled. Inheriting the hidden host's stdout/stderr
        # pipes would keep its log readers alive until Chrome closes.
        $opened = [Diagnostics.Process]::Start($browser)
        if ($opened) {
            try {
                if ($useChrome -and $opened.WaitForExit(3000) -and $opened.ExitCode -eq 21) {
                    # The profile is in use and the running instance did not take
                    # the URL. Never terminate Chrome or remove its profile lock.
                    Write-Output 'Chrome returned 21. Opening Harness in a separate Chrome profile.'
                    $profileDir = Join-Path $env:LOCALAPPDATA 'OllamaForge\DeepSeekBrowser'
                    $browser.Arguments = '--user-data-dir="' + $profileDir + '" --no-first-run --no-default-browser-check --app=' + $entry
                    $fallback = [Diagnostics.Process]::Start($browser)
                    try {
                        # Chrome returns 24 after handing the URL to a running instance.
                        if ($fallback -and $fallback.WaitForExit(1800) -and $fallback.ExitCode -notin 0,24) {
                            throw 'Could not open the separate Chrome profile.'
                        }
                    } finally { if ($fallback) { $fallback.Dispose() } }
                } elseif ($useChrome -and $opened.HasExited -and $opened.ExitCode -notin 0,24) {
                    throw 'Chrome failed to open.'
                }
            } finally { $opened.Dispose() }
        }
    } catch { throw 'Harness is ready, but Windows could not open the default browser.' }
} catch {
    $status.Done = $true
    $log = Join-Path $env:LOCALAPPDATA 'OllamaForge\Open-DeepSeekHarness.host.stderr.log'
    Write-Error $_ -ErrorAction Continue
    $shell = New-Object -ComObject WScript.Shell
    [void]$shell.Popup(($_.Exception.Message + [Environment]::NewLine + $log), 15, 'DeepSeek + Strata', 16)
    exit 1
} finally {
    $status.Done = $true
    if ($held) { $launch.ReleaseMutex() }
    $launch.Dispose()
    if ($worker -or $ui) {
        try {
            if (!$pending -or $pending.AsyncWaitHandle.WaitOne(1500)) {
                if ($pending) { $null = $worker.EndInvoke($pending) }
                if ($worker) { $worker.Dispose() }
                if ($ui) { $ui.Dispose() }
            }
        } catch { Write-Verbose $_.Exception.Message }
        Write-Output ("Launch status displayed: {0}; elapsed: {1:N1}s" -f [bool]$status.Shown, $status.Clock.Elapsed.TotalSeconds)
    }
}
