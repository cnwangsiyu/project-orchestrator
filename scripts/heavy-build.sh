#!/bin/bash
# Acquire, run and return in ONE long-lived wrapper; never nest this wrapper.
# Do not reuse an already-held heavy lock.
# Run actual package compute, not remote pipeline submissions or CI triggers.
# Portable recipes use claim-any; only the selected main-mini branch takes a build pair.
set -u
set -m
# Stock CocoaPods otherwise searches public GitHub with the failing (possibly internal) dependency text.
export COCOA_PODS_ENV=development
usage='usage: heavy-build.sh [--watch-pid <long-lived worker PID>] [--needs signing|device|private-inputs|simulator-gui] -- <command...>; finite timeout minutes, optional HEAVY_BUILD_LANE=heavy-lane-N, HEAVY_BUILD_SIM_BOOT=none|warm|cold and absolute HEAVY_BUILD_LOG=*.log/*.txt/*.out'
case "${1:-}" in --help|-h) printf '%s\n' "$usage"; exit 0 ;; esac
script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)
res="${RES_COMMAND:-$script_dir/res/res}"
export RES_DIR="${RES_DIR:-${RULES_SHARED:-$HOME/.claude/orchestrator/_shared}}"
by="${HEAVY_BUILD_BY:?set HEAVY_BUILD_BY to a unique session holder name}"
project="${HEAVY_BUILD_PROJECT:?set HEAVY_BUILD_PROJECT}"
task="${HEAVY_BUILD_TASK:?set HEAVY_BUILD_TASK}"
timeout="${HEAVY_BUILD_TIMEOUT:-60}"
preferred_lane="${HEAVY_BUILD_LANE:-}"
build_log="${HEAVY_BUILD_LOG:-}"
sim_boot=()
case "${HEAVY_BUILD_SIM_BOOT-unset}" in
  unset) ;;
  none|warm|cold) sim_boot=(--sim-boot "$HEAVY_BUILD_SIM_BOOT") ;;
  *) echo 'heavy-build: use HEAVY_BUILD_SIM_BOOT=none|warm|cold' >&2; exit 2 ;;
esac
watch_pid='' needs=''
while [ "$#" -gt 0 ]; do
  case "$1" in
    --watch-pid) [ "$#" -ge 2 ] || { echo 'heavy-build: --watch-pid needs a PID' >&2; exit 2; }; watch_pid="$2"; shift 2 ;;
    --needs) [ "$#" -ge 2 ] || { echo 'heavy-build: use --needs signing|device|private-inputs|simulator-gui' >&2; exit 2; }; needs="$2"; shift 2 ;;
    --) shift; break ;;
    *) break ;;
  esac
done
if [ "$#" -eq 0 ] || ! [[ "$timeout" =~ ^[0-9]+([.][0-9]+)?$ ]] ||
   { [ -n "$preferred_lane" ] && ! [[ "$preferred_lane" =~ ^heavy-lane-[1-9][0-9]*$ ]]; } ||
   { [ -n "$watch_pid" ] && ! [[ "$watch_pid" =~ ^[1-9][0-9]*$ ]]; } ||
   { [ -n "$build_log" ] && { [[ "$build_log" != /* ]] || ! [[ "$build_log" =~ \.(log|txt|out)$ ]]; }; }; then
  printf '%s\n' "$usage" >&2
  exit 2
fi
if [ -n "$watch_pid" ] && ! kill -0 "$watch_pid" 2>/dev/null; then
  echo "heavy-build: watched worker $watch_pid is gone" >&2; exit 143
fi
if [ -n "$build_log" ]; then
  node "$script_dir/lib/masking-scope.mjs" check-new-file "$build_log" || exit 2
fi
placement=auto
purpose='full-package build'
case "$needs" in
  '') ;;
  signing|device|private-inputs|simulator-gui) placement=local; purpose="$purpose needs=$needs" ;;
  *) echo 'heavy-build: use --needs signing|device|private-inputs|simulator-gui' >&2; exit 2 ;;
esac
case "${HEAVY_BUILD_PLACE:-auto}" in
  auto) ;;
  local) [ "$placement" = local ] || { echo 'heavy-build: replace HEAVY_BUILD_PLACE=local with heavy-build.sh --needs signing|device|private-inputs|simulator-gui -- COMMAND' >&2; exit 2; } ;;
  *) echo 'heavy-build: unset HEAVY_BUILD_PLACE and provide a portable recipe or use heavy-build.sh --needs REASON -- COMMAND' >&2; exit 2 ;;
esac
if [ "$placement" = auto ] && [ -n "$preferred_lane" ]; then
  echo 'heavy-build: unset HEAVY_BUILD_LANE for portable builds; a main lane pin requires heavy-build.sh --needs REASON -- COMMAND' >&2; exit 2
fi
mini2_input=() runners='' devbox_artifact=()
if [ -n "${HEAVY_BUILD_DEVBOX_REPO:-}${HEAVY_BUILD_DEVBOX_COMMAND:-}${HEAVY_BUILD_DEVBOX_OUT:-}${HEAVY_BUILD_DEVBOX_REF:-}${HEAVY_BUILD_DEVBOX_ARTIFACT:-}" ]; then
  : "${HEAVY_BUILD_DEVBOX_REPO:?devbox recipe needs repository root}" "${HEAVY_BUILD_DEVBOX_COMMAND:?devbox recipe needs a command}" "${HEAVY_BUILD_DEVBOX_OUT:?devbox recipe needs an output directory}"
  [ -z "${HEAVY_BUILD_DEVBOX_ARTIFACT:-}" ] || devbox_artifact=(--artifact "$HEAVY_BUILD_DEVBOX_ARTIFACT")
  runners=devbox
fi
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
    *) echo 'heavy-build: mini2 recipe requires HEAVY_BUILD_NEED=cmake-native|xcode-ios-sim-compile|xcode-ios-device-compile-unsigned' >&2; exit 2 ;;
  esac
  runners="${runners:+$runners,}mini2"
fi
if [ "$placement" = auto ] && { [ -z "$runners" ] || [ -z "${HEAVY_BUILD_NEED:-}" ]; }; then
  echo 'heavy-build: portable builds require HEAVY_BUILD_NEED=CAP HEAVY_BUILD_DEVBOX_REPO=ROOT HEAVY_BUILD_DEVBOX_COMMAND=COMMAND HEAVY_BUILD_DEVBOX_OUT=DIR heavy-build.sh -- COMMAND (or configure the mini2 recipe); main-only builds use heavy-build.sh --needs REASON -- COMMAND' >&2; exit 2
fi
if [ "$placement" = auto ] && [[ ",${HEAVY_BUILD_NEED:-}," != *,xcode-ios-sim-compile,* ]] && [[ "${HEAVY_BUILD_SIM_BOOT:-none}" != none ]]; then
  echo 'heavy-build: a portable build with HEAVY_BUILD_SIM_BOOT=warm|cold requires HEAVY_BUILD_NEED=xcode-ios-sim-compile' >&2; exit 2
fi
if [ "$placement" = local ] && [ -n "$runners" ]; then
  echo 'heavy-build: omit remote recipe variables when using heavy-build.sh --needs REASON -- COMMAND' >&2; exit 2
fi
child='' watcher='' spawning=0 acquiring=0 acquiring_id='' output='' modern=1 build_held=0 lane_held=0 lane='' cancel_status=0 returning=0
dynamic_bind='' dispatch_fifo='' remote_running=0 local_candidate=0 lease_kept=0
holds_lease() {
  [ -f "$1" ] && grep -Fxq "$(printf 'by\t%s' "$by")" "$1" && grep -Fxq "$(printf 'pid\t%s' "$$")" "$1"
}
stop_group() {
  [ -n "$1" ] || return 0
  kill -TERM -- "-$1" 2>/dev/null || true
  if [ "$remote_running" = 1 ] && [ "$1" = "$child" ]; then
    wait "$1" 2>/dev/null
    # devbox-run exits 76 when its stop left a lease held; keep that visible.
    case "$?" in
      76) lease_kept=1 ;;
      # The interrupted wait reaped the runner but lost its status. After the
      # handoff the runner returns the lease itself, so ask the lease instead.
      -1|127) if [ -e "$output.handoff" ] && holds_lease "$RES_DIR/locks/${devbox_lease:-}.d/info"; then lease_kept=1; fi ;;
    esac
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
  # A cancelled asynchronous launcher can inherit EXIT before exec. Only
  # the shell whose PID owns the lease may return it (Bash 3 has no BASHPID).
  [ "${BASHPID:-$(exec /bin/sh -c 'printf "%s" "$PPID"')}" = "$$" ] || return "$status"
  [ "$cancel_status" -eq 0 ] || status="$cancel_status"
  if [ "$spawning" -eq 1 ] && [ -z "$child" ]; then child="${!:-}"; fi
  # A trapped signal can make wait reap a child yet lose its status. Waiting for
  # that child again blocks until every other child exits, so tell the watcher to
  # stop, end the workload, and only then wait for the watcher.
  [ -z "$watcher" ] || kill -TERM -- "-$watcher" 2>/dev/null || true
  stop_group "$child"
  stop_group "$watcher"
  [ "$lease_kept" -eq 0 ] || status=76
  [ -z "$dispatch_fifo" ] || rm -f "$dispatch_fifo"
  # The capture child masks before every write, including interrupted runs.
  # Never re-open a caller-named file here: it may predate this invocation.
  # Return by ownership even if interrupted before acquisition reports success.
  if [[ ",$runners," = *,mini2,* ]] && { [ -z "$output" ] || ! grep -q '^machine=\(main\|devbox:\)' "$output"; }; then
    "$res" mini2 cancel-unbound --by "$by" --pid "$$" || status=1
  fi
  if [[ ",$runners," = *,devbox,* ]] && [ -n "$output" ] && [ ! -e "$output.handoff" ]; then
    # The runner is responsible only after it hands the claim to a shard.
    # Before then no remote workload can exist; recover even if stdout was interrupted.
    for info in "$RES_DIR"/locks/devbox-cn-*.d/info; do
      holds_lease "$info" || continue
      slot=${info%/info}; slot=${slot##*/}; "$res" return "${slot%.d}" --by "$by" || status=1
    done
  fi
  if [ "$modern" -eq 1 ] && [ "$local_candidate" -eq 1 ] &&
     { [ -z "$output" ] || ! grep -q '^machine=\(devbox:\|mini2 \)' "$output"; }; then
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
  [ -z "$output" ] || rm -f "$output" "$output.err" "$output.handoff"
  exit "$status"
}
wrapper_signal() {
  [ "$cancel_status" -ne 0 ] || cancel_status="$1"
  # Finish the controller return and clear ownership before cancellation can
  # enter EXIT cleanup. Otherwise a successful return can be sent twice.
  [ "$returning" -eq 0 ] || return 0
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
  "$res" "$@" --by "$by" --project "$project" --for "$purpose" --task "$task" --pid "$$" >"$output" &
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
      # Every lane attempt has finished without a claim. Release the build
      # without leaving stale acquisition/ownership flags visible to a signal.
      acquiring=0
      returning=1
      "$res" return heavy-build --by "$by"; status=$?
      [ "$status" -ne 0 ] || build_held=0
      returning=0
      [ "$cancel_status" -eq 0 ] || exit "$cancel_status"
      [ "$status" -eq 0 ] || return "$status"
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
if [ "$placement" = local ] && [[ "$capability" != *dynamic-local* ]] && [[ "${HEAVY_BUILD_SIM_BOOT:-none}" != none ]]; then
  echo 'heavy-build: this main-mini controller cannot reserve a simulator boot; unset HEAVY_BUILD_SIM_BOOT' >&2; exit 2
fi
if [ "$modern" -eq 1 ]; then
  args=(wait-build --timeout "$timeout")
  if [ "$placement" = auto ]; then
    args=(claim-any --timeout "$timeout" --wrapper --profile "${HEAVY_BUILD_PROFILE:-heavy}" --build-runners "$runners")
    if [ "$runners" = mini2 ]; then
      args+=(--os darwin --disk-gib "${HEAVY_BUILD_DISK_GIB:-16}")
    elif [ -n "${HEAVY_BUILD_DISK_GIB:-}" ]; then
      args+=(--disk-gib "$HEAVY_BUILD_DISK_GIB")
    fi
  elif [[ "$capability" = *dynamic-local* ]]; then
    args+=(--wrapper)
    [ -z "${HEAVY_BUILD_PROFILE:-}" ] || args+=(--profile "$HEAVY_BUILD_PROFILE")
  fi
  if [ "$placement" = auto ] || [[ "$capability" = *dynamic-local* ]]; then
    [ -z "${HEAVY_BUILD_CORES:-}" ] || args+=(--cores "$HEAVY_BUILD_CORES")
    [ -z "${HEAVY_BUILD_MEM_GIB:-}" ] || args+=(--mem-gib "$HEAVY_BUILD_MEM_GIB")
    args+=(${sim_boot[@]+"${sim_boot[@]}"})
  fi
  [ -z "${HEAVY_BUILD_NEED:-}" ] || args+=(--need "$HEAVY_BUILD_NEED")
  [ -z "$preferred_lane" ] || args+=(--lane "$preferred_lane")
  acquiring=1
  local_candidate=1
  run_wait "${args[@]}" || exit $?
  remote_lease=$(sed -n 's/^machine=mini2 lease=\(mini2-exec-[1-9][0-9]*\)$/\1/p' "$output")
  if [ -n "$remote_lease" ]; then
    [[ ",$runners," = *,mini2,* ]] || exit 1
    acquiring=0
    remote_running=1
    spawning=1
    node "$script_dir/mini2-run.mjs" --parent-lease "$remote_lease" --by "$by" --project "$project" --task "$task" \
      "${mini2_input[@]}" \
      --out "$HEAVY_BUILD_MINI2_OUT" --artifact "$HEAVY_BUILD_MINI2_ARTIFACT" --need "$HEAVY_BUILD_NEED" ${sim_boot[@]+"${sim_boot[@]}"} \
      --disk-gib "${HEAVY_BUILD_DISK_GIB:-16}" --timeout "${HEAVY_BUILD_MINI2_TIMEOUT:-10}" -- "$HEAVY_BUILD_MINI2_COMMAND" &
    child=$!; spawning=0
    wait "$child"; status=$?; child=''
    if [ -n "$build_log" ] && [ -f "$HEAVY_BUILD_MINI2_OUT/build.log" ] && ! [ "$HEAVY_BUILD_MINI2_OUT/build.log" -ef "$build_log" ]; then
      cp "$HEAVY_BUILD_MINI2_OUT/build.log" "$build_log" || exit 1
    fi
    exit "$status"
  fi
  devbox_lease=$(sed -n 's/^machine=devbox:[A-Za-z0-9.-]* lease=\(devbox-cn-[A-Za-z0-9_.-]*\)$/\1/p' "$output")
  if [ -n "$devbox_lease" ]; then
    [[ ",$runners," = *,devbox,* ]] || exit 1
    acquiring=0; remote_running=1
    pool=devbox-cn
    [ "${HEAVY_BUILD_PROFILE:-heavy}" != light ] || pool=devbox-cn-light
    spawning=1
    RES_COMMAND="$res" node "$script_dir/devbox-run.mjs" --parent-slot "$devbox_lease" --parent-by "$by" --handoff-file "$output.handoff" \
      --project "$project" --task "$task" --repo "$HEAVY_BUILD_DEVBOX_REPO" --ref "${HEAVY_BUILD_DEVBOX_REF:-worktree}" \
      --pool "$pool" --out "$HEAVY_BUILD_DEVBOX_OUT" --need "$HEAVY_BUILD_NEED" \
      ${devbox_artifact[@]+"${devbox_artifact[@]}"} -- "$HEAVY_BUILD_DEVBOX_COMMAND" &
    child=$!; spawning=0
    wait "$child"; status=$?
    # Record a kept lease before forgetting the runner: a signal during the log
    # copy below must not replace 76.
    [ "$status" -ne 76 ] || lease_kept=1
    child=''
    if [ -n "$build_log" ] && [ -f "$HEAVY_BUILD_DEVBOX_OUT/shard-1.log" ] && ! [ "$HEAVY_BUILD_DEVBOX_OUT/shard-1.log" -ef "$build_log" ]; then
      cp "$HEAVY_BUILD_DEVBOX_OUT/shard-1.log" "$build_log" || exit 1
    fi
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
  # Only the admitted workload gets the placement/inspection claim marker.
  export RES_CLAIM_ID="${dynamic_bind:-$lane}"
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
# Cleanup terminates descendants before releasing the pair and reaps the watcher.
exit "$status"
