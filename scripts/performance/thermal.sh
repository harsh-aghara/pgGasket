#!/bin/sh
cpu=/sys/devices/system/cpu/cpu4
for zone in /sys/class/thermal/thermal_zone*; do
 if [ "$(cat "$zone/type" 2>/dev/null)" = x86_pkg_temp ]; then temp=$zone/temp; break; fi
done
echo 'utc,package_mC,package_throttle_count,core4_throttle_count,preference'
while kill -0 "$1" 2>/dev/null; do
 printf '%s,%s,%s,%s,%s\n' "$(date -u +%FT%T)" "$(cat "${temp:-/dev/null}" 2>/dev/null)" "$(cat "$cpu/thermal_throttle/package_throttle_count" 2>/dev/null)" "$(cat "$cpu/thermal_throttle/core_throttle_count" 2>/dev/null)" "$(cat "$cpu/cpufreq/energy_performance_preference" 2>/dev/null)"
 sleep 5
done
