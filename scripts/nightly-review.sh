#!/bin/zsh -l
# launchd entrypoint; the deadline is a notification, never a worker timeout.
# Installation and deadline-check template: references/nightly-review.md, Schedule.
set -u
export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
if [ -s "$HOME/.nvm/nvm.sh" ]; then . "$HOME/.nvm/nvm.sh" >/dev/null 2>&1; nvm use default >/dev/null 2>&1 || true; fi
# The reading of memory, boards and ledgers uses the same schedule. This only starts its worker; a failure is recorded
# and the morning delivery falls back to the script's list.
if (( $# == 0 )) && [[ "${NIGHTLY_MODE:-auto}" == auto ]]; then node "${0:A:h}/state-review.mjs" run || true; fi
# So do the suites that moved from a Mac to devboxes: once a night on mini2, when nobody else needs it. It returns at once.
if (( $# == 0 )) && [[ "${NIGHTLY_MODE:-auto}" == auto ]]; then node "${0:A:h}/night-suites.mjs" start || true; fi
exec node "${0:A:h}/nightly-review.mjs" "$@"
