$l = (Get-Content 'C:/mio-surface-server/data/server.log' -Tail 6 | Select-String -Pattern 'mio-va received|spawning ask|answer posted|screenshot posted|ask failed|worker exited' | Select-Object -Last 1).Line
$cl = @(Get-Process claude -ErrorAction SilentlyContinue)
$cpu = [math]::Round((($cl | Measure-Object CPU -Sum).Sum),1)
Write-Output ('LOG| ' + $l)
Write-Output ('CLAUDE| procs=' + $cl.Count + ' cpuSec=' + $cpu)
