# Cleanly restart the TempMonitor task and confirm a live reading.
# Run via -File so this script's own command line doesn't contain "temp-monitor.ps1"
# (avoids matching/killing itself).
Stop-ScheduledTask -TaskName TempMonitor -ErrorAction SilentlyContinue
Start-Sleep -Milliseconds 700
Get-CimInstance Win32_Process |
    Where-Object { $_.Name -eq "powershell.exe" -and $_.CommandLine -like "*temp-monitor.ps1*" } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
Start-Sleep -Milliseconds 700
Start-ScheduledTask -TaskName TempMonitor
Start-Sleep -Seconds 2
$c = @(Get-CimInstance Win32_Process | Where-Object { $_.Name -eq "powershell.exe" -and $_.CommandLine -like "*temp-monitor.ps1*" }).Count
Write-Output "temp-monitor instances: $c"
$zones = Get-CimInstance Win32_PerfFormattedData_Counters_ThermalZoneInformation |
    Where-Object { $_.Name -ne "_Total" -and $_.HighPrecisionTemperature -gt 0 }
$hp = ($zones | Measure-Object -Property HighPrecisionTemperature -Maximum).Maximum
Write-Output ("current reading: " + [math]::Round($hp / 10 - 273.15, 1) + " C")
