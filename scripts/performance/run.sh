#!/bin/sh
# Linux, from the repository root. Output goes to a new directory.
set -eu
stage=${1:-readme}
case "$stage" in
 readme|all|core|aa|matrix|rates|confirm|http|resources|profile|focus|test) ;;
 *) echo 'expected readme, all, core, aa, matrix, rates, confirm, http, resources, profile, focus or test' >&2; exit 2;;
esac
out=${2:-$(mktemp -d /tmp/gasket-results.XXXXXXXX)}
[ -z "${2:-}" ] || mkdir "$out"
echo "Recording $stage in $out" >&2
tmp=$(mktemp -d /tmp/gasket-opt.XXXXXXXX)
cleanup(){
 if [ -f "$tmp/db/postmaster.pid" ]; then
  pg_ctl -s -D "$tmp/db" -m fast -w -t 30 stop >&2 || return 1
 fi
 rm -rf -- "$tmp"
}
trap cleanup EXIT
trap 'exit 1' INT TERM
npm run build --silent
base=
data=$out
if [ "$stage" = readme ]; then
 data=$tmp
else
 baseline=045868eda9f1f66e0d597e424801d219b3dc6ebb
 git archive "$baseline" > "$tmp/tree.tar"
 tar -xf "$tmp/tree.tar" -C "$tmp"
 ln -s "$PWD/node_modules" "$tmp/node_modules"
 (cd "$tmp" && npm run build)
 cmp "$tmp/dist/types/index.d.ts" dist/types/index.d.ts
 base=$tmp/dist/cjs/index.js
fi
app=$PWD/dist/cjs/index.js
s=scripts/performance
allowed=$(awk '/^Cpus_allowed_list:/ {print $2}' /proc/self/status)
node_cpus=${NODE_CPUS:-$allowed}
pg_cpus=${PG_CPUS:-$allowed}
load_cpus=${LOAD_CPUS:-$allowed}
initdb -D "$tmp/db" -U gasket --auth-local=trust --auth-host=reject --no-locale -E UTF8 --no-sync >/dev/null
taskset -c "$pg_cpus" pg_ctl -s -D "$tmp/db" -l "$tmp/server.log" -w -t 30 \
 -o "-h '' -k $tmp -p 5432 -N 12 -c shared_buffers=32MB -c work_mem=2MB -c statement_timeout=5000" start || {
 cat "$tmp/server.log" >&2
 exit 1
}
isolated(){
 env -i PATH="$PATH" PGHOST="$tmp" PGDATABASE=postgres PGUSER=gasket PGPORT=5432 LOAD_CPUS="$load_cpus" "$@"
}
isolated psql -X -q -v ON_ERROR_STOP=1 -c "create table item (id integer primary key, label text not null);
 insert into item select i, 'item-' || i from generate_series(1,10000) i; analyze item;"
run(){
 echo "Running $1 ($2 rounds)" >&2
 isolated OFFSET="${OFFSET:-0}" taskset -c "$node_cpus" node "$s/suite.cjs" "$1" "$base" "$2" > "$data/$3.jsonl"
}
profile(){
 for limit in 0 1 3 10 100; do
  isolated node --stack-trace-limit=$limit "$s/frames.cjs" "$base" "$app"
 done > "$out/frames.jsonl"
 for build in old new; do
  if [ "$build" = old ]; then file=$base; else file=$app; fi
  isolated BUILD="$file" taskset -c "$node_cpus" sh "$s/profile.sh" "$build" > "$out/profile-$build.jsonl"
  isolated BUILD="$file" taskset -c "$node_cpus" node --trace-opt --trace-deopt "$s/worker.cjs" \
   '{"mode":"timing","count":100000,"task":"checkout","concurrency":1}' > "$tmp/trace"
  grep -E 'bailout|^\{' "$tmp/trace" > "$out/deopt-$build.txt"
 done
 for i in 1 2 3; do
  isolated BUILD="$base" taskset -c "$node_cpus" node "$s/components.cjs"
 done > "$out/components.jsonl"
}
resources(){
 isolated taskset -c "$node_cpus" sh "$s/occupancy.sh" "$base" "$app" > "$out/occupancy.jsonl"
 for build in old new; do
  if [ "$build" = old ]; then file=$base; else file=$app; fi
  isolated BUILD="$file" taskset -c "$node_cpus" node --expose-gc --max-old-space-size=192 "$s/spaces.cjs" "$build"
 done > "$out/spaces.jsonl"
 isolated taskset -c "$node_cpus" node --expose-gc "$s/errors.cjs" "$base" "$app" > "$out/errors.jsonl"
 run resources 1 resources
 isolated BUILD="$app" taskset -c "$node_cpus" node --expose-gc --max-old-space-size=192 "$s/worker.cjs" \
  '{"kind":"soak","mode":"new","concurrency":16,"count":3000000}' > "$out/long.jsonl"
 for build in old new new old old new new old; do
  if [ "$build" = old ]; then file=$base; else file=$app; fi
  isolated BUILD="$file" taskset -c "$node_cpus" node "$s/bursts.cjs" "$build"
 done > "$out/bursts.jsonl"
}
case "$stage" in
 readme)
  run core 12 core
  run rates 4 rates
  node "$s/summary.cjs" "$tmp/core.jsonl" "$tmp/rates.jsonl" > "$tmp/summary.tsv"
  node "$s/results.cjs" "$tmp/summary.tsv" > "$out/results.md"
  cat "$out/results.md"
  ;;
 all)
  run aa 6 aa
  profile
  run core 6 core1
  run matrix 4 matrix
  run rates 4 rates
  OFFSET=3 run core 6 core2
  run confirm 8 confirm
  run http 4 http
  resources
  node "$s/summary.cjs" "$out/core1.jsonl" "$out/core2.jsonl" "$out/matrix.jsonl" "$out/rates.jsonl" "$out/http.jsonl" "$out/confirm.jsonl" > "$out/summary.tsv"
  ;;
 profile) profile;;
 resources) resources;;
 test) isolated DATABASE_URL="postgres://gasket@localhost/postgres?host=$tmp" node --expose-gc --test test/unit/*.test.cjs test/audit/*.test.cjs test/integration/*.test.cjs test/stress/*.test.cjs ;;
 confirm) run confirm 8 confirm;;
 aa|core) run "$stage" 6 "$stage";;
 *) run "$stage" 4 "$stage";;
esac
