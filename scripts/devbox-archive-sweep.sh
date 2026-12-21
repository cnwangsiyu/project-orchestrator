#!/bin/bash
# Hourly bounded backlog pass; the live runner remains the first archive writer.
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd -P)
shared=${RULES_SHARED:-"$HOME/.claude/orchestrator/_shared"}
export RULES_SHARED="$shared" RES_DIR="$shared"
export PATH="${DEVBOX_ARCHIVE_BIN:-$HOME/.local/bin}:/opt/homebrew/bin:/usr/local/bin:$PATH"
res="$here/res/res"
# It is safe to stage or load the LaunchAgent before the owner opts in.
[[ -f "$shared/archive/sweep.enabled" && ! -L "$shared/archive/sweep.enabled" ]] || exit 0
umask 077
scratch=$(mktemp -d "${TMPDIR:-/tmp}/devbox-archive-sweep.XXXXXX") || exit 1
slot=''; holder=''; rc=0; owner_pid=$$
child=''
return_slot() {
  if [[ -n "$slot" ]]; then
    "$res" return "$slot" --by "$holder" || return 1
    slot=''
  fi
}
finish() {
  return_slot || rc=1
  rmdir "$scratch" || rc=1
  exit "$rc"
}
trap finish EXIT
stop_children() {
  rc=143
  if [[ -n "$child" ]]; then
    kill -TERM "$child" 2>/dev/null || :
    wait "$child" || :
  fi
  exit 143
}
trap stop_children TERM INT HUP

run_bulk() {
  python3 "$here/devbox-bulk-archive.py" "$@" &
  child=$!
  local result=0
  wait "$child" || result=$?
  child=''
  return "$result"
}

sweep_one() {
  local host=$1 excluded=$2; shift 2
  local acquired
  holder=devbox-archive-sweep-${host}-${owner_pid}
  if ! acquired=$("$res" wait-pool devbox-cn --cores 2 --mem-gib 4 --disk-gib 0 --hard-exclude-host "$excluded" \
    --by "$holder" --project project-orchestrator --task devbox-cold-archive-sweep \
    --for "Read cold data bound to $host and archive verified sources" --pid "$owner_pid" --timeout 2); then
    return 1
  fi
  slot=$(printf '%s\n' "$acquired" | grep -o 'slot=[^ ]*' | cut -d= -f2)
  [[ -n "$slot" ]] || return 1
  run_bulk --slot "$slot" --by "$holder" --scratch "$scratch" "$@"
  local result=$?
  return_slot || return 1
  return "$result"
}

sweep_live() {
  local host=$1 excluded=$2
  sweep_one "$host" "$excluded" --batch-gib 10 --max-runs 512 --cursor --grouped --group-gib 1 --pipelines 1
}

# Drain each host before claiming the next lease: controller relays share one slot.
if [[ $# -eq 2 && $1 == --live-host ]]; then
  case "$2" in
    219) sweep_live 10.37.251.219 10.37.121.175,10.199.23.51 || rc=1;;
    199) sweep_live 10.199.23.51 10.37.121.175,10.37.251.219 || rc=1;;
    175) sweep_live 10.37.121.175 10.199.23.51,10.37.251.219 || rc=1;;
    *) rc=2;;
  esac
  exit "$rc"
fi
if [[ $# -ne 0 ]]; then rc=2; exit "$rc"; fi
sweep_live 10.37.251.219 10.37.121.175,10.199.23.51 || rc=1
sweep_live 10.199.23.51 10.37.121.175,10.37.251.219 || rc=1
sweep_live 10.37.121.175 10.199.23.51,10.37.251.219 || rc=1

sweep_one 10.37.251.219 10.37.121.175,10.199.23.51 --quarantine --batch-gib 1 --max-runs 32 || rc=1
sweep_one 10.199.23.51 10.37.121.175,10.37.251.219 --quarantine --batch-gib 1 --max-runs 32 || rc=1
sweep_one 10.37.121.175 10.199.23.51,10.37.251.219 --quarantine --batch-gib 1 --max-runs 32 || rc=1
sweep_one 10.37.251.219 10.37.121.175,10.199.23.51 --root /data00/home/wangsiyu.chris/devbox-run.old-20261118 \
  --cursor --grouped --batch-gib 10 --max-runs 512 || rc=1
run_bulk --kit-mini --scratch "$scratch" --batch-gib 0.25 --max-runs 32 --cursor || rc=1
exit "$rc"
