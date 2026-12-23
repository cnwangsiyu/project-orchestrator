#!/bin/bash
# Hourly backlog pass; the live runner remains the first archive writer.
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd -P)
shared=${RULES_SHARED:-"$HOME/.claude/orchestrator/_shared"}
export RULES_SHARED="$shared" RES_DIR="$shared"
export PATH="${DEVBOX_ARCHIVE_BIN:-$HOME/.local/bin}:/opt/homebrew/bin:/usr/local/bin:$PATH"
# It is safe to stage or load the LaunchAgent before the owner opts in.
[[ -f "$shared/archive/sweep.enabled" && ! -L "$shared/archive/sweep.enabled" ]] || exit 0
umask 077
exec python3 "$here/devbox-archive-sweep.py" "$@"
