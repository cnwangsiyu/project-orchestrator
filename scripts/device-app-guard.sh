#!/bin/bash
# Guard shared-device app operations using the res-owned app registry.  It does
# not probe devices: callers pass the identity they observed with their own
# read-only platform command before stopping, uninstalling, or installing.
set -euo pipefail

usage() {
  echo 'usage: device-app-guard.sh --device ID --bundle BID --project P --expect-name NAME --actual-name NAME|- --actual-version VERSION|- [--operation install | --pending-test-sha256 SHA256 | --prepared-reclaim-sha256 SHA256 --reclaim-owner OWNER --reclaim-task TASK]' >&2
  exit 2
}

device= bundle= project= expected= actual_name= actual_version= operation= pending_test_sha= reclaim_sha= reclaim_owner= reclaim_task=
while [ "$#" -gt 0 ]; do
  [ "$#" -ge 2 ] || usage
  case "$1" in
    --device) device="$2" ;;
    --bundle) bundle="$2" ;;
    --project) project="$2" ;;
    --expect-name) expected="$2" ;;
    --actual-name) actual_name="$2" ;;
    --actual-version) actual_version="$2" ;;
    --operation) operation="$2" ;;
    --pending-test-sha256) pending_test_sha="$2" ;;
    --prepared-reclaim-sha256) reclaim_sha="$2" ;;
    --reclaim-owner) reclaim_owner="$2" ;;
    --reclaim-task) reclaim_task="$2" ;;
    *) usage ;;
  esac
  shift 2
done
[ -n "$device" ] && [ -n "$bundle" ] && [ -n "$project" ] && [ -n "$expected" ] && [ -n "$actual_name" ] && [ -n "$actual_version" ] || usage
if [ -n "$reclaim_sha$reclaim_owner$reclaim_task" ]; then
  [ -n "$reclaim_sha" ] && [ -n "$reclaim_owner" ] && [ -n "$reclaim_task" ] && [ -z "$pending_test_sha" ] || usage
fi
if [ -n "$operation" ]; then
  [ "$operation" = install ] && [ -z "$pending_test_sha$reclaim_sha$reclaim_owner$reclaim_task" ] || usage
fi
[ "$actual_name" != - ] || [ "$actual_version" = - ] || { echo 'DEVICE-APP-GUARD REFUSED: absent app must use actual-name/version -' >&2; exit 3; }
[ "$actual_version" != - ] || [ "$actual_name" = - ] || { echo 'DEVICE-APP-GUARD REFUSED: absent app must use actual-name/version -' >&2; exit 3; }

scripts=$(cd "$(dirname "$0")" && pwd -P)
res="${DEVICE_APP_RES:-$scripts/res/res}"
# The list response uses canonical ownership names, including nested loan data.
shared=${RES_DIR:-$HOME/.claude/orchestrator/_shared}
if [ -e "$shared/project-aliases.json" ] || [ -L "$shared/project-aliases.json" ]; then
  helper="$scripts/project-alias.mjs"
  project=$(node "$helper" resolve "$shared" "$project") || exit 2
  if [ -n "$reclaim_owner" ]; then reclaim_owner=$(node "$helper" resolve "$shared" "$reclaim_owner") || exit 2; fi
fi
check=$("$res" device-app check --device "$device" --bundle "$bundle" --project "$project" --expect-name "$expected" 2>&1) || true
case "$check" in
  OWNED-BY-YOU)
    if [ -n "$pending_test_sha" ]; then
      if "$res" device-app list --device "$device" 2>/dev/null | node -e '
const [bundle, project, expected, actualName, actualVersion, sha] = process.argv.slice(1);
const row = JSON.parse(require("fs").readFileSync(0, "utf8")).find(value => value.bundle === bundle);
const loan = row?.replacement;
if (!(row?.project === project && row.name === expected && loan?.phase === "pending"
  && loan.owner === project && loan.project === project && loan.approvedBy === project
  && loan.task === row.task && loan.approvedCard && loan.original
  && loan.name === actualName && loan.version === actualVersion
  && /^[a-f0-9]{64}$/.test(sha) && loan.sha256 === sha)) process.exit(3);
' "$bundle" "$project" "$expected" "$actual_name" "$actual_version" "$pending_test_sha"; then
        echo "DEVICE-APP-GUARD PASS: $project owns recorded pending test APK for $bundle ($actual_name $actual_version)"
        exit 0
      fi
      echo 'DEVICE-APP-GUARD REFUSED: observed APK does not match the pending same-project replacement' >&2
      exit 3
    fi
    if [ -n "$reclaim_sha" ]; then
      if "$res" device-app list --device "$device" 2>/dev/null | node -e '
const [bundle, borrower, expected, actualName, actualVersion, sha, owner, task] = process.argv.slice(1);
const row = JSON.parse(require("fs").readFileSync(0, "utf8")).find(value => value.bundle === bundle);
const loan = row?.replacement, reclaim = row?.reclaim;
if (!(row?.project === borrower && row.name === expected && loan?.phase === "active" && loan.owner === owner
  && reclaim?.project === owner && reclaim.task === task && reclaim.borrower === borrower && reclaim.borrowerTask === row.task
  && reclaim.name === actualName && reclaim.version === actualVersion
  && /^[a-f0-9]{64}$/.test(sha) && reclaim.sha256 === sha)) process.exit(3);
' "$bundle" "$project" "$expected" "$actual_name" "$actual_version" "$reclaim_sha" "$reclaim_owner" "$reclaim_task"; then
        echo "DEVICE-APP-GUARD PASS: $reclaim_owner can retry the prepared reclaim for $bundle ($actual_name $actual_version)"
        exit 0
      fi
      echo 'DEVICE-APP-GUARD REFUSED: observed app does not match the prepared reclaim' >&2
      exit 3
    fi
    # Recheck ownership and compare both names against the same registry row.
    registered=$("$res" device-app list --device "$device" 2>/dev/null | node --input-type=module -e '
import fs from "node:fs";
import { pathToFileURL } from "node:url";
const [scripts, device, bundle, project, expected, actual, operation] = process.argv.slice(1);
const { registeredAppNameMatches } = await import(pathToFileURL(scripts + "/res/device-app-names.mjs"));
const row = JSON.parse(fs.readFileSync(0, "utf8")).find(value => value.bundle === bundle);
if (!row) process.exit(3);
const matches = name => registeredAppNameMatches(device, bundle, project, row, name);
const empty = operation === "install" && actual === "-";
const pass = matches(expected) && (empty ? !row.replacement && !row.reclaim : matches(actual));
process.stdout.write(`${pass ? "MATCH" : "MISMATCH"}\n${row.version}`);
' "$scripts" "$device" "$bundle" "$project" "$expected" "$actual_name" "$operation") || registered=
    match=${registered%%$'\n'*}; registered_version=${registered#*$'\n'}
    if [ "$operation" = install ] && [ "$actual_name" = - ]; then
      if [ "$match" = MATCH ]; then
        echo "DEVICE-APP-GUARD PASS: $project owns the empty install slot for $bundle"
        exit 0
      fi
      echo 'DEVICE-APP-GUARD REFUSED: empty install needs a verified own claim without a pending transfer' >&2
      exit 3
    fi
    normalize_version() {
      if [[ "$1" =~ ^([^/]+)\ \(([^/\(\)]+)\)$ ]]; then
        printf '%s/%s' "${BASH_REMATCH[1]}" "${BASH_REMATCH[2]}"
      else
        printf '%s' "$1"
      fi
    }
    if [ "$match" = MATCH ] && [ "$(normalize_version "$actual_version")" = "$(normalize_version "$registered_version")" ]; then
      echo "DEVICE-APP-GUARD PASS: $project owns $bundle ($actual_name $actual_version)"
      exit 0
    fi
    echo "DEVICE-APP-GUARD REFUSED: observed $actual_name $actual_version does not match registered $expected $registered_version" >&2
    exit 3
    ;;
  UNREGISTERED)
    if [ -z "$reclaim_sha" ] && [ "$actual_name" = - ] && [ "$actual_version" = - ]; then
      echo "DEVICE-APP-GUARD PASS: $bundle is unregistered and not installed"
      exit 0
    fi
    echo "DEVICE-APP-GUARD REFUSED: $bundle is unregistered but installed as $actual_name $actual_version; stop and report ownership" >&2
    exit 3
    ;;
  OWNED-BY-OTHER*)
    echo "DEVICE-APP-GUARD REFUSED: $check; stop and report to both orchestrators" >&2
    exit 3
    ;;
  *)
    echo "DEVICE-APP-GUARD REFUSED: could not verify registry: $check" >&2
    exit 3
    ;;
esac
