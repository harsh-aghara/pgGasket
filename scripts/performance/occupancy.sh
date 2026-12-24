#!/bin/sh
set -eu
for slots in 16 17 64 128; do
 for build in old new new old old new new old old new new old; do
  if [ "$build" = old ]; then file=$1; else file=$2; fi
  BUILD="$file" node scripts/performance/bursts.cjs "$build" 131072 "$slots"
 done
done
