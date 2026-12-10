#!/bin/sh
set -eu
umask 077
prefix=$(CDPATH= cd -- "$(/usr/bin/dirname -- "$0")/.." && pwd -P)
IFS= read -r cursor_state < "$prefix/state-path"
test -d "$cursor_state" || { echo 'Cursor state directory is unavailable' >&2; exit 1; }
exec /usr/bin/env -i PATH="/opt/homebrew/bin:/opt/homebrew/sbin:/usr/bin:/bin:/usr/sbin:/sbin" TERM="${TERM:-xterm-256color}" \
  CURSOR_CONFIG_DIR="$cursor_state" XDG_CONFIG_HOME="$prefix/xdg/config" XDG_DATA_HOME="$prefix/xdg/data" \
  XDG_STATE_HOME="$prefix/xdg/state" XDG_CACHE_HOME="$prefix/xdg/cache" TMPDIR="$prefix/tmp/" \
  "$prefix/versions/2026.12.02-8b70b6c/cursor-agent" --disable-auto-update "$@"
