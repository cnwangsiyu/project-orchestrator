#!/bin/bash
# Acquire, run and return in ONE long-lived wrapper; never nest this wrapper.
# Do not reuse an already-held heavy lock.
# Scope: LOCAL heavy compute only (compilers, linkers, packaging on this machine). PPE/staging/TCE/BITS/SCM deploys,
# remote pipelines and CI runs are not heavy local work: never wrap them here, never take a heavy-build/lane lock for
# them, and never pass --shared-lock. A shared remote/CI entry script stays unthrottled; local locks live only in a
# local-only wrapper (route.mjs --no-local-build documents the remote case).
# Under contract v1.4, wait-build acquires the slot plus a free admitted lane together or holds neither before retry.
# Migrated hosts choose weighted dynamic lane IDs; legacy hosts keep their registered lane order.
# HEAVY_BUILD_LANE pins without hold-and-wait. Return in reverse on every exit.
# Res owns measured admission and the legacy fallback gates; this wrapper does not bypass them.
set -u
set -m
# Stock CocoaPods otherwise searches public GitHub with the failing (possibly internal) dependency text.
export COCOA_PODS_ENV=development
res="${RES_COMMAND:-$HOME/.claude/orchestrator/_shared/res}"
by="${HEAVY_BUILD_BY:?set HEAVY_BUILD_BY to a unique session holder name}"
project="${HEAVY_BUILD_PROJECT:?set HEAVY_BUILD_PROJECT}"
task="${HEAVY_BUILD_TASK:?set HEAVY_BUILD_TASK}"
timeout="${HEAVY_BUILD_TIMEOUT:-60}"
preferred_lane="${HEAVY_BUILD_LANE:-}"
build_log="${HEAVY_BUILD_LOG:-}"
script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
watch_pid=''
if [ "${1:-}" = --watch-pid ]; then
  [ "$#" -ge 2 ] || { echo 'heavy-build: --watch-pid needs a PID' >&2; exit 2; }
  watch_pid="$2"; shift 2
fi
[ "${1:-}" != -- ] || shift
if [ "$#" -eq 0 ] || ! [[ "$timeout" =~ ^[0-9]+([.][0-9]+)?$ ]] ||
   { [ -n "$preferred_lane" ] && ! [[ "$preferred_lane" =~ ^heavy-lane-[1-9][0-9]*$ ]]; } ||
   { [ -n "$watch_pid" ] && ! [[ "$watch_pid" =~ ^[1-9][0-9]*$ ]]; } ||
   { [ -n "$build_log" ] && { [[ "$build_log" != /* ]] || ! [[ "$build_log" =~ \.(log|txt|out)$ ]]; }; }; then
  echo 'usage: heavy-build.sh [--watch-pid <long-lived worker PID>] [--] <command...>; finite timeout minutes, optional HEAVY_BUILD_LANE=heavy-lane-N and absolute HEAVY_BUILD_LOG=*.log/*.txt/*.out' >&2
  exit 2
fi
if [ -n "$watch_pid" ] && ! kill -0 "$watch_pid" 2>/dev/null; then
  echo "heavy-build: watched worker $watch_pid is gone" >&2; exit 143
fi
if [ -n "$build_log" ]; then
  node "$script_dir/lib/masking-scope.mjs" check-new-file "$build_log" || exit 2
fi
placement="${HEAVY_BUILD_PLACE:-local}"
remote_form=0
mini2_input=()
case "$placement" in
  local) ;;
  auto)
    if [ -n "${HEAVY_BUILD_MINI2_COMMAND:-}${HEAVY_BUILD_MINI2_REPO:-}${HEAVY_BUILD_MINI2_REF:-}${HEAVY_BUILD_MINI2_ALLOWLIST:-}${HEAVY_BUILD_MINI2_ARTIFACT:-}${HEAVY_BUILD_MINI2_OUT:-}${HEAVY_BUILD_MINI2_SNAPSHOT:-}${HEAVY_BUILD_MINI2_SNAPSHOT_SHA256:-}" ]; then
      : "${HEAVY_BUILD_MINI2_COMMAND:?unsigned remote command required}" "${HEAVY_BUILD_MINI2_ARTIFACT:?artifact required}" "${HEAVY_BUILD_MINI2_OUT:?output directory required}"
      if [ -n "${HEAVY_BUILD_MINI2_SNAPSHOT:-}${HEAVY_BUILD_MINI2_SNAPSHOT_SHA256:-}" ]; then
        : "${HEAVY_BUILD_MINI2_SNAPSHOT:?snapshot manifest required}" "${HEAVY_BUILD_MINI2_SNAPSHOT_SHA256:?snapshot pin required}"
        if [ -n "${HEAVY_BUILD_MINI2_REPO:-}${HEAVY_BUILD_MINI2_REF:-}${HEAVY_BUILD_MINI2_ALLOWLIST:-}" ]; then
          echo 'heavy-build: mini2 snapshot is exclusive with the repo, ref and allowlist' >&2; exit 2
        fi
        mini2_input=(--snapshot "$HEAVY_BUILD_MINI2_SNAPSHOT" --snapshot-sha256 "$HEAVY_BUILD_MINI2_SNAPSHOT_SHA256")
      else
        : "${HEAVY_BUILD_MINI2_REPO:?repo required}" "${HEAVY_BUILD_MINI2_REF:?ref required}" "${HEAVY_BUILD_MINI2_ALLOWLIST:?allowlist required}"
        mini2_input=(--repo "$HEAVY_BUILD_MINI2_REPO" --ref "$HEAVY_BUILD_MINI2_REF" --allowlist "$HEAVY_BUILD_MINI2_ALLOWLIST")
      fi
      case "${HEAVY_BUILD_NEED:-}" in
        cmake-native|xcode-ios-sim-compile|xcode-ios-device-compile-unsigned) ;;
        *) echo 'heavy-build: remote form requires one qualified unsigned compile capability' >&2; exit 2 ;;
      esac
      remote_form=1
    fi ;;
  *) echo 'heavy-build: HEAVY_BUILD_PLACE must be local or auto' >&2; exit 2 ;;
esac
child='' watcher='' spawning=0 acquiring=0 acquiring_id='' output='' modern=1 build_held=0 lane_held=0 lane='' cancel_status=0 build_finished=0
dynamic_bind='' dispatch_fifo='' remote_running=0
stop_group() {
  [ -n "$1" ] || return 0
  kill -TERM -- "-$1" 2>/dev/null || true
  if [ "$remote_running" = 1 ] && [ "$1" = "$child" ]; then
    wait "$1" 2>/dev/null || true
    return 0
  fi
  # Give an interrupted controller time to publish/return its owned directories.
  if [ "$acquiring" -eq 1 ] && [ "$1" = "$child" ]; then sleep 2; else sleep 0.2; fi
  kill -KILL -- "-$1" 2>/dev/null || true
  wait "$1" 2>/dev/null || true
}
cleanup() {
  local status=$?
  trap '' INT TERM HUP
  trap - EXIT
  [ "$cancel_status" -eq 0 ] || status="$cancel_status"
  if [ "$spawning" -eq 1 ] && [ -z "$child" ]; then child="${!:-}"; fi
  stop_group "$watcher"
  stop_group "$child"
  [ -z "$dispatch_fifo" ] || rm -f "$dispatch_fifo"
  # The capture child masks before every write, including interrupted runs.
  # Never re-open a caller-named file here: it may predate this invocation.
  # Return by ownership even if interrupted before acquisition reports success.
  if [ "$placement" = auto ] && [ "$remote_form" = 1 ]; then
    "$res" mini2 cancel-unbound --by "$by" --pid "$$" || status=1
  fi
  if [ "$modern" -eq 1 ]; then
    "$res" return-build --by "$by" --pid "$$" || status=1
  elif [ "$acquiring" -eq 1 ] || [ "$build_held" -eq 1 ] || [ "$lane_held" -eq 1 ]; then
    if [ "$lane_held" -eq 1 ]; then "$res" return "$lane" --by "$by" || status=1
    elif [ "$acquiring" -eq 1 ] && [[ "$acquiring_id" = heavy-lane-* ]]; then
      "$res" return "$acquiring_id" --by "$by" 2>/dev/null || true
    fi
    if [ "$build_held" -eq 1 ]; then "$res" return heavy-build --by "$by" || status=1
    elif [ "$acquiring" -eq 1 ] && [ "$acquiring_id" = heavy-build ]; then
      "$res" return heavy-build --by "$by" 2>/dev/null || true
    fi
  fi
  [ -z "$output" ] || rm -f "$output" "$output.err"
  exit "$status"
}
wrapper_signal() {
  [ "$cancel_status" -ne 0 ] || cancel_status="$1"
  # A signal-driven exit inside an EXIT handler can skip the remaining cleanup.
  case " ${FUNCNAME[*]} " in *' cleanup '*) return 0 ;; esac
  exit "$cancel_status"
}
trap cleanup EXIT
trap 'wrapper_signal 130' INT
trap 'wrapper_signal 143' TERM
trap 'wrapper_signal 129' HUP
output=$(mktemp "${TMPDIR:-/tmp}/heavy-build-acquire.XXXXXX") || exit 1
# Feature detection preserves compatibility with a rolled-back v1.2 controller.
# Only its exact legacy help response selects the fallback; real errors propagate.
capability=$("$res" wait-build --help 2>&1); capability_rc=$?
if [ "$capability_rc" -ne 0 ]; then
  legacy_help=$("$res" --help 2>&1); help_rc=$?
  if [ "$capability_rc" -eq 1 ] && [ "$help_rc" -eq 0 ] && [ "$capability" = "$legacy_help" ]; then modern=0
  else printf '%s\n' "$capability" >&2; exit "$capability_rc"; fi
fi
if [ -n "$watch_pid" ]; then
  spawning=1
  (
    sleeper=''
    trap 'trap "" INT TERM HUP; [ -z "$sleeper" ] || kill "$sleeper" 2>/dev/null; exit 0' INT TERM HUP
    while kill -0 "$watch_pid" 2>/dev/null; do sleep 1 & sleeper=$!; wait "$sleeper"; sleeper=''; done
    echo "heavy-build: watched worker $watch_pid disappeared; terminating build and returning locks" >&2
    kill -TERM "$$"
  ) &
  watcher=$!
  spawning=0
fi
run_wait() {
  local status
  acquiring_id="${2:-}"
  spawning=1
  "$res" "$@" --by "$by" --project "$project" --for 'full-package build' --task "$task" --pid "$$" >"$output" &
  child=$!; spawning=0
  wait "$child"; status=$?; child=''
  cat "$output"
  return "$status"
}
legacy_pair() {
  local duration deadline remaining delay=1 status candidate missing3=0
  duration=$(awk -v t="$timeout" 'BEGIN {s=t*60; printf "%.0f\n", int(s)+(s>int(s))}')
  deadline=$((SECONDS + duration))
  while :; do
    acquiring=1
    if run_wait wait heavy-build --timeout 0; then
      build_held=1
      acquiring=0
      for candidate in ${preferred_lane:-heavy-lane-1 heavy-lane-2 heavy-lane-3}; do
        [ "$candidate" != heavy-lane-3 ] || [ "$missing3" -eq 0 ] || continue
        lane="$candidate"
        acquiring=1
        # Capture the old missing-lane diagnostic without masking unrelated errors.
        if run_wait wait "$lane" --timeout 0 2>"$output.err"; then
          cat "$output.err" >&2; rm -f "$output.err"
          lane_held=1; acquiring=0; return 0
        else status=$?; fi
        cat "$output.err" >&2
        if [ "$status" -eq 1 ] && [ -z "$preferred_lane" ] &&
           [ "$lane" = heavy-lane-3 ] && grep -Fxq "res: unknown resource 'heavy-lane-3' (see: res status)" "$output.err"; then
          echo 'heavy-build: lane 3 is not registered; continuing bounded waits on lanes 1/2' >&2; missing3=1
        elif [ "$status" -ne 2 ]; then rm -f "$output.err"; return "$status"; fi
        rm -f "$output.err"
      done
      "$res" return heavy-build --by "$by" || return 1
      build_held=0
    else status=$?; [ "$status" -eq 2 ] || return "$status"; fi
    acquiring=0
    remaining=$((deadline - SECONDS))
    [ "$remaining" -gt 0 ] || { echo 'heavy-build: timed out waiting for build pair' >&2; return 2; }
    [ "$delay" -le "$remaining" ] || delay="$remaining"
    echo "heavy-build: waiting for build pair; retry in ${delay}s" >&2
    spawning=1; sleep "$delay" & child=$!; spawning=0
    wait "$child"; child=''
    delay=$((delay * 2)); [ "$delay" -le 15 ] || delay=15
  done
}
if [ "$modern" -eq 1 ]; then
  args=(wait-build --timeout "$timeout")
  if [ "$placement" = auto ]; then
    args=(claim-any --timeout "$timeout" --wrapper --profile "${HEAVY_BUILD_PROFILE:-heavy}")
    if [ "$remote_form" = 0 ] || [ -n "$preferred_lane" ]; then
      args+=(--pin main)
    else
      args+=(--darwin-build --os darwin --disk-gib "${HEAVY_BUILD_DISK_GIB:-16}")
    fi
  elif [[ "$capability" = *dynamic-local* ]]; then
    args+=(--wrapper)
    [ -z "${HEAVY_BUILD_PROFILE:-}" ] || args+=(--profile "$HEAVY_BUILD_PROFILE")
  fi
  if [ "$placement" = auto ] || [[ "$capability" = *dynamic-local* ]]; then
    [ -z "${HEAVY_BUILD_CORES:-}" ] || args+=(--cores "$HEAVY_BUILD_CORES")
    [ -z "${HEAVY_BUILD_MEM_GIB:-}" ] || args+=(--mem-gib "$HEAVY_BUILD_MEM_GIB")
  fi
  [ -z "${HEAVY_BUILD_NEED:-}" ] || args+=(--need "$HEAVY_BUILD_NEED")
  [ -z "$preferred_lane" ] || args+=(--lane "$preferred_lane")
  acquiring=1
  run_wait "${args[@]}" || exit $?
  remote_lease=$(sed -n 's/^machine=mini2 lease=\(mini2-exec-[1-9][0-9]*\)$/\1/p' "$output")
  if [ -n "$remote_lease" ]; then
    [ "$remote_form" = 1 ] || exit 1
    acquiring=0
    remote_running=1
    spawning=1
    node "$script_dir/mini2-run.mjs" --parent-lease "$remote_lease" --by "$by" --project "$project" --task "$task" \
      "${mini2_input[@]}" \
      --out "$HEAVY_BUILD_MINI2_OUT" --artifact "$HEAVY_BUILD_MINI2_ARTIFACT" --need "$HEAVY_BUILD_NEED" \
      --disk-gib "${HEAVY_BUILD_DISK_GIB:-16}" --timeout "${HEAVY_BUILD_MINI2_TIMEOUT:-10}" -- "$HEAVY_BUILD_MINI2_COMMAND" &
    child=$!; spawning=0
    wait "$child"; status=$?; child=''
    if [ -n "$build_log" ] && [ -f "$HEAVY_BUILD_MINI2_OUT/build.log" ] && ! [ "$HEAVY_BUILD_MINI2_OUT/build.log" -ef "$build_log" ]; then
      cp "$HEAVY_BUILD_MINI2_OUT/build.log" "$build_log" || exit 1
    fi
    build_finished=1
    exit "$status"
  fi
  lane=$(sed -n 's/^build-lane=\(heavy-lane-[1-9][0-9]*\)$/\1/p' "$output")
  [[ "$lane" =~ ^heavy-lane-[1-9][0-9]*$ ]] || { echo 'heavy-build: missing acquired lane result' >&2; exit 1; }
  if [[ "$capability" = *dynamic-local* ]]; then
    acquired_build=$(awk -F= '$1=="build-id" && $2 ~ /^heavy-build(-[1-9][0-9]*)?$/ {print $2}' "$output")
    [ -n "$acquired_build" ] || { echo 'heavy-build: missing acquired build ID' >&2; exit 1; }
    dynamic_bind="$acquired_build"
  fi
  acquiring=0
else
  [ "$placement" = local ] || { echo 'heavy-build: claim-any controller required' >&2; exit 2; }
  legacy_pair || exit $?
fi
if [ -n "$dynamic_bind" ]; then
  dispatch_fifo="$output.dispatch"
  mkfifo "$dispatch_fifo" || exit 1
  exec 8<> "$dispatch_fifo"
fi
spawning=1
(
  if [ -n "$dispatch_fifo" ]; then
    # The child exists for generation binding, but cannot start the workload yet.
    read -r dispatch < "$dispatch_fifo" && [ "$dispatch" = start ] || exit 143
    exec 8>&-
  fi
  if [ -n "$build_log" ]; then
    exec node "$script_dir/lib/run-with-masked-log.mjs" "$build_log" -- "$@"
  else
    exec "$@"
  fi
) &
child=$!; spawning=0
if [ -n "$dynamic_bind" ]; then
  "$res" bind "$dynamic_bind" --by "$by" --workload-pid "$child" || exit $?
  printf 'start\n' >&8
  exec 8>&-
  rm -f "$dispatch_fifo"; dispatch_fifo=''
fi
wait "$child"; status=$?
build_finished=1
# Cleanup terminates descendants before releasing the pair and reaps the watcher.
exit "$status"
