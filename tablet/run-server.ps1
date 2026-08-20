# Supervises mio-surface-server: runs the poll loop, restarts on crash, and shows
# a live log on the tablet display (this console) while also appending to server.log.
$ErrorActionPreference = "Continue"
Set-Location C:\mio-surface-server
$log = "C:\mio-surface-server\data\server.log"
$host.UI.RawUI.WindowTitle = "mio-surface-server"

while ($true) {
  ("[{0}] starting mio-surface-server..." -f (Get-Date).ToString("s")) | Tee-Object -FilePath $log -Append
  # node writes timestamped poll/action lines to stdout; tee to screen + file
  node src\index.js 2>&1 | Tee-Object -FilePath $log -Append
  ("[{0}] server exited (code {1}); restarting in 10s" -f (Get-Date).ToString("s"), $LASTEXITCODE) | Tee-Object -FilePath $log -Append
  Start-Sleep -Seconds 10
}
