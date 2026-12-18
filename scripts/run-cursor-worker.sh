#!/bin/sh
set -eu
umask 077
prefix=$(CDPATH= cd -- "$(/usr/bin/dirname -- "$0")/.." && pwd -P)
case "${1:-}" in --help|-h) test -r "$prefix/state-path" || { echo 'Usage: run-cursor-worker.sh [cursor-agent arguments] (installed wrapper; needs state-path next to it)'; exit 0; } ;; esac
IFS= read -r cursor_state < "$prefix/state-path"
test -d "$cursor_state" || { echo 'Cursor state directory is unavailable' >&2; exit 1; }
cursor_path=/opt/homebrew/bin:/opt/homebrew/sbin:/usr/bin:/bin:/usr/sbin:/sbin
set -- "$prefix/versions/2026.12.02-8b70b6c/cursor-agent" --disable-auto-update "$@"
# Keep the installed login wrapper isolated. The kit's one-shot launcher
# forwards only its own shell bootstrap and fixed Git defaults. Apple's Bash
# skips BASH_ENV at its first shell level, so seed SHLVL after env -i.
if [ "${KIT_WORKER_HYGIENE:-}" = 1 ] && [ -n "${KIT_WORKER_PROCESS_SCOPE:-}" ]; then
  set -- SHLVL=1 "BASH_ENV=$BASH_ENV" "ZDOTDIR=$ZDOTDIR" "KIT_WORKER_NODE=$KIT_WORKER_NODE" \
    "KIT_WORKER_PYTHON=$KIT_WORKER_PYTHON" KIT_WORKER_HYGIENE=1 KIT_WORKER_SHELL_ACTIVE=0 \
    "KIT_WORKER_PROCESS_SCOPE=$KIT_WORKER_PROCESS_SCOPE" \
    GIT_CONFIG_COUNT=2 GIT_CONFIG_KEY_0=maintenance.auto GIT_CONFIG_VALUE_0=false \
    GIT_CONFIG_KEY_1=gc.auto GIT_CONFIG_VALUE_1=0 "$@"
  if [ "${GIT_NO_LAZY_FETCH:-}" = 1 ]; then set -- GIT_NO_LAZY_FETCH=1 "$@"; fi
  cursor_path="$ZDOTDIR/bin:$cursor_path"
fi
exec /usr/bin/env -i "PATH=$cursor_path" "TERM=${TERM:-xterm-256color}" \
  CURSOR_CONFIG_DIR="$cursor_state" XDG_CONFIG_HOME="$prefix/xdg/config" XDG_DATA_HOME="$prefix/xdg/data" \
  XDG_STATE_HOME="$prefix/xdg/state" XDG_CACHE_HOME="$prefix/xdg/cache" TMPDIR="$prefix/tmp/" "$@"
