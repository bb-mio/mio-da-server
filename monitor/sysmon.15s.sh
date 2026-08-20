#!/bin/bash
# SwiftBar plugin: Air system + temp monitor
# <bitbar.title>Air sysmon</bitbar.title>
export PATH="/usr/bin:/bin:/usr/sbin:/sbin"

# --- CPU % (2 samples -> instantaneous) ---
cpuline=$(top -l2 -n0 2>/dev/null | grep -a "CPU usage" | tail -1)
cpu=$(echo "$cpuline" | awk '{u=$3;s=$5;gsub(/%/,"",u);gsub(/%/,"",s);printf "%.0f", u+s}')
[ -z "$cpu" ] && cpu="?"
idle=$(echo "$cpuline" | awk '{i=$7;gsub(/%/,"",i);printf "%.0f", i}')

# --- load + RAM ---
load=$(sysctl -n vm.loadavg 2>/dev/null | awk '{print $2" "$3" "$4}')
memline=$(top -l1 -n0 2>/dev/null | grep -a "PhysMem")

# --- temperature (needs: sudoers NOPASSWD for powermetrics) — one call, parse both ---
smc=$(sudo -n /usr/bin/powermetrics --samplers smc -n1 -i1 2>/dev/null)
temp=$(echo "$smc" | awk -F':' '/die temperature/{gsub(/^[ \t]+/,"",$2); sub(/ C.*/,"",$2); printf "%.0f", $2; exit}')
fan=$(echo "$smc" | awk -F':' '/[Ff]an/{gsub(/^[ \t]+/,"",$2); print $2; exit}')

# --- menu bar title ---
if [ -n "$temp" ]; then
  echo "${temp}° · ${cpu}% | sfimage=thermometer.medium font=Menlo"
else
  echo "${cpu}% CPU | sfimage=cpu font=Menlo"
fi
echo "---"
if [ -n "$temp" ]; then
  echo "CPU temp: ${temp}°C${fan:+  ·  fan ${fan} rpm} | font=Menlo"
else
  echo "CPU temp: n/a  (add the sudoers rule below) | color=gray font=Menlo"
fi
echo "CPU: ${cpu}% used · ${idle:-?}% idle | font=Menlo"
echo "Load (1/5/15m): ${load} | font=Menlo"
echo "${memline:-mem: ?} | font=Menlo size=11"
echo "---"
echo "Top processes by CPU | color=gray"
ps -Ao pcpu=,pmem=,comm= -r 2>/dev/null | head -6 | while read -r c m rest; do
  name=$(basename "$rest" 2>/dev/null | cut -c1-22)
  printf "%5.1f%% cpu %5.1f%% mem  %s\n" "$c" "$m" "$name"
done | while IFS= read -r l; do echo "$l | font=Menlo size=11"; done
echo "---"
echo "Refresh | refresh=true"
