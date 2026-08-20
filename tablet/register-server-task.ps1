# Registers mio-surface-server as a logon task that runs in the interactive
# session (so its log console is visible on the tablet display), with crash
# restart and single-instance. Run elevated (the SSH admin session is elevated).

$action    = New-ScheduledTaskAction -Execute "powershell.exe" `
    -Argument "-ExecutionPolicy Bypass -File C:\mio-surface-server\tablet\run-server.ps1"
$trigger   = New-ScheduledTaskTrigger -AtLogOn -User "$env:COMPUTERNAME\MyPC"
$principal = New-ScheduledTaskPrincipal -UserId "$env:COMPUTERNAME\MyPC" -LogonType Interactive -RunLevel Limited
$settings  = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
    -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 5 -RestartInterval (New-TimeSpan -Minutes 1) `
    -MultipleInstances IgnoreNew
Register-ScheduledTask -TaskName "MioSurfaceServer" -Action $action -Trigger $trigger `
    -Principal $principal -Settings $settings -Force | Out-Null
Write-Output "registered MioSurfaceServer (logon, interactive, restart x5)"
