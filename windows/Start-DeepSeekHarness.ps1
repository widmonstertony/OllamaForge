[CmdletBinding()]
param([switch]$Stop, [switch]$Desktop)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'Strata-WindowsRuntime.ps1')
$connectionFile = Join-Path (Split-Path -Parent $PSScriptRoot) '.runtime\deepseek-harness\connection.json'
$connection = Get-Content -LiteralPath $connectionFile -Raw -Encoding UTF8 | ConvertFrom-Json
$bin = Join-Path (Split-Path -Parent $PSScriptRoot) '.runtime\deepseek-harness\node_modules\@deepseek-ai\dsh\lib\bin.js'
function Get-OwnedHarnessListener {
    # Avoid loading the full NetTCPIP CIM provider when no listener exists.
    $tcp = [Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties()
    if ($tcp.GetActiveTcpListeners().Port -notcontains [int]$connection.port) { return $null }
    $listener = Get-NetTCPConnection -LocalPort $connection.port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $listener) { return $null }
    $owner = Get-CimInstance Win32_Process -Filter "ProcessId = $($listener.OwningProcess)"
    if ($owner.Name -ne 'node.exe' -or !$owner.CommandLine -or $owner.CommandLine.IndexOf($bin, [StringComparison]::OrdinalIgnoreCase) -lt 0 -or $owner.CommandLine -notmatch ' web ') { throw 'Harness port belongs to another application. Select a different --port.' }
    return $owner
}
function Stop-OwnedHarnessListener($Owner) {
    if (-not $Owner) { return }
    # The common GUI host deliberately lets detached services outlive its job.
    # Reclaim only this checkout's identified server and its owned picker worker.
    Get-CimInstance Win32_Process -Filter "ParentProcessId = $($Owner.ProcessId)" | ForEach-Object {
        if ($_.Name -eq 'node.exe' -and $_.CommandLine -like "*$((Split-Path -Parent $PSScriptRoot))\.runtime\deepseek-harness\node_modules\@deepseek-ai\dsh-host-directory-picker-native\lib\worker.cjs*") { Stop-Process -Id $_.ProcessId -ErrorAction SilentlyContinue }
    }
    Stop-Process -Id $Owner.ProcessId -ErrorAction SilentlyContinue
    $parent = Get-CimInstance Win32_Process -Filter "ProcessId = $($Owner.ParentProcessId)" -ErrorAction SilentlyContinue
    $wrapper = Join-Path (Split-Path -Parent $PSScriptRoot) 'deepseek-harness.mjs'
    if ($parent.Name -eq 'node.exe' -and $parent.CommandLine -like "*$wrapper* serve*") { Stop-Process -Id $parent.ProcessId -ErrorAction SilentlyContinue }
}
$owner = Get-OwnedHarnessListener
if ($Desktop -and !$Stop -and $owner) { return }
$runner = Join-Path (Split-Path -Parent $PSScriptRoot) 'Run-DeepSeekHarness.ps1'
$action = Get-OllamaForgeBackgroundAction $runner
$name = 'OllamaForgeDeepSeekHarness'
$task = Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
if ($connection.port -ne 3080 -and (!$task -or !(Test-OllamaForgeBackgroundTask $task $runner $action))) {
    # A second checkout on an explicit alternate port must not take over the
    # default task. Keep an existing checkout's legacy task when it owns it.
    $name += '-' + [int]$connection.port
    $task = Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
}
if ($task -and -not (Test-OllamaForgeBackgroundTask $task $runner $action)) { throw 'This Harness task belongs to another checkout. Refusing to replace it.' }
if ($Stop) {
    if ($task) { Stop-ScheduledTask -TaskName $name }
    Stop-OwnedHarnessListener $owner
    return
}
# Existing owned listeners are reused. Only the JS idle-restart guard may reserve
# an automatic restart; opening a shortcut must never kill a running chat.
if (!$Desktop) { & (Join-Path $PSScriptRoot 'Install-DeepSeekShortcut.ps1') }
if ($owner) { return }
if (!$task -or ($task.State -ne 'Running' -and $task.Actions[0].Execute -ne $action.Execute)) {
    $scheduled = New-ScheduledTaskAction -Execute $action.Execute -Argument $action.Arguments -WorkingDirectory (Split-Path -Parent $PSScriptRoot)
    if ($task) {
        Set-ScheduledTask -TaskName $name -Action $scheduled | Out-Null
    } else {
    $principal = New-ScheduledTaskPrincipal -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel Limited
    $settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Seconds 0) -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
        Register-ScheduledTask -TaskName $name -Action $scheduled -Principal $principal -Settings $settings -Description 'OllamaForge-owned DeepSeek Harness Web UI; loopback only, no console' | Out-Null
    }
}
if ($task.State -ne 'Running') {
    Start-ScheduledTask -TaskName $name
    # A failed GUI host otherwise leaves the launcher's readiness loop waiting
    # for five minutes for a server that never started.
    Start-Sleep -Milliseconds 600
    $current = Get-ScheduledTask -TaskName $name
    if ($current.State -ne 'Running' -and $current.State -ne 'Queued') {
        $result = (Get-ScheduledTaskInfo -TaskName $name).LastTaskResult
        throw "Harness task exited early ($result). Check .runtime\deepseek-harness and background-host.errors.log."
    }
}
