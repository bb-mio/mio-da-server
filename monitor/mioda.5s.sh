#!/bin/bash
# SwiftBar plugin: mio-da server status (runs on the Air, reads locally)
# <bitbar.title>mio-da status</bitbar.title>
# <bitbar.desc>Live status of the mio-da support server</bitbar.desc>
export PATH="/usr/bin:/bin:/usr/sbin:/sbin"
DIR="/Users/brandon/mio-da-server"
LOG="$DIR/data/server.log"
UID_=$(id -u)

svc=$(launchctl list 2>/dev/null | awk '/com\.mioda\.server/{print $1" "$2}')
exitc=$(echo "$svc" | awk '{print $2}')
npid=$(ps -Ao pid=,args= | grep -a "src/index.js" | grep "node" | grep -v "caffeinate" | grep -v "grep" | awk '{print $1}' | head -1)

cpu="?"; rss="?"; etime="?"
if [ -n "$npid" ]; then
  read -r cpu rss etime < <(ps -o %cpu=,rss=,etime= -p "$npid" 2>/dev/null)
  cpu=$(printf "%.0f" "${cpu:-0}" 2>/dev/null)
  rss=$(( ${rss:-0} / 1024 ))
fi

clean() { tr -cd '[:print:]' | sed 's/|/¦/g' | cut -c1-72; }
lastpoll=$(grep -a "ticket poll:" "$LOG" 2>/dev/null | tail -1 | clean)
lastcomm=$(grep -a "posts scanned" "$LOG" 2>/dev/null | tail -1 | clean)
lasterr=$(grep -aE "channel_not_found|Error:|error:" "$LOG" 2>/dev/null | tail -1 | clean)

# --- menu bar title (colored SF Symbol dot) ---
if [ -n "$npid" ]; then
  echo "mio-da | sfimage=circle.fill sfcolor=#34C759"
else
  echo "mio-da DOWN | sfimage=circle.fill sfcolor=#FF3B30 color=red"
fi
echo "---"
if [ -n "$npid" ]; then
  echo "Running · PID $npid · ${cpu}% CPU · ${rss}MB · up ${etime} | font=Menlo"
else
  echo "NOT RUNNING (last exit ${exitc:-?}) | color=red font=Menlo"
fi
echo "Channel: #mio-da · C0BER0XHD2S | font=Menlo"
echo "---"
echo "Last ticket poll | size=11 color=gray"
echo "${lastpoll:-(none yet)} | font=Menlo size=11"
echo "Last community poll | size=11 color=gray"
echo "${lastcomm:-(none yet)} | font=Menlo size=11"
if [ -n "$lasterr" ]; then
  echo "Last error | size=11 color=orange"
  echo "${lasterr} | font=Menlo size=11 color=orange"
fi
echo "---"
echo "Recent log | color=gray"
tail -n 10 "$LOG" 2>/dev/null | tr -cd '[:print:]\n' | sed 's/|/¦/g' | while IFS= read -r l; do
  [ -n "$l" ] && echo "$(echo "$l" | cut -c1-96) | font=Menlo size=10"
done
echo "---"
echo "Open live logs | sfimage=scroll bash=/usr/bin/tail param1=-f param2=$LOG terminal=true"
echo "Restart mio-da | sfimage=arrow.clockwise bash=/bin/launchctl param1=kickstart param2=-k param3=gui/$UID_/com.mioda.server terminal=false refresh=true"
echo "Refresh now | sfimage=arrow.triangle.2.circlepath refresh=true"
