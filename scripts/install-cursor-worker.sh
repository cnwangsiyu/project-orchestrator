#!/bin/sh
set -eu
umask 077
if [ "$#" -ne 1 ]; then
  echo 'usage: install-cursor-worker.sh <pilot cursor-install>' >&2
  exit 2
fi
scripts=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)
pilot=$(CDPATH= cd -- "$1" && pwd -P)
version=2026.12.02-8b70b6c
payload="$pilot/share/cursor-agent/versions/$version"
test -x "$payload/cursor-agent"
test -d "$pilot/state"
shared=${RULES_SHARED:-"${ORCH_ROOT:-"$HOME/.claude/orchestrator"}/_shared"}
mkdir -p "$shared"
shared=$(CDPATH= cd -- "$shared" && pwd -P)
target="$shared/cursor-worker"
mkdir "$target"
trap 'if [ ! -f "$target/lane.json" ]; then rm -rf -- "$target"; fi' EXIT
mkdir -p "$target/bin" "$target/versions/$version" "$target/tmp" \
  "$target/xdg/config" "$target/xdg/data" "$target/xdg/state" "$target/xdg/cache"
# Copy the pinned distribution, omitting dotfiles and runtime directories.
cp -p "$payload"/*.js "$payload"/*.cjs "$payload"/*.LICENSE.txt "$payload"/*.mp4 "$payload"/*.node \
  "$payload/package.json" "$payload/cursor-agent" "$payload/node" "$payload/rg" \
  "$payload/crepectl" "$payload/cursorsandbox" "$payload/cursor-askpass" "$payload/spawn-helper" \
  "$payload/cursor-agent-sea" "$payload/cursor-agent-worker-sea" "$target/versions/$version/"
cp -Rp "$payload/node_modules" "$target/versions/$version/"
install -m 700 "$scripts/run-cursor-worker.sh" "$target/bin/run-cursor"
printf '%s\n' "$pilot/state" > "$target/state-path"
test "$("$target/bin/run-cursor" --version)" = "$version"
printf '%s\n' '{"concurrency":4,"cooldownMinutes":30}' > "$target/lane.json.tmp"
mv "$target/lane.json.tmp" "$target/lane.json"
printf 'Installed Cursor %s at %s\n' "$version" "$target"
