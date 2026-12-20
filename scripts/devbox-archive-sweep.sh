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
trap 'rc=143; exit 143' TERM INT HUP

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
  python3 "$here/devbox-bulk-archive.py" --slot "$slot" --by "$holder" --scratch "$scratch" --batch-gib 10 --cursor "$@"
  local result=$?
  if [[ $# -eq 0 ]]; then
    python3 "$here/devbox-bulk-archive.py" --slot "$slot" --by "$holder" --scratch "$scratch" --batch-gib 1 --max-runs 32 --quarantine || result=1
  fi
  return_slot || return 1
  return "$result"
}

# Roots are host-bound inputs. Preserve the declared priority instead of
# migrating data via another machine or bypassing res when a host is gated.
sweep_one 10.37.251.219 10.37.121.175,10.199.23.51 || rc=1
sweep_one 10.199.23.51 10.37.121.175,10.37.251.219 || rc=1
sweep_one 10.37.121.175 10.199.23.51,10.37.251.219 || rc=1
sweep_one 10.37.251.219 10.37.121.175,10.199.23.51 --root /data00/home/wangsiyu.chris/devbox-run.old-20261118 || rc=1
python3 "$here/devbox-bulk-archive.py" --kit-mini --scratch "$scratch" --batch-gib 0.25 --max-runs 32 --cursor || rc=1
exit "$rc"
