#!/bin/bash
# launchd entry: default dry; no live job installed by this repository.
set -euo pipefail
case "${1:-}" in
  --help|-h)
    printf '%s\n' 'usage: resource-cleanup.sh [inventory options]; MINI_CLEANUP_MODE=dry (default) or apply (no arguments)'
    exit 0 ;;
esac
BASE=$(cd -- "$(dirname -- "$0")" && pwd -P)
exec /bin/bash "$BASE/resource-cleanup/mini-nightly-cleanup.sh" "$@"
