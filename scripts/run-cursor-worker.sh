#!/bin/sh
set -eu
umask 077
prefix=$(CDPATH= cd -- "$(/usr/bin/dirname -- "$0")/.." && pwd -P)
agent_dir="$prefix/versions/2026.12.02-8b70b6c"
node_dir=${ORCHESTRATOR_NODE_BIN_DIR:-$agent_dir}
case "$node_dir" in /*) ;; *) node_dir="$agent_dir" ;; esac
IFS= read -r cursor_state < "$prefix/state-path"
test -d "$cursor_state" || { echo 'Cursor state directory is unavailable' >&2; exit 1; }
exec /usr/bin/env -i PATH="$node_dir:/usr/bin:/bin:/usr/sbin:/sbin" TERM="${TERM:-xterm-256color}" \
  CURSOR_CONFIG_DIR="$cursor_state" XDG_CONFIG_HOME="$prefix/xdg/config" XDG_DATA_HOME="$prefix/xdg/data" \
  XDG_STATE_HOME="$prefix/xdg/state" XDG_CACHE_HOME="$prefix/xdg/cache" TMPDIR="$prefix/tmp/" \
  "$agent_dir/cursor-agent" --disable-auto-update "$@"
