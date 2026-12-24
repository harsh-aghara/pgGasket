#!/bin/sh
set -eu
for task in mock checkout; do
 for rate in raw 0 1; do
  for type in cpu heap; do
   node scripts/performance/profile.cjs "$1" "$rate" "$task" "$type"
  done
 done
done
