[CmdletBinding()]
param([Parameter(Mandatory)][ValidateSet('enable','disable')][string]$Mode)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'Strata-WindowsRuntime.ps1')
$runner = Join-Path (Split-Path -Parent $PSScriptRoot) 'Run-HybridGateway.ps1'
$name = 'OllamaForgeDesktopHybrid'
$existing = Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
if ($existing -and ($existing.Actions.Count -ne 1 -or -not (Test-OllamaForgeBackgroundTask $existing $runner $null))) {
    throw 'Another task or checkout owns this name.'
}
if ($Mode -eq 'disable') {
    if ($existing) {
        Stop-ScheduledTask -TaskName $name
        Unregister-ScheduledTask -TaskName $name -Confirm:$false
    }
    return
}
if ($existing) { throw 'Disable this installation before reinstalling.' }
$hostInfo = Get-OllamaForgeBackgroundAction $runner
$user = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$action = New-ScheduledTaskAction -Execute $hostInfo.Execute -Argument $hostInfo.Arguments -WorkingDirectory (Split-Path -Parent $PSScriptRoot)
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -Priority 6 -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew `
    -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -RestartCount 10 -RestartInterval (New-TimeSpan -Minutes 1)
Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger -Principal $principal -Settings $settings | Out-Null
try { Start-ScheduledTask -TaskName $name } catch {
    Unregister-ScheduledTask -TaskName $name -Confirm:$false
    throw
}
