# Shared mobile device cookbook

Use [device profiles](device-profiles.json) for the last recorded OS, physical host, capability flags, restrictions and evidence. The live `res` registry supplies the serial or UDID. A hardware reassignment between the two Macs is a profile `host` change. The main mini can dispatch to mini2 through the existing identity-checked cable SSH route. Package paths are absolute on the device host. Plans and named evidence paths refer to the machine invoking `res device`.

## Take a lease and check readiness

Route workers that will lease or operate a physical or remote device with
`route.mjs build-run --needs-device` (or the task's normal category). This
selects `danger-full-access` so the worker can reach ADB, usbmuxd or the remote
transport; it does not grant device approval or a lease. Use `--needs-res`
without `--needs-device` for bounded resource queries and non-device holds.

If `res status` or `res take` reports `adb unavailable`, check Android
platform-tools or pin an executable with `RES_ADB`. `adb server unreachable`
means the binary was found but could not list devices; check the caller's
sandbox and the server. `not seen` means the transport listed devices without
the registered serial or UDID.

Use the project’s guarded executor to confirm continuous idle and all promised releases. For one owned-build test, let the command take and return its own lease (it does not wait for a busy phone):

```sh
res device run-test "$device" --bundle "$bundle" --artifact /absolute/Demo.app \
  --tap 'id:start-test' --screenshot /absolute/new-result.png
```

The launcher supplies worker identity where available. Otherwise set `RES_DEVICE_BY`, `RES_DEVICE_PROJECT` and `RES_DEVICE_TASK` once, or pass `--by`, `--project` and `--task`. `run-test` verifies the registered owner, computes the artifact digest (optionally check `--sha256 DIGEST`), installs, verifies developer launch on iOS, launches, then performs requested steps. `--tap` accepts `id:ID`, `text:LABEL`, `desc:LABEL` or `X,Y`. `--terminate` stops the app at the end. Each step starts after the previous readback; the single JSON result includes completed steps, first failed step if any, and lease return status. Do not enqueue a fallback launch.

For multiple standalone commands, take from a long-lived wrapper with `res take "$device" --by "$RES_DEVICE_BY" --project "$RES_DEVICE_PROJECT" --task "$RES_DEVICE_TASK" --pid "$$" --until +90m --for 'own test app acceptance'`; return it on every exit. Never claim a personal/unqualified device. Under the live lease:

```sh
res device install "$device" --bundle "$bundle" --artifact /absolute/Demo.app
res device launch "$device" --bundle "$bundle"
res device tap "$device" --bundle "$bundle" --element-id start-test
res device text "$device" --bundle "$bundle" --value 'sample input'
res device screenshot "$device" --bundle "$bundle" --out /absolute/new-screen.png
res device logs "$device" --bundle "$bundle" --seconds 5 --out /absolute/new-test.log
```

Use `--element-text`, `--element-desc`, or `--x N --y N` instead of `--element-id`. Install already-signed `.app`/`.ipa` on iOS or a single `.apk` on Android. Input requires the exact foreground app and an unambiguous target; type only into a focused non-private editable field. Registry ownership can be from an earlier task or lease. No UI card, selector list or prior kit install is required.

On Android, use these commands under the lease for a registered app owned by your project that is not protected or an account app. No `--approved-card` is needed:

```sh
res device ui-dump s21 --bundle "$bundle" --task-dir "$task_dir" --out "$task_dir/owned-ui.xml"
res device tap s21 --bundle "$bundle" --element-id "$bundle:id/start_test"
res device tap s21 --bundle "$bundle" --element-text 'Start test'
res device tap s21 --bundle "$bundle" --element-desc 'Start test button'
res device text s21 --bundle "$bundle" --value 'sample input'
res device keyevent s21 --bundle "$bundle" --key BACK
```

The dump includes text and descriptions from the app's focused window, not from other packages. `FOREIGN_FOCUS` names the other focused package and writes no XML. Keep the dump in the matching task directory. Standalone keys are `HOME`, `POWER` and `BACK`; use `text --submit` to send Enter after typing. `dumpsys` (allowed services only) and `dismiss-debug-dialog` also work without a card for the same owned app. The account-app diagnostic rules below are unchanged.

`--thermal` enables the performance gate. S21 uses battery temperature ≤29.5°C. iOS uses the worst observed xctrace thermal interval in the sample window and requires state <2. Unknown readings fail the thermal gate. On iOS 16, the lock query may yield `UNVERIFIED` even after a successful wake. Use `preflight --wake --out FILE` to attempt the owned app wake in the readiness view. A fresh calibrated `--observe` with `foregroundActive: true` and its exact `foregroundBundle` can satisfy legacy readiness. The kit separates link state, lock state, black pixels, own process and app ownership.

Use `res device run ID --plan PATH` for a JSON array of argument arrays, such as:

```json
[
  ["install", "--bundle", "com.example.demo", "--name", "Demo", "--artifact", "/task/demo.apk", "--sha256", "<pinned digest>"],
  ["launch", "--bundle", "com.example.demo", "--name", "Demo"],
  ["screenshot", "--out", "/task/evidence/screen.png"]
]
```

Every step shares the current lease, host and app guard. A failure cancels the remaining entries and reports the failed step and cancellation count. Perform owned cleanup in a separate guarded call. Use a fresh evidence path per attempt. The kit retries only a recognized transient failure on a probe, or clearly diagnosed CoreDevice launch contention. A failed or ambiguous install or launch is a gate for any downstream app action.

Standalone Android `logs` and `screenrecord` are passive: multiple captures can run alongside `screenshot`, allowed `dumpsys` reads, and approved app mutations such as `open-url`, `launch`, `tap`, `text` and `keyevent`, only for the same holder, project, task and lease generation. Every invocation retains its lease and app checks. Mutations are exclusive against other mutations, screenshot and dumpsys. A screenshot shares the transport only while screen readiness requires reads. If it needs to wake or dismiss an insecure lock, it releases the shared lock and attempts full exclusivity immediately, then repeats ownership and readiness checks before changing state. If the lock is busy, it fails fast with `DEVICE_BUSY`, `reason: readiness-needs-exclusive`, and the holder action, mode and start time; retry after that holder finishes. Other transport contention retains the 15-second wait and reports the same holder fields in its error and receipt. The lock metadata records each active holder next to the lease generation. Other actions, ownership handoffs, and entire `run` plans hold a fully exclusive device transport lock, with the current plan step named in the metadata. iOS keeps cold DVT, managed WDA startup and app mutations exclusive. Standalone iOS `logs` uses a single syslog relay lane and can overlap only with reads through an already-bound WDA session (see below). Live captures keep lock descriptors only in the controller and capture supervisor; native tools and their daemons receive no lock descriptors. Android starts its ADB server before taking the transport lock. Captures retain their locks until native work exits and cancel on lease loss or replacement. Screen recording keeps its native connection during ordinary interruption to stop its recorder and read back cleanup; its device supervisor also enforces a cleanup deadline if the controller dies.

## Interact with an owned test app

These commands use the current lease and infer the registered display name. New interactions are for **non-account** apps only; the existing account-app verbs and cards are unchanged. Use the shared registered WDA runner on iOS (distinct from the target); Android uses the focused app window and UiAutomator. No Appium server or new approval step.

A selector is **`id:VALUE`, `text:VALUE` or `desc:VALUE`**, exact and case-sensitive. Android maps these to resource-id (use the full id shown), text and content-desc; iOS maps them to WDA name, label and label. Gestures and field operations need one visible enabled match; visibility checks accept any visible match. Gesture endpoints can instead be `X,Y` (Android pixels, iOS WDA points). Quote arguments containing spaces.

```sh
res device snapshot "$device" --bundle "$bundle" --out "$PWD/before.png"
res device swipe "$device" --bundle "$bundle" --from 120,420 --to 120,160
res device long-press "$device" --bundle "$bundle" --at 'desc:Start' --duration 800
res device drag "$device" --bundle "$bundle" --from id:source --to id:destination
res device scroll-until-visible "$device" --bundle "$bundle" --selector 'text:Finish'
res device text "$device" --bundle "$bundle" --selector id:field --value '你好'
res device clear "$device" --bundle "$bundle" --selector id:field
res device press "$device" --bundle "$bundle" --key enter
res device wait-for "$device" --bundle "$bundle" --selector 'text:Finish:15'
res device assert-visible "$device" --bundle "$bundle" --selector id:field
res device assert-text "$device" --bundle "$bundle" --value 'Finish'
res device run-test "$device" --bundle "$bundle" --artifact "$artifact" \
  --wait-for 'id:result:15' --assert-visible id:field --assert-text 'Finish'
```

`snapshot` returns the PNG path, `focus: {bundle, window}` (Android window ID or the unique visible iOS accessibility window; `null` if WDA cannot distinguish one) and `hierarchy`: nodes in display-tree order with parent indices, selectors and bounds `[left,top,right,bottom]`. Protected field values are omitted. With no `--out`, the kit picks a new PNG in the worker task directory or current directory. Scroll defaults to an upward swipe in the app viewport, at most 8 times; override with `--from`, `--to` and `--max-swipes 1..50`. Gesture duration is in milliseconds. `press` supports `home`/`enter` on both platforms and `back` on Android. It never maps iOS back to an arbitrary control.

On Android, owned-app `ui-dump` and `snapshot` first use the gated wake and insecure-keyguard dismissal; `screenReadiness` records actions and readback. `KEYGUARD` means the lock is secure, unresolved, or still present. No unlock input is sent to a secure lock. If UIAutomator times out or reports that the app never became idle, the kit retries once with `dump --compressed`. If that also fails, it requests the focused activity's native **View Hierarchy** from `dumpsys activity` for that exact component, not a device-wide dump. `hierarchyInfo.source` is `uiautomator`, `uiautomator-compressed` or `activity-view`. The last source is degraded: class names, parentage and available resource IDs only, not text or screen coordinates. `NOT_IDLE` without an artifact means no usable fallback. A tree whose only exposed leaf is a WebView still returns its file, with `hierarchyInfo.reason: WEBVIEW_OPAQUE`; use the screenshot and the existing coordinate `tap`, not a guessed child selector. Account-card dumps and input selectors do not use the degraded source.

Android `tap`, `text` and `keyevent` accept `--out FILE` for a JSON receipt, e.g. `res device tap s21 --bundle "$bundle" --x 90 --y 1045 --out "$task_dir/tap.json"`. Use a new file. The kit reserves it before input and writes the same JSON it prints, including timestamps or a dispatched action's failure status. This is not a screenshot; `ui-dump --out` still writes XML and `snapshot --out` still writes PNG. WDA transport flags are iOS-only; Android tap's existing automatic permission handling is unchanged.

`run-test` checks after launch and the optional tap, in wait → visibility → text order, before the optional screenshot and terminate. A wait defaults to 10 seconds; a final `:1` through `:120` specifies seconds. A negative check stops the sequence and reports a fresh screenshot path while the owned app is still foreground. Loss of focus/lease is not treated as a missing element.

Android selector text uses `input text` for printable ASCII. For Unicode or a literal `%s`, the kit compiles a tiny stock UiAutomator field test with the device host's existing JDK 17 and Android SDK (API 28+ platform and build-tools 34+), streams a scratch JAR under `/data/local/tmp`, inserts at the focused field's selection via `ACTION_SET_TEXT`, checks the value, and deletes the JAR and its directory. No APK or IME is installed, no clipboard or keyboard setting is changed, and no S21 uninstall is needed. A failed update/cleanup is not retried automatically.

## Storage before an install

`res device info ID` and `res device preflight ID` report `storage.freeBytes` and `totalBytes` for the data volume. Install compares available bytes **before stopping/removing the old app** against staging + payload: twice the file bytes in a `.app`, IPA archive bytes plus expanded `Payload/` bytes, or three times the APK bytes (staging, install and optimization), plus 64 MiB headroom. This is an estimate, not an OS reservation. If the probe is unavailable, storage is `UNVERIFIED` and the native installer checks as before.

`INSUFFICIENT_STORAGE needed=… free=…` gives the next command: `res device apps ID --by-size`. It requires the current lease holder, project and task from launcher identity, `RES_DEVICE_BY`/`RES_DEVICE_PROJECT`/`RES_DEVICE_TASK`, or explicit `--by HOLDER --project PROJECT --task TASK`; missing context returns `USAGE` even with `--by-size`. It lists installed third-party bundles largest first with their registry project (`null` if unregistered). Sizes are static + dynamic on iOS, installed APKs including splits on Android user 0 (not data/cache). Missing measurements sort last as `UNVERIFIED`. Nothing is automatically removed. On iOS, use the existing `uninstall` verb only for an eligible old build of your project. S21 remains install-over-the-top only.

## Record an approved Android test

From the caller's task directory, use `res device screenrecord ID --by HOLDER --project PROJECT --task TASK --bundle BUNDLE --approved-card CARD --seconds N --out FILE.mp4`. The display must already be on and unlocked. The exact installed APK must match a test or restore SHA pin on the card and the app must be running in the foreground. The command requires the current project and task's app registration; `--name` is optional and defaults to that registered name. Recording always needs `deviceTestScreenRecord: true`, including for an owned test app. A screenshot or navigation card alone does not grant it. Recording captures the entire screen.

The default duration cap is 180 seconds; a card may lower it with `deviceTestScreenRecordMaxSeconds`. The hard maximum is 180 seconds. Leave 90 additional seconds on the lease for finalization, two bounded pulls and cleanup. The kit records at native size, 4,000,000 bits/second, without audio. Android's `ulimit -f` uses 512-byte blocks; the device limit is about 95 MiB, with a separate 200 MiB host transfer limit. It checks foreground and screen state at start, about once per second plus readback time, and after the recorder stops. Heads-up notifications, toasts and system overlays above the foreground app can appear in the recording: the foreground check cannot see these overlays, and sampling cannot prove what was shown between probes. A mismatch or unknown foreground stops the owned recorder and sets `foregroundLost: true`. At the time limit the supervisor signals only the owned recorder with SIGINT if it is still running. The kit waits for its exit status and two equal size reads, pulls only its unique `/sdcard/res-screenrecord-UUID.mp4`, and retries a failed transfer or invalid MP4 once. Device-file removal is acknowledged after validating the pull or keeping the invalid sample. It never exposes raw ADB.

The MP4 and `FILE.mp4.receipt.json` use mode 0600 inside the caller's task directory. Before calling the device recorder, the kit durably writes a `PENDING` receipt and a private journal at `${RES_DIR:-$HOME/.claude/orchestrator/_shared}/locks/screenrecord-pending/<device>-<UUID>.json`. Every approved invocation takes a short recovery lock, inventories only strict `/sdcard/res-screenrecord-<UUID>.mp4` names, removes abandoned leftovers with readback (not sole copies marked `needsPull`), and resolves stale local pending receipts for that device. Recovery skips a live owner whose PID and process start time match. If the process identity probe fails but the PID still exists, recovery leaves that recording alone until it can verify the owner. Once device removal is verified, missing prior receipts or unfinished staging paths are recorded in `recovery.missingArtifacts` and do not block journal retirement. If the final receipt cannot be written, the kit discards the published MP4 and keeps the journal for recovery. If only journal retirement fails after a durable final receipt, the recording outcome and retention still match that receipt; the result includes a `journalWarning` with the journal path.

**Manual recovery:** Retry with an approved card, current lease and fresh output path. If recovery fails again, preserve the named journal and give its path and the failure to the device/resource owner. Before touching the journal, the owner must verify the recorded process is no longer active (compare both PID and start time) and the recorded deadline has passed. Fix host access to the exact recorded paths and retry automatic recovery. If manual cleanup is necessary, the owner must verify absence of the journal's exact device MP4 and its `.stop`/`.finish` controls through an approved device operation, and resolve only identity-matched local staging and unreceipted output. Do not follow symlinks, delete replacement files, or remove a finalized, approved MP4. Retire only that journal after cleanup is verified; otherwise leave it in place and report `UNVERIFIED`. The output directory must remain inside the caller's task directory without symlinks and is revalidated immediately before publication.

The receipt includes elapsed duration, size, SHA-256, foreground checks and `deviceFileRemoved`. Foreground loss fails the command and discards the MP4 unless the card also explicitly sets `deviceTestScreenRecordKeepOnForegroundLost: true`; with that grant it keeps the file and still reports failure for review. A format failure with permitted foreground retention saves `FILE.mp4.raw` (0600, unique suffix if needed), not a playable `--out`. `rawRetained` and `raw.path` identify it; `retained` refers only to the playable output. The receipt records both pulls, observed size, recorder exit and `empty`, `no-ftyp`, `truncated` or `not-finalized`. `not-finalized` means `ftyp` without `moov`; the kit cannot repair that index by pulling it again. If neither pull can be validated or retained, the receipt identifies the sole device file (`needsPull`); recovery does not delete it. Recover that exact named test output before retiring the journal. No frames or thumbnails are logged. Repeated interrupts still attempt cleanup. Lease loss or a broken transport can prevent cleanup readback: report `deviceFileRemoved: UNVERIFIED`; the durable pending journal and device supervisor's bounded cleanup deadline cover a lost CLI or closed stdout pipe. A card pinning `restoreApkSha256`/`restoreArtifactSha256` allows recording the user's installed original app, as screenshot does; it still needs `deviceTestScreenRecord: true`. iOS and Dora Android lease transport currently refuse `screenrecord` with `DEVICE_UNSUPPORTED`; no recording starts.

Compare the ISO `executedAt` values in action results and JSON receipts for timed samples. This is the controller's dispatch time for the action or sample, after its prechecks, not the time you started the CLI. For a multi-command observation without a primary command, it marks the first dispatch. `observedAt` (when present) is the completed readback time.

## Open a URL in an owned test app

Use `res device open-url ID --bundle B --url 'demo://control/props?count=3'` for the registered app under a live lease. The installed identity must match the project registration. Never use a device-wide implicit URL or explore a signed-in account’s menus.

- **iOS:** The scheme must appear in the installed bundle's URL type metadata or its ownership record. If iOS does not expose the declaration, the lease holder can repeat `--url-scheme demo` style options on an ordinary `res device-app claim` for the same bundle, name and installed version. List the schemes again when reclaiming the app; a new claim does not inherit them. CoreDevice gets the payload with explicit activation of the exact bundle. A PID does not identify the visible app, so the result reports `foreground: "UNVERIFIED"`.
- **Legacy iOS DVT:** DVT does not send the system URL-open event; the ordinary command returns `DVT_URL_UNSUPPORTED`. For an owned, non-account test app that implements `--res-open-url URL` in its startup arguments and routes the URL itself, add `--dvt-url-argument` to the command. The app must be stopped first; the kit never kills or relaunches an existing process to deliver arguments. The `dispatch: "dvt-launch-argument"` receipt verifies the launched bundle's PID, not foreground or route completion. Check the test app's own route evidence separately. There is no unscoped URL dispatch or CoreDevice fallback on DVT.
- **Android:** An exact VIEW intent for the URL must resolve inside the installed package in user 0, even if the scheme is in the ownership record. The kit pins the resolved activity and waits for stable, matching foreground evidence (up to 20 seconds). A foreground mismatch fails the step without capturing another app's screen. `--receipt FILE` is available on Android; successful readback identifies the package, not the page or the in-app command result.

## Device approval cards

Card-scoped operations require the current `answered` board event to contain the JSON boolean `approved: true`. The owning orchestrator records it explicitly from the user's words with `node scripts/user-queue.mjs answer CARD_ID --choice "..." --approved yes|no`; an answer without explicit approval does not authorize device work. See the [card logging procedure](../scripts/board/README.md#card-event-logging).

## Signed-in account apps

For compiled TikTok unattended test packages, use the [resumable host CI → verified package → device pipeline](tiktok-unattended.md). Host-only patches use a lowercase unattended branch and host WIP MR CI; SDK changes use a VESDK ttbuild carrier. A compiled-marker/BuildConfig check and coverage check must both pass before device admission. Its device proof grants only same-owner in-place install/cold-stop; the existing account launch guard still rejects custom arguments and environment.

Wake, launch, open a URL, tap, type test input, handle alerts and take a screenshot without a card on the same lease-scoped path. Follow **only the exact path in the brief**; if the entry is missing, stop. No credentials, messages, posts, follows, likes, purchases, or fallback to the account app after an install failure. No custom launch arguments, environment or activity. Logs, diagnostics, stop, recording and replacement retain their separate card rules. If explicitly using a scoped card, its applicable target, task, URL and artifact constraints still apply.

## Uninstall, fresh container and empty slots

`res device uninstall ID --bundle B --name NAME` removes the exact registered, installed identity and rereads inventory before clearing its registry row. The JSON receipt includes the prior project, name, version and verified absence. A registered non-account build owned by the lease project needs no card or backup. For another project’s registration or a protected account app, add `--approved-card CARD` with an answered `approved:true` decision for the lease project, `devices` containing ID, `deviceTestPackage: B` and `deviceUninstall: true`. An account app additionally needs `--backup-artifact /absolute/prior.ipa` (or `.apk`), checked against the installed package. **Never back up app data.** Settle any active replacement or prepared reclaim before standalone removal; the dedicated reclaim path preserves the loan until the owner build is verified. A removal card does not approve installation or restore. After verified removal, install the newly signed package into the empty slot; protected installs still need their own install scope and artifact pin.

`install ... --fresh-container` verifies the incoming artifact before uninstalling and reinstalling. For a registered non-account test build owned by this project or an eligible owner reclaim, no wipe card or backup is required. This deletes that test build’s data. For a supported account/protected identity on iPhone 8/11, add `--approved-card CARD --sha256 INCOMING_DIGEST --backup-artifact /absolute/prior.ipa`. The answered card must match this exact device, bundle and incoming digest; the prior IPA must match the installed bundle, display name, version and signing identity. Existing ownership and prepared loan/reclaim agreement checks still apply. A cross-project prepared owner transfer can waive the backup with `--replace-approved-by OWNER --owner-waived-restore --waiver-reason "<reason>"`: OWNER must match the same `--transfer-approved-by OWNER` recorded for that pending replacement, and the account wipe still needs the matching card. The flag alone cannot skip the backup. A nonblank reason of 1–500 characters is mandatory and is preserved verbatim. The receipt records `restoreWaiver: { owner, ownerWaivedRestore: true, waiverReason }`; the journal records the owner, flag and reason. With the backup waived, the prior digest is `null` with `digestSource: owner-waived-restore`. The inspection line, journal and install receipt identify the card and wiped name/bundle/version/prior IPA digest (marked as verified backup evidence). Without a matching card the non-account requirement remains. `com.apple.*` and S21 remain forbidden regardless of any card. Without the flag use in-place installation. Standalone uninstall is also forbidden on S21 and for `com.apple.*`. When live inventory proves absence, ordinary `install` may fill a new **same-project** claim or replace a stale one, updating it to the installed display name and build. The receipt identifies the replaced row. A missing app is not permission to take another project’s registration. On iPhone 8/11 a Lynx-owned `com.zhiliaoapp.musically.ep` (TikTok M-Staff) is an ordinary test build: to change signing teams, run `uninstall` then `install`, or use `install --fresh-container`. Neither path needs a card for Lynx’s own registered test build. A cross-project card-backed fresh install also supports this bundle; it does not change the ordinary Lynx test-build policy.

## Approved app replacement and restore

For a transfer across projects, while the recipient holds the device lease, record the current owner's approval with `res device-app claim --transfer-approved-by OWNER --reason REASON --prepare-replacement SHA256`. If the projects agreed to a loan window, include `--loan-window-ends-at <ISO timestamp with timezone>` so reclaim can check the recorded end. The claim takes the recipient's project and task and the intended new name and version in `version/build` form. The registry retains the installed app's owner, name and version during preparation.

Use `res device install --replace-approved-by OWNER` with the pinned artifact and its exact display name. Use `--restore-for OWNER` with the original owner's separately pinned artifact and its display name while holding the borrower project/task lease. Both operations require the installed app to be stopped. On iOS the signed team and application-identifier prefix must match. On Android the signer set must match and the version code must permit an in-place update. For iOS and Android, the answered `--approved-card` must cover the exact project, device, package and SHA-256 of a protected install or replacement: use `testArtifactSha256` for the candidate and `restoreArtifactSha256` for the original (each accepts a full digest or an array; `testApkSha256` and `restoreApkSha256` are accepted aliases). A hash-pinned test checks the installed APK or, on iOS, the verified kit install and matching app location, with persisted proof revalidated in later leases as described below.

For a protected Android account app already registered to the current project and task, use `res device-app claim --device ID --bundle BUNDLE --by HOLDER --project PROJECT --task TASK --name TEST_NAME --version VERSION/CODE --prepare-replacement TEST_SHA256 --approved-card CARD`. Preparation records the pending card and test APK pin, and reads the original's name, version and SHA-256 from the installed single APK. It does not install or stop the app. Have the byte-identical original APK ready; compare its SHA-256 with `replacement.original.sha256` from preparation before proceeding. A split installation is refused. The test APK must retain the original version code so both directions can use `install -r`.

After stopping the original app, run `res device install ID --by HOLDER --project PROJECT --task TASK --bundle BUNDLE --name TEST_NAME --artifact /path/to/test.apk --sha256 TEST_SHA256 --approved-card CARD`. The pending loan supplies the owner (or add `--replace-approved-by PROJECT`). After stopping the test app, use `--restore-for PROJECT` with the same card and the recorded original name, artifact and SHA-256. The kit checks the installed APK against the loan, verifies the signer set before each install, and logs each dispatch in `log.tsv` with the card ID. It closes the loan only after the original APK and registry readback match. No uninstall, data clearing or downgrade flags are used.

If Android replacement readback or registry completion fails, stop dependent test steps. Use `res device replacement-status ID --by HOLDER --project PROJECT --task TASK --bundle BUNDLE` to read the recorded loan phase, device-side SHA-256, and matching artifact without changing the claim. Under the same project/task lease and approval card, run `res device cancel-replacement ID --by HOLDER --project PROJECT --task TASK --bundle BUNDLE --approved-card CARD` to reconcile: the exact original closes the loan, the exact test APK leaves it active (`TEST_INSTALLED`), and an unknown identity leaves the claim protected (`IDENTITY_UNVERIFIED`) and prints the exact retry command. Neither command pulls the APK or changes the app. If the device cannot hash the APK, the kit can use a verified fingerprint from the current lease. Do not continue while identity is unverified.

Android install receipts report the inspection path and budget. Known SHA-256s reuse verified metadata; unknown APKs may require a host pull and local inspection. A timed-out pull is not repeated. After a completed pull, one timed-out inspection stage can be retried on the same copy within the overall cap. Timeout receipts identify the stage and elapsed times. Registry lock contention is retried without reissuing the install.

The claim changes only after installed bundle, version and display name readback. A successful restore returns the claim to the original project and task. Use a new `--receipt` path per install to preserve both identities and the recorded approver. If an install or readback fails, stop dependent actions and have the owner reconcile the observed install and registry before further operations.

### Pinned IPA loans and approved test-build swaps

For a cross-project IPA loan, use the recipient's current lease holder, project and task in both commands. Set `NAME` and `VERSION` to the incoming IPA's exact display name and `version/build`, and `OWNER` to the installed build's registered project. The IPA must be signed; compute `IPA_SHA256` over the IPA file, not an extracted `.app`.

```sh
res device-app claim --device "$ID" --bundle "$BUNDLE" --by "$HOLDER" \
  --project "$RECIPIENT" --task "$TASK" --name "$NAME" --version "$VERSION" \
  --transfer-approved-by "$OWNER" --reason "$OWNER_APPROVAL_REASON" \
  --prepare-replacement "$IPA_SHA256" --artifact "$IPA"

# After verifying the preparation and stopping the registered original app:
res device install "$ID" --bundle "$BUNDLE" --by "$HOLDER" \
  --project "$RECIPIENT" --task "$TASK" --name "$NAME" \
  --replace-approved-by "$OWNER" --artifact "$IPA" --sha256 "$IPA_SHA256" \
  --receipt "$RECEIPT"
```

`IPA` and `RECEIPT` must be absolute paths; use a new receipt path. For a card-authorized fresh install with the owner's restore waiver (including an M-Staff loan on iPhone 8/11), append `--fresh-container --approved-card "$CARD" --owner-waived-restore --waiver-reason "$WAIVER_REASON"` to the install command. The answered card must match the recipient project, device, bundle and **IPA** SHA-256. Without a valid waiver, a card-backed fresh install needs `--backup-artifact /absolute/prior.ipa`. If the original app is running, use the guarded loan stop below before installing. Never back up app data.

`res device-app list --device "$ID"` shows the pending digest and IPA path under `replacement`, without changing the installed owner's row. To replace or refresh a pending pin, rerun the full claim with the same recipient project/task and registered owner approver, and the new artifact/digest. The new pin supersedes the old one; `log.tsv` records both. An existing loan window stays in place if not respecified; optional swap pins must be respecified if still approved. An active loan cannot be refreshed this way. Older pathless preparations still work with their originally pinned artifact/digest; refresh an `.app` pin before switching to an IPA. After a successful IPA install the active loan records the source path and file SHA-256, not the temporary extracted app.

For non-account test loans only, add `--loan-swap-sha256 SHA256` to the preparation once for each additional build the owner approved. During the same borrower project/task lease, stop the currently installed build and run `res device install ... --replace-approved-by OWNER --artifact /absolute/next.ipa --sha256 NEXT_SHA256 --name EXACT_LABEL` for the same bundle. Use the native artifact type for the device (see below). The initial pin remains available, and each successful swap updates the active build without changing the original owner's restore target. An unlisted hash, another bundle, a prepared reclaim, or a protected/account identity cannot use this path. No uninstall, data wipe, or approval-card change is implied. Swapping on S21 requires a verified single APK with the same signer set and versionCode, so restore can still use `install -r`.

| Package or loan verb | iPhone 8 (classic DVT) | iPhone 11 (CoreDevice) | S21 (ADB user 0) |
| --- | --- | --- | --- |
| `install`, `--replace-approved-by`, `--restore-for`, `--reclaim-for` | Signed `.ipa` (file SHA-256) or `.app` (directory digest); in place | Signed `.app` (directory digest) or pinned `.ipa` (file SHA-256, staged as `.app`); in place | Signed `.apk` (file SHA-256); `install -r` only |
| `uninstall`, `install --fresh-container` | Eligible builds only; account wipes need a matching card and IPA-only backup (fresh installs may use the recorded cross-project owner restore waiver) | Same as iPhone 8 | Forbidden |
| `device-app claim --prepare-replacement` | Cross-project loan, or same-project account preparation with an answered card | Same as iPhone 8 | Cross-project loan, or same-project account preparation with an answered card |
| `replacement-status` | Not supported (APK readback only) | Not supported (APK readback only) | Installed APK identity and replacement state |
| `cancel-replacement` | Pending iOS in-place account preparation only | Same as iPhone 8 | Reconciles the same-project loan under its recorded card |
| `borrow-installed` | Previously installed iOS in-place account build, readback and card required | Same as iPhone 8 | Not supported |

This table covers the registered shared phones, not personal devices, iPad Air or Dora leases.

For an iOS account slot currently on loan, the borrower project can prepare another build under its current task lease with `res device-app claim --device ID --bundle B --by HOLDER --project BORROWER --task TASK --name NAME --version VERSION/BUILD --prepare-replacement SHA256 --approved-card CARD`. The answered card must cover this device/package and pin the incoming artifact and current borrower artifact for restore. The registry and signed installed identity must match. Then use `res device install ID --by HOLDER --project BORROWER --task TASK --bundle B --name NAME --artifact /absolute/build.ipa --sha256 SHA256 --approved-card CARD` while the identified app is stopped. The normal approved signer/team checks and install readback apply. This performs an in-place install; `--fresh-container` is refused. The active loan keeps its original owner, original restore target and expiry. No signing material is read or changed by preparation.

To close an **active** loan without touching the currently installed build, either party may run `res device-app loan-settle --device ID --bundle B --project OWNER_OR_BORROWER --reason "Borrowing task ended; metadata return only"`. This needs no device lease. It returns registry ownership and retains the installed name/version. Any retained iOS proof under `returnedLoan` is provenance, not an approval for the owner. Ordinary cross-project loans expire after 24 hours by default or at their explicit window end; launch-only loans expire with their admission lease. The next registry read returns expired ownership without device actions.

### Pending iOS cancellation and launch-only borrow

To clear a pending preparation without stopping or reinstalling, use the borrower project/task lease and its answered card. The registered owner can use its own lease for a cross-project preparation and omit the borrower card. Cancellation requires the original's recorded signed installed identity and refuses a dispatched or unreconciled install. It restores a parent loan when cancelling a borrower's pending same-project replacement. For a legacy return that discarded proof, add `--install-receipt /absolute/install-receipt.json`; the kit must corroborate the receipt with its private earlier install cache, the previous borrower/task, and the live signed app location.

```sh
res device cancel-replacement "$id" --by "$holder" --project "$project" --task "$task" \
  --bundle "$bundle" --approved-card "$card"
```

If the previous borrower project's build is still installed after settlement, do not prepare a replacement or reinstall. With the registered owner's consent to launch only, use the same borrower project/task lease for these steps. The answered card must pin the verified installed IPA or app digest as a test artifact. Substitute a fresh output path. Stop the diagnostic on any unexpected refusal. If launch succeeded, terminate as cleanup; settle the metadata and return the lease even if capture fails.

```sh
res holder "$id"  # Require free and no waiters; take a short lease.
res take "$id" --by "$holder" --project "$project" --task "$task" --for 'Observe installed iOS build' --until +10m
res device borrow-installed "$id" --by "$holder" --project "$project" --task "$task" \
  --bundle "$bundle" --approved-card "$card" --transfer-approved-by "$owner" --reason 'Owner consents to launch and observe the installed build only'
res device launch "$id" --by "$holder" --project "$project" --task "$task" --bundle "$bundle" --approved-card "$card" --no-auto-alerts
res device screenshot "$id" --by "$holder" --project "$project" --task "$task" --bundle "$bundle" --approved-card "$card" --out "$task_dir/installed-build.png"
res device terminate "$id" --by "$holder" --project "$project" --task "$task" --bundle "$bundle" --approved-card "$card"
res device-app loan-settle --device "$id" --bundle "$bundle" --project "$project" --reason 'Launch-only observation ended; metadata return only'
res return "$id" --by "$holder" --note 'Launch-only loan settled; installed build kept'
res holder "$id"
```

`borrow-installed` does not launch, stop or install anything. If the original return discarded its proof, the same legacy `--install-receipt` rule applies. Launch, scoped logging/screenshots, card-listed read-only URL navigation, and stop recheck the installed proof and card; UI input, automatic alert handling, installs and reclaims are not part of this loan.

### Persisted proof and guarded loan stops

A card-approved iOS kit install records `installProof` in the app registry and receipt: digest, project/task, card, bundle/name/version, install URL, public signing identity and absolute container path when available. Card-free UI actions do not use this as an admission ticket. For an explicitly pinned card, later-lease stop/screenshot can verify that persisted identity; other pinned operations still use the existing same-lease checks. Android verifies the installed APK SHA-256.

Proofs written by the earlier kit with a `cdhash` field or a non-absolute `container` no longer match. Actions that depend on those proofs fail closed. Do not edit an old proof to make it match; use a new approved and verified kit install where permitted.

Once a cross-project transfer is prepared, its borrower may stop the exact registered original app under the borrower project/task lease. The borrower's own answered card must name the same device and bundle and pin the prepared replacement digest:

```sh
res device terminate ID --by BORROWER_HOLDER --project BORROWER --task BORROWER_TASK --bundle BUNDLE --name ORIGINAL_NAME --replace-approved-by OWNER --approved-card BORROWER_CARD
```

The kit checks the prepared transfer, recorded approver, installed name/version and unchanged registry before dispatch. It logs owner, borrower and approver, reads back that the app stopped, and retains original ownership. On CoreDevice, terminate and install use the same process scope: exact PIDs inside the installed app path, including nested extensions. Foreground checks still use the main app only. This grants no other operation on the owner's app.

### Original owner reclaim with a newer build

Run `res device reclaim-run ID --bundle B --artifact /absolute/Owner.app [--terminate]` as the original owner for an active loan. It takes its own lease, checks the recorded loan, prepares reclaim, terminates the borrower, installs and verifies the owner build, performs a launch check, and returns the lease. Use `--owner-attests-release BORROWER` when the borrower released the slot. An expired loan returns registry ownership on the next read, so it no longer needs this loan reclaim workflow. Use `loan-settle` when only registry ownership should change. Do not start an automatic waiter. Use `--fresh-container` only if both builds are identified non-account tests and the device is not S21.

No card is needed to reclaim a non-account borrower on that basis. If the borrower is a protected signed-in app, use the existing owner-card path: add `--approved-card OWNER_CARD` pinning the owner digest for this device/package. In-place signing identities must match. For a manual reclaim use `prepare-reclaim` with owner name, version, digest and reason, then `terminate --reclaim-for OWNER` and `install --reclaim-for OWNER` with the same digest; pass the owner card at each protected step. For `com.ss.iphone.ugc.TrillInhouse1`, only the registered `video-agent` / `VideoAgent` identity is the non-account build. Bundle text alone does not establish that.

The owner build cannot fall below the original version/build (for a legacy loan, the last owner version on record if available). In-place Android reclaim cannot downgrade the installed versionCode. The loan closes only after installed and registry readback match. To abandon preparation before a mutation, use `res device cancel-reclaim ID --bundle B` under the task that prepared it. If an install or registry update fails, retain the receipt and reconcile that exact prepared digest; do not launch the borrower or another app instead.

`--restore-for OWNER` returns the slot to the original task; it does not install a newer owner build. New loans record the original name and version/build, and restore must match both exactly. Use the loan's recorded card and its original-artifact pin where recorded. On Android, the original APK digest, installed test APK digest, signer set and unchanged versionCode are also checked. If the exact original cannot be restored, use a separately approved owner reclaim rather than treating a newer build as the original.

## Observation paths and timings

Standalone iOS logs run for up to 7200 seconds within the lease and overlap warm bound WDA reads. The 60-second limit applies to `launch --out` console attachment.

For iOS, discover a session on the registered runner with `res device wda-status ID --reuse-only`. This only reads runner identity/session settings over a serial-selected USB forward. It does not start XCTest, create a session, change settings, or leave a host daemon behind. Use `reusableSession.session` and `reusableSession.bundle` from its receipt. The regular `wda-status` can also return those fields when it used a runner that was already running; a runner started by that command is stopped and its receipt has no reusable session.

In separate terminals under the **same holder, project, task and current lease**, start a capture and run either screenshot line at the desired point in the capture window. Use a new output path each time:

```bash
res device logs "$device" --bundle "$bundle" --seconds 180 --out "$task_dir/run.log"

res device screenshot "$device" --bundle "$bundle" --wda-session "$session" --wda-bundle "$runner" --out "$task_dir/t1.png"
res device screenshot "$device" --bundle "$bundle" --wda-session "$session" --wda-bundle "$runner" --out "$task_dir/t2.png"
res device ui-dump "$device" --bundle "$bundle" --wda-session "$session" --wda-bundle "$runner" \
  --task-dir "$task_dir" --out "$task_dir/owned-ui.json"
```

- For iOS Home Screen evidence, leave the phone on Home before invoking `screenshot` without `--bundle`; the WDA path requires an unlocked SpringBoard foreground. With `--bundle`, the existing app guard applies and WDA verifies the exact foreground bundle and stable PID before and after capture. Neither path wakes or navigates. A WDA `ui-dump` requires an owned non-account app and writes the normalized, field-scrubbed JSON hierarchy, not raw WDA XML. `snapshot --wda-session …` reuses the same bound session for its tree and PNG.
- Without an explicit session, `screenshot` and `ui-dump` may bind/start the registered WDA runner and clean up a runner they start. An automatic screenshot uses `source: wda` when successful, or `source: dvt` when no runner is registered or WDA cannot return a usable image. A `wdaFallback` receipt identifies the latter case. DVT does not prove foreground, so a WDA foreground or identity mismatch is not eligible for fallback. The automatic path and `run` plans do not overlap iOS logs. An explicit warm request never falls back (`source: bound-wda` on success).
- On iOS, if more than 98% of pixels have luma at or below 8/255, `screenshot` returns `CAPTURE_BLACK` and does not create `--out`; this includes frames that only show the Home indicator. If automatic WDA returns such a frame, only a separately verified usable DVT image can succeed. `screen-state` can report `locked: false` while display power is still `UNVERIFIED`; an app PID or a bundle-free `ensure-unlocked` is not proof the display is on or Home is foreground. For Home Screen proof, wake/unlock the phone and leave it at Home, then retry.
- With WDA, `launch` and `launch --check-alerts-only` dispatch once and allow up to 40 seconds from dispatch for the unlocked foreground gate (after capture for `launch --out`). A sole WDA `/wda/apps/list` entry must match the launched bundle and live PID. If the list has several apps, it is not a foreground ordering: only the session's automatic `/wda/activeAppInfo` selection, corroborated by the exact bundle/PID in the list, can resolve it. The clear launch receipt reports the source, foreground identity and elapsed time. A PID alone is not foreground proof. A SpringBoard overlay may reach the existing alert ownership check, but cannot establish a clear launch on its own. This does not relax tap, screenshot or alert-click guards. `--check-alerts-only` refuses visible alerts without reading the UI tree or sending input.
- `logs` defaults to 8 seconds. Request `1..7200` seconds, bounded by the registered lease (at most two hours), and allow time for startup and hand-back. The timeout starts with native capture dispatch. The 24 MiB retained native-output limit still applies; use repeated `--grep` to keep noisy captures bounded. Ctrl-C cancels, closes the native stream and releases its transport locks; a cancelled capture does not publish `--out`. `launch --out` still has its independent 60-second console-attach limit. The iOS log relay does not require a developer DVT connection while streaming. A second iOS relay capture is serialized, not multiplexed with the first.

Times below are end-to-end devbox **fixture** samples, not phone benchmarks. Both fake DVT shots include 1.2 s of injected native delay. Bound iPhone 11 capture has not been timed on a real phone; the reported 27–35 s was for the original DVT path.

| Verb | Device class | Cold / warm timing | Can run concurrently with |
| --- | --- | --- | --- |
| `screenshot` | iPhone 8 (classic DVT) | Cold: 1.75 s fixture, DVT setup per call; warm: 1.06 s fixture, bound USB WDA | Warm: standalone `logs` and bound WDA reads; cold: none |
| `screenshot` | iPhone 11 (CoreDevice) | Cold: 1.75 s fixture; 27–35 s reported on device. Warm: 1.06 s fixture, no RSD/DVT or session creation | Warm: standalone `logs` and bound WDA reads; cold: none |
| `screenshot` | Android | Cold display: 2.25 s fixture (wake); warm: 1.12 s fixture (readiness + `screencap`) | Passive `logs`/`screenrecord` and shared `dumpsys` only if already ready; wake/dismiss requires full exclusion |
| `ui-dump` / `snapshot` | iPhone 8 (classic DVT) | Cold: WDA runner/bind and `/source` (plus DVT PNG for `snapshot`), not timed; warm dump: 1.50 s fixture | Warm: standalone `logs` and bound WDA reads; cold: none |
| `ui-dump` / `snapshot` | iPhone 11 (CoreDevice) | Cold dump: 2.62 s fixture including userspace XCTest startup/bind; warm dump: 1.51 s fixture. `snapshot` also takes a PNG | Warm: standalone `logs` and bound WDA reads; cold: none |
| `ui-dump` / `snapshot` | Android | Cold may need wake/readiness (not timed); warm dump: 5.47 s fixture. Idle recovery can add UIAutomator retries | None; current hierarchy verbs are exclusive |
| `logs` | iPhone 8 (classic DVT) | DVT PID probe before syslog; no persistent relay reuse. Total is startup + up to requested duration | Bound WDA reads only, one iOS relay per device |
| `logs` | iPhone 11 (CoreDevice) | CoreDevice app/PID proof before syslog; no persistent relay reuse. Total is startup + up to requested duration | Bound WDA reads only, one iOS relay per device |
| `logs` | Android | App/PID proof + logcat; ADB server may already be up. Total is startup + up to requested duration | Other passive captures, ready screenshots, `dumpsys` and the approved standalone mutations above |

## iPhone 8

- In-place `install` with the legacy backend stages the IPA over AFC and then waits for iOS installation-proxy verification. Budget up to 18 minutes plus 75 seconds of lease time for readback (minimum 5m15s to dispatch). A new stage or increasing progress resets the idle watchdog; the idle cap is four minutes, or eight after upload and during `VerifyingApplication`. The total cap still applies. A killed installer does not guarantee cancellation on the phone or staging-file removal.
- A DVT install timeout stops the plan and reads the exact bundle twice under the same lease. `installedState: INSTALLED` is a stable, distinguishable candidate name and build; `NOT_INSTALLED` means the prior identity or absence was observed, not that iOS cannot complete later. Failed, inconsistent or same-version readback remains `UNVERIFIED`. The timeout receipt does not prove installed SHA-256, does not update ownership or provenance, and never authorizes a dependent step. Re-read after the device settles, then reconcile the owner registry to the exact observed name/build with the current owner before a new guarded plan. Do not reinstall blindly, uninstall, or clear data to recover.
- `wake` launches the exact owned app with the iOS 16 DVT path and captures the screen. If the DVT launch succeeds but the capture is black, or DVT explicitly reports that the backend is unavailable, try the same app with the CoreDevice wake path. A live PID and visible pixels still need project foreground validation.
- `install` supports a signed .ipa or .app. The kit checks package metadata and the public signer, stops the exact owned installed process, checks the installation receipt and reads app identity and build back before registration. Keep the matching classic DDI available. Remount only in the authorized recovery path after a DVT failure or reboot.
- `launch --out console.log --seconds 8` captures both standard streams via DVT. Put machine-readable app receipts on stderr and check a unique marker. `logs` collects process-filtered syslog, which can redact lines or drop its connection.
- An owned non-account helper without version fields can use `terminate` and `launch` only when the observed bundle and exact display name match the owned registry row and the version fields agree. Use `-/-` or `unknown` for two absent fields, or `VERSION/-` or `-/BUILD` for one absent field. Account and protected apps still require both version fields.
- `screenshot --out …` defaults to DVT; use `--wda-session` to observe through an already-running registered WDA runner. Leave a gap after the previous DVT sampling session for cold capture.
- `volume` reports `UNVERIFIED` unless supplied an owned app's named `--app-receipt` containing `outputVolume=`. Use an approved zero-PCM fixture when silence is the requirement. Setting iOS 16 media volume needs Settings or physical controls.
- `safe-state` records available fields and accepts fresh runner evidence. Without a calibrated Settings backend, radio and volume restoration stays with the project executor. Keep app/System UI lock and screenshot evidence separate.

## iPhone 11

- `install` uses CoreDevice for both signed `.app` directories and pinned `.ipa` files. For an IPA, the kit verifies the archive SHA-256, extracts its single `Payload/*.app` into private host scratch, checks the bundle and signature, then removes the scratch directory. Stage the input on the designated host. Guard the registered name and build, especially for borrowed IDs such as `com.ss.iphone.ugc.TrillInhouse1`. The kit queries the installed URL before mapping a process PID back to an owned app.
- `launch` accepts repeated `--env NAME=VALUE` and `--arg VALUE`. Keep the values limited to non-sensitive test inputs. Add `--out …log` for a fresh bounded console attachment, with `--seconds 1–60`. Launch reads back the owned PID; with automatic alerts and the shared runner it also verifies the app is foreground. Use the test’s own checks for the expected page and current-run marker.
- `screenshot` defaults to DVT, since devicectl has no still-screenshot command; `--wda-session` selects the bound WDA path. Keep DVT and CoreDevice sessions separated per device. The kit supplies per-device exclusion and spaces CoreDevice launches and installs on the same host. Existing runners should yield their own DVT/WDA capture before other exclusive sampling. A bound USB WDA read may overlap the kit’s standalone syslog relay. On 10002, the kit checks trust text, lock and explicit concurrency evidence. Ambiguous 10002 is a stop. Explicit contention outside a trust/lock/signature failure is retried once after host staggering.
- `verify-developer` attempts launch of the exact guarded test app. With a confirmed Verify App prompt, use an approved network that reaches ppq.apple.com, check automatic date/time, open Settings → General → VPN & Device Management and select only the matching Developer App → Verify App. When no matching entry exists, an online direct launch of the same package may perform verification. Use the authorized project UI path when available. Once a confirmed blocker has no usable authorized UI path, run `verify-developer --manual` to format the exact Chinese action for an orchestrator card. Resume with a fresh precondition and the same installed identity.
- **Shared WDA:** Any lease holder can use the installed, registered runner, regardless of its project. The kit resolves the unique runner, starts XCTest if necessary, binds to its session or creates one, and checks the serial-bound local `iproxy` listener and exact `/status` runner ID. No runner options are normally needed. To disambiguate, use `--wda-bundle`, `--wda-name` or `--wda-session`. No arbitrary WDA URL or unregistered runner. iPhone 8 requires a compatible, already installed and registered runner; the kit does not build or sign one.
  Use `res device wda-status iphone11 --by SESSION --project PROJECT --task TASK` to bind and verify a session without launching a target app or tapping. The command cleans up the runner it started. iOS 17+ startup uses a serial-selected in-process userspace tunnel, without a separate privileged `tunneld`; iPhone 8 retains classic DVT. `RUNNER_MISSING` names the registered runner absent from fresh device inventory and directs the caller to the rules owner to rebuild and re-register the shared runner. Startup failures return `WDA_START_FAILED` with their stage; session creation failures return `WDA_SESSION_UNAVAILABLE`. A different installed name/version remains an ownership error.
  An iOS `launch --check-alerts-only` requires a verified runner and reports `alertReadback: CLEAR` and `foreground: true` only after a read-only alert/foreground check. It refuses a visible alert without clicking it. If the post-launch readback loses WDA transport or its session before any alert click, the kit can rebind once without dispatching the app launch again.
  The USB forward resolves `iproxy` through the shared device-tool lookup (PATH, user-local bin, then Homebrew locations); a narrow launcher PATH does not imply the tool is absent. A live runner PID is not a readiness check. The runner's `/status` GET starts with a four-second read; on timeout a retry can use the remainder of a 20-second status budget. Repeated transport resets/refusals report `WDA_RUNNER_STATUS_UNREACHABLE` rather than `WDA_RUNNER_STATUS_TIMEOUT`. After a timeout, a verified runner PID still present blocks input without triggering runner replacement. For other recoverable runner/session failures, the kit can stop the exact registered runner, verify it stopped, start XCTest once, and bind a fresh session. Viewport, bound session settings, app/PID, lock, alert and identity checks still apply; no input is retried by the readiness probe. `wda-status` reports runner status attempt durations and viewport/session read times in `readiness`. Successful runner recovery reports `recovery`; final binding failures include `reasonCode`, `stage` and `nextCommand`. The managed runner is stopped and read back on exit.
  iOS `tap --target 'text:60s'` (also `--element-text '60s'`) first uses a unique accessible label. When the valid application tree has no label match, the kit runs local macOS Vision OCR on two fresh screenshots from that same bound WDA session and taps the centre of one stable, exact text match. It verifies foreground and lock/alert state around capture and input. OCR ambiguity, movement, invalid bounds or unavailable Vision stops the tap. The result reports `resolution: accessibility|screenshot-vision|coordinates` and the point for OCR/coordinate taps. OCR emits only matching boxes, never the screenshot transcript.
  Explicit coordinates already exist: `res device tap iphone11 --bundle BUNDLE --x 123 --y 456`. The equivalent target form is `--target point:123,456`. Text, description and identifier targets accept `--target text:LABEL`, `desc:LABEL` and `id:ID`. Do not combine `--target` with another tap selector. Coordinates use the registered viewport's display points (414×896 on iPhone 11), not PNG pixels. Inspect a fresh screenshot and retain the lease and app checks. `UI_TARGET_UNRESOLVED` includes this coordinate command in its next-step hint.

- **Automatic alerts:** `launch`, `tap` and `verify-developer` handle up to ten prompts per command by default. Use `--no-auto-alerts` to opt out. Choose the broadest offered grant: Always (including a later upgrade), otherwise While Using; Precise on; full photos, contacts and calendar; allow tracking, notifications, critical/time-sensitive alerts, local network, Bluetooth, motion, speech, camera, microphone, Home, Health, Face ID, paste and verified open-in. Accept a lone affirmative OK. Physical iOS has no supported general prompt-free pregrant in this kit. Unknown prompts report text and buttons; after inspection use `res device alert ID --bundle B --button 'LABEL'` (or `--accept`/`--dismiss`). Never auto-act on passcode, passwords, Apple ID, payment, Trust This Computer, software updates, erase/reset or profile installation. A named button does not override those exclusions. Open-in must identify one installed destination. Handled choices are logged.
- When `alert` returns `ALERT_CHANNEL_UNAVAILABLE` with `NO_REGISTERED_WDA_RUNNER`, no prompt was read or tapped. Do not retry until the rules owner confirms a compatible runner is installed and registered for that device. The receipt's `nextCommand` lists that device's app registrations without starting a runner.
- **Radio:** `res device safe-state iphone11 --snapshot /absolute/radios.json` uses the same shared runner. Readback does not change radios; `--restore FILE` or an explicit preset with `--reason` can. An unavailable observation is `UNVERIFIED`, not proof of being offline and not an install/launch veto. A confirmed offline state still follows the developer trust rules below. Volume is read-only.
- Record Mac mute independently in the owning harness and restore it separately. Keep only explicitly approved network, proxy and app-specific changes in the owning harness.

## Reboot a leased test phone

```sh
res device reboot iphone11  # also iphone8 or s21
```

Reboot issues one serial-bound command and waits up to three minutes for a verified new boot. On iOS this means observed USB disconnect/reconnect, followed by lock and first-unlock readback; on Android the boot ID and boot-completion readback distinguish a restart from the old session. A lost command reply is not a reason to send a second reboot. If first unlock needs a passcode, the result is `NEEDS_HUMAN`; the kit does not enter it. Unavailable radio fields are `UNVERIFIED`. Do not run reboot on a personal or unregistered device, iPad Air, or Dora Android.

## Dora public test devices

Use the worker's project/task identity (or `RES_DEVICE_BY`, `RES_DEVICE_PROJECT`, `RES_DEVICE_TASK`) and an existing test artifact:

```sh
res device run-test dora-android --artifact /absolute/build.apk --tap 120,240 --screenshot /absolute/task/screen.png --record 5
res device run-test dora-ios --artifact /absolute/App.ipa --tap 120,240 --screenshot /absolute/task/screen.png
```

The command selects an idle public physical phone, occupies it, infers the app identity and SHA-256, installs, launches, handles supported permission alerts with the strongest offered grant, performs optional actions, verifies termination on Android, removes its app and releases the occupation. Its JSON receipt contains completed actions, the first failed step and cleanup readbacks. Failure cancels later actions; cleanup runs before the controller exits. `--model`, `--os` (Android also `--sdk`) and `--minutes` are optional; the default duration is 30 minutes and the maximum is 240 minutes (14,400 seconds). `--record-out /absolute/task/video.mp4` names the Android recording; otherwise the command chooses a new task-local MP4. Tap accepts `X,Y`, `id:VALUE`, `text:VALUE` or `desc:VALUE`.

No approval card or per-card package/hash/device list is required. A legacy `--approved-card` is accepted and ignored. An explicit `--bundle`, `--name` or `--sha256` on `run-test` must match the artifact. Existing apps are never replaced: installation must prove absence first. Only the lease project's test apps can be operated or removed. Android uses an already-signed APK; iOS uses Dora's server-side `--resign` exclusively.

Locally protected/account packages are eligible only as unattended, no-login test builds. On Android, both `run-test` and lease `install` require the staged APK to contain the compiled `feedbacker.BuildConfig.TTK_UNATTENDED_TEST=true` marker and match the install SHA-256. Android system and vendor system packages and Apple system bundles remain refused.

Individual commands remain available under a live controller. Keep the controller process alive; use its returned Android `generation` (`--lease`) or iOS `session` (`--session`) on later commands, with the same holder/project/task. Outputs must be new absolute paths inside that task directory. Outside a worker, the directory is derived from the registered project/task; `--task-dir /absolute/task` can select the same canonical directory explicitly on `run-test`, `dora-lease`, `dora-pool` and `dora-cleanup`.

```sh
res device dora-lease dora-android --by HOLDER --project PROJECT --task TASK
res device install dora-android --lease GENERATION --by HOLDER --project PROJECT --task TASK --bundle PACKAGE --artifact /absolute/build.apk --sha256 SHA256
res device launch dora-android --lease GENERATION --by HOLDER --project PROJECT --task TASK --bundle PACKAGE
res device record dora-android --lease GENERATION --by HOLDER --project PROJECT --task TASK --bundle PACKAGE --seconds 5 --out /absolute/task/video.mp4
res device terminate dora-android --lease GENERATION --by HOLDER --project PROJECT --task TASK --bundle PACKAGE
res device dora-release dora-android --lease GENERATION --by HOLDER --project PROJECT --task TASK

res device dora-lease dora-ios --by HOLDER --project PROJECT --task TASK --minutes 15 \
  --ready /absolute/task/ready.json --receipt /absolute/task/release.json
# Use the session from ready.json while the iOS lease controller is running.
res device reboot dora-ios --session SESSION --by HOLDER --project PROJECT --task TASK
res device release dora-ios --session SESSION --by HOLDER --project PROJECT --task TASK
```

For several phones, run the pool controller as a tracked background command. It emits each session in a task-local manifest, stays alive to own cleanup, and stops its children if acquisition fails or its owner exits:

```sh
res device dora-pool --count 3 --platform android --minutes 10
res device dora-pool --release-all
```

Use the same project/task for both commands; release uses each session’s recorded holder. `--platform ios` selects iPhones; `--model` and `--os` narrow either pool. Android also accepts `--sdk`. The combined Android+iOS account limit is 10; both preflight and provider quota refusals return `QUOTA` with `current` and `limit`, without retrying acquisition. Per-phone locks and private transports allow independent leases. `--release-all` uses only handles journaled by this task, including verified final receipts for sessions already released. It never releases arbitrary account occupations. If several Android leases match, `record` requires an explicit `--lease`.

Android supports app-scoped logs, screenshots, UI selectors, coordinates, focused text entry and swipes. Runtime permissions are granted during install and supported remaining prompts are handled automatically. iOS supports screenshots, BDC taps, text, swipes and alerts. iOS recording returns `UNSUPPORTED`; Android reboot remains unsupported.

The iOS tap path reuses the lease's private BDC companion and verified installed-app metadata. It checks the provider generation and exact foreground bundle before input, rechecks app metadata on the first tap after relaunch or app switch unless an intervening action already did so, and uses a recent verified viewport for a fractional tap when available. Healthy taps do not poll alerts. On a foreground/mutation failure, `--alert-proof` captures the exact prompt without tapping it, and uncertain input is not replayed. `tapped: true` means BDC acknowledged input, not that the screen changed; verify the result with a screenshot or other app readback.

`open-url --cold-start true --alert-proof /task/prompt.json` accepts a fresh, never-launched-by-the-controller install, or a recent same-lease verified termination. Both require a fresh exact-process absence readback before dispatch; an unknown process state does not count as cold.

For Android `tap`, `swipe`, `text` and `screenshot`, `--transport native` selects Dora’s WebSocket transport. `res` still uses its private ADB connection to prove the exact app, foreground, and input scope; this is not an ADB-free lease. Input receipts say `deliveryStatus: sent`, not device acknowledgement. Inspect the next screen to verify the effect. No operation is replayed over ADB on failure. PNG and the existing Dora MP4 `record` path require `ffmpeg`; selectors, launches, logs and ownership readback continue through private ADB.

An opt-in iOS Edge URL install still uses the guarded BDC client for inventory, app metadata and cleanup, but sends the package to the provider using its Edge task API, not local BDC upload. Before taking a lease, run `res device dora-verify-url dora-ios --by HOLDER --project PROJECT --task TASK --url-file /task/ipa-url --artifact /task/App.ipa --sha256 SHA256 --url-receipt /task/ipa-proof.json`. Use a private file with the immutable, queryless `voffline.byted.org` build URL. All three paths must be directly inside the canonical task directory; artifact and proof must be new. On the lease, add `--transport edge --url-file /task/ipa-url --url-receipt /task/ipa-proof.json` to the ordinary iOS `install` with the same artifact and digest. The proof is valid for one hour. Edge forces provider re-signing and verifies terminal `succeeded` and exact app metadata. Never retry an uncertain submission or switch transports; `dora-cleanup` verifies the original task before app cleanup and retains quarantine if its identity or terminal state cannot be proven.

An individual controller lease with `--minutes 10` or more can opt into `--auto-renew-max-minutes N` (larger than the initial duration, at most 240). The same owner renews only between actions, checks extension of the original provider generation, and stops on uncertain renewal. This flag is neither automatic on one-shot runs nor a separate background daemon.

Dora iOS reboot needs 210 seconds of usable lease time plus cleanup reserve. It uses the pinned BDC transport, checks that the same provider occupation survived the restart, and requires a newer boot time and an unlocked screen before reporting readiness.

The executor still verifies the provider generation and exact phone, uses a private transport, journals installs before dispatch, and reads back app removal and occupation release. A changed generation never grants permission to operate another user's phone. Uncertain cleanup quarantines only the affected phone. A task worker retries with `res device dora-cleanup dora-android|dora-ios --prior /absolute/task/prior-receipt.json --by HOLDER --project PROJECT --task TASK`; no card or owner intervention is needed. The journal proves the original install inventory, cleanup checks the exact app again, and the marker clears only after removal and release readbacks. A different active occupation stops recovery until the phone is idle. Personal devices, iPads, iPhone 15 Pro Max and local registered phones are excluded. No account sign-in, purchases, messages in the user's name, local iOS signing material or app-data backups.

## S21

- `wake` uses a non-toggle wake key and dumpsys readback. `ensure-unlocked`, `launch` and `screenshot` read Android display and keyguard state. They can send `KEYCODE_WAKEUP` when the screen is off and `wm dismiss-keyguard` only when the showing keyguard is explicitly non-secure. They read back each change, never enter credentials, and stop on a secure or unverified keyguard. An awake, unlocked display can still produce black pixels (for example, `FLAG_SECURE`).
- S21 installs **over the top only**. The kit checks the installed signer set/version code and reads back package, label, build, signer and base-APK SHA-256. For test installs PackageManager grants declared runtime permissions for user 0 (`install -r -g`); the kit checks runtime readback and matching supported app-ops. `--no-auto-alerts` opts out. Any remaining runtime permission dialog is handled on launch/tap, choosing Always/While using/Allow as offered. Play Protect, AirWatch, signing or install refusal stops the run. Never uninstall, clear data, change enrollment, use raw ADB, or launch the original app as a fallback.
- `launch` resolves the owned package's launcher component in Android user 0, or uses the owned test app's explicit `--activity .Activity`. It refuses packages installed only in another user/profile. For test apps, repeated `--env` and `--arg` become JSON string extras `res_device_env` and `res_device_args`. The app must implement this contract.
- Launch requires a verified foreground and PID, including when Android brings a running task to the front. The foreground check polls for up to about eight seconds and uses the default-display, user-0 focused window, focused app or resumed activity, in that order. A foreign window overrides an underlying target activity. Launch failures include the masked command result and all three parsed focus fields. After a launch attempt, the kit records current display and keyguard state and tries to save a private PNG only if capture is still safe next to `--out` (the console log), or in the current task directory if `--out` is omitted; the failure receipt names the PNG or explains why capture was withheld or unverified. If the display went off during launch, the kit reports `SCREEN_OFF` instead of treating null focus as a parser failure. It does not wake or dismiss keyguard for diagnostic capture after a failed launch. Treat this PNG as private device evidence. With `--no-auto-alerts`, recognized Android runtime-permission dialogs return `SYSTEM_DIALOG` with the system package and any observed activity and window. The permission prompt may be included when UIAutomator can verify the same active controller window; it never returns the hierarchy. Default launch handles owned runtime permissions, not Play Protect, app updates or unrelated overlays. A failed or unverified launch is not permission to take app actions. `logs` uses exact PID-filtered logcat. `screenshot` uses `exec-out screencap`.

### Android account-app diagnostics

Use `res device logs`, `res device dumpsys` and `res device wake` for logcat, diagnostics and display wake on registered user-account devices. Raw ADB is not allowed on these devices.

Foreground-gated Android actions poll the default display's window focus and resumed activity while the app starts or switches activities. An exact user-0 package match can include an Android process suffix. A named foreign focused window is never overridden by a matching activity behind it. Lifecycle checks do not use UIAutomator.

`dismiss-debug-dialog` retries an invalid UIAutomator hierarchy up to three total attempts, then returns `DEBUG_DIALOG_DUMP_UNAVAILABLE` without another tap. A confirmation first seen after retrying the immediate post-tap dump is reported as pending instead of tapped.

For diagnostics and other actions that require a card, put these fields on its `asked` event. The card must be answered for the lease project. The normal interactive path above does not require these fields.

| Field | Value |
| --- | --- |
| `devices` | Array of exact res device IDs, for example `["s21"]`. |
| `deviceTestPackage` | Exact target package, for example `"com.ss.android.ugc.trill"`. |
| `deviceTestReadOnlyUrl` | One exact URL string or an array of exact URL strings. Each deep link must be approved as written, including query parameters. |
| `deviceTestKeys` | Array of allowed keys from `["HOME","POWER","BACK"]`. Omit it when there is no key step. |
| `deviceTestScreenRecord` | Set exactly `true` to approve full-screen Android test recording. An exact device, package and test/restore artifact SHA pin are also required. |
| `deviceTestScreenRecordMaxSeconds` | Optional integer from 1 to 180; default 180, hard maximum 180. |
| `deviceTestScreenRecordKeepOnForegroundLost` | Optional boolean, default false. Only explicit `true` permits keeping the MP4 after foreground loss; the command still fails. |
| `deviceTestUiTargets` | Array of exact `text:LABEL`, `desc:DESCRIPTION` or `id:RESOURCE_ID` selectors. Append `@row:LABEL` for an exact row anchor. |
| `deviceTestText` | Array of exact test strings, at most 64 characters each, without newlines. Never use it for login or account data. |
| `deviceTestTextField` | One exact `id:` selector for the focused editable test field, optionally with `@row:ANCHOR`. The resource ID must survive typing. |
| `deviceTestSubmit` | Boolean `true` only if the card also authorizes submitting the approved text from the approved field. |

Record exact scope on `asked` and any user-selected changes on `answered` (`approved: false` records a refusal). Only the rules owner may supplement an answered card via a `scope` event: use the same `id` and `project`, `by` set to the rules owner's session ID, and `scopeSource` equal to the original title. A peer's appended scope is not approval: scope change needs a new user card or the rules owner.

For iOS, the kit accepts an IPA in place of a pinned extracted `.app` only as another form of the same artifact. When the file is supplied or available from the prepared loan, the kit checks the exact IPA SHA-256, unpacks it with `scripts/res/device-core-ipa.py`, and checks the extracted app with the same digest algorithm as `res device artifact-digest`. For carded same-project preparation, supply `--artifact /absolute/build.ipa` with the IPA pin. The receipt records the mapping and the matching test or restore field in `artifactEquivalence`; the prepared and installed IPA pins remain unchanged.

To record previously verified equivalence when the IPA file is not available to the check, append one row to `board/cards.ndjson` after the currently effective approved answer:

```json
{"event":"artifact-pin-supplement","card":"C-…","at":"2026-12-10T10:00:00.000Z","project":"project-slug","ipaSha256":"<64 lowercase hex digits>","appSha256":"<64 lowercase hex digits>","evidence":"<path or reference to the extraction command and its digest output>"}
```

The extracted app digest must already be pinned in the same matching card scope and role (test or restore). The row cannot change the project, device, bundle, action or uninstall permission. A later answer or withdrawal invalidates the earlier supplement; conflicting mappings for the same IPA are not used. A measured mismatch is refused even if a supplement says otherwise.

- Card-free launch/navigation/screenshot use the registered target and an unlocked screen; do not include `--approved-card` for the lease-only path. For explicitly card-scoped navigation, `open-url --url URL --approved-card CARD` requires the recorded exact URL. Use `--receipt FILE` to record the run start and target PID for subsequent scoped logs.
- `dumpsys --service activity|package|meminfo|audio|media.audio_flinger --out FILE --approved-card CARD` writes package diagnostics or audio lines associated with the selected package or its PIDs. An audio sample with `evidence: UNVERIFIED` did not contain matching lines.
- `dismiss-debug-dialog --approved-card CARD [--out PREFIX]` is Android-only. From the task directory, run it with the exact registered bundle and name to dismiss an in-house host dialog such as `ErrCode:2 Sandbox-AG Control`. It taps one verified `IGNORE FOREVER` button and logs it. If that tap immediately raises the approved app's own "Are you sure you want to ignore it?" dialog, it taps and logs one exact `Confirm` button only while the app owns focus. A pre-existing confirmation returns `DEBUG_DIALOG_CONFIRMATION_PENDING` without a tap. Success requires both dialogs to be gone. The task directory gets redacted `PREFIX-before.xml` and `PREFIX-after.xml` for the first tap, `PREFIX-confirmation-before.xml` and `PREFIX-confirmation-after.xml` for the second, and a final `PREFIX-after.png` screenshot. The default prefix is unique. A mismatch or failed readback stops the test; do not fall back to a generic tap or another button. The iOS WDA path supports ordinary taps and permission alerts, not this Android-specific debug-dialog handler.
- `logs --seconds 1..7200 --out FILE --approved-card CARD` (bounded by the remaining lease) captures logcat for the app's main PID starting at the device clock. Use `--tag TAG` for a single exact tag and `--since-receipt FILE` to include the approved navigation run, up to ten minutes later, while the original PID is still present. For `--since-receipt` the output uses device epoch timestamps. The receipt records `coverage: VERIFIED` if the earliest returned entry is timestamped at or before the receipt start time; otherwise it records `coverage: UNVERIFIED` with a message and still succeeds. An empty or filtered result cannot prove older entries were retained. `--grep LYRIC_DIAG` selects a fixed string in the message text, even when the tag is a shared SDK tag. Repeat `--grep` to accept any of the strings; combining it with `--tag` requires both the tag and a message match. Up to 16 nonempty strings of 256 UTF-8 bytes each are allowed, with no regex or shell interpretation. Filtering runs in the host stream reader before the 24 MiB output budget, and retained evidence and receipt grep strings pass through the same masking. The option also works on ordinary owned-app Android logs and process-filtered iOS syslog; Android requests threadtime format to exclude headers from matching, including tags containing colons. Native stderr diagnostics retain their existing output budget.
- `keyevent --key HOME|POWER|BACK --approved-card CARD` verifies the target app is running. HOME requires the app in the foreground and verifies it left the foreground. POWER requires the screen to be on and verifies it went off or started dozing. BACK requires the approved app in the foreground with the screen on and unlocked, then reports whether the app is still in front; verify the expected page separately. Check keyguard state separately when a test requires a locked screen. Stop at passcode or sign-in prompts.
- For a lock-then-wake test, check `screen-state` is `on`, send one approved POWER event, then read `screen-state` to confirm off/dozing and check `locked` if that is required. Use `wake` to turn the display back on or `ensure-unlocked` when the next step needs an unlocked screen. Read back the requested state before proceeding. Never send POWER to wake a dark or dozing screen.
- `ui-dump --out FILE --approved-card CARD` records only the focused approved Android app’s hierarchy, with text and descriptions masked by default except exact card labels and short, non-account-like clickable leaf labels outside rows containing other text. It fails cleanly if UIAutomator cannot dump the page, including some pages with playing video.
- `tap` and `text` need no card for leased UI tests. Element taps require a stable visible match in the target app’s unobscured window; coordinate taps check the same window geometry. Text must be printable ASCII in a focused editable non-private field; the kit does not type account credentials. For explicit card-scoped Android input, the selector/field/value/submit must be on that card. Private evidence uses the launcher task directory or an explicit matching `--task-dir`.
- Card-scoped system key events and diagnostics do not grant raw ADB or unscoped UI control.

APK inspection uses Android build-tools 34 or newer and JDK 17, including the Homebrew OpenJDK 17 and shared VESDK SDK on the main mini. The APK manifest supplies the actual display label. The S21 profile maps the legacy Trill registry name to the verified label `TikTok`. When base APK metadata is unavailable, try the package-manager dumps and accept a label only when it is explicitly present. Installation still requires the original APK signer.

Within one lease, commands can reuse verified base APK identity while the installed version code, last update time and APK paths still match a live package query. A missing or changed marker requires fresh inspection. Installs always inspect before and after the change. Ownership and approval checks are not cached. On iOS the live app inventory already supplies the identity and is read on every check.

- `volume` reports the active media route and its range. `--set N` rechecks the value. Speaker volume and Bluetooth or remote-submix captures can differ. Use the approved audio time window and the task's PCM policy.
- Do not treat the state found at lease start as correct. The shared phone profiles declare Airplane Mode **OFF** and Wi-Fi **ON**; only the rules owner changes `radioBaseline` in the reviewed device profiles. Bluetooth and Cellular Data have no declared expectation for these phones; no network label is required or captured. The baseline describes the hand-back state, not an instruction to change a radio without an active lease.
- `safe-state --snapshot FILE` captures observed run-start values and flags any known departure as `RADIO_BASELINE_MISMATCH` in its receipt and a durable res note. `--restore FILE` accepts only a snapshot from this lease generation (not a previous lease or an older unbound snapshot). It restores declared radio values instead of inheriting drift. Other fields use verified snapshot values. Cellular Data is restored only from the lease snapshot; its readback may be unreliable on the dual-SIM S21, so verify the intended SIM manually if it matters. It rereads after each change, starting with Airplane Mode because that switch can affect other radios. If a verified switch differs from the baseline, restore reports `RADIO_BASELINE_MISMATCH` and gives the Settings action. If a switch could not be read, restore reports `RADIO_UNVERIFIED` instead; do not claim the field restored. On a profile without an observation backend, a matching verified or manual reading from the same lease prevents a repeated radio note. The receipt retains that reading and its timestamp separately from the current unverified fields; a reading from another lease cannot satisfy this check. Screen and iOS volume remain read-only to the toolkit.

## Evidence and hand-back

- `res device netroute DEVICE` uses the current lease identity, needs no card, and emits JSON on stdout plus `CLEAN`, `NOT_CLEAN(fields)`, or `UNVERIFIED(fields)` on stderr.
- Android reads global/PAC and active Wi-Fi proxies, private DNS, always-on/active VPN, and serial-scoped ADB tunnel mappings; iOS reports unsupported fields as `UNVERIFIED` without opening Settings.
- `res device netroute DEVICE --clear` resets Android `http_proxy` with `:0`, then deletes the four separate host, port, exclusion and PAC keys and reads them back. Deleting `http_proxy` alone leaves the proxy active.
- `--clear` removes and verifies only ADB mappings added since a verified take inventory; it leaves pre-existing mappings, Wi-Fi selection, VPN and private DNS alone and reports what remains.
- Take saves the route snapshot; `safe-state --restore` clears temporary Android overrides and compares to it (global proxy must always be clean). Return/hand-back rechecks live, blocks verified drift with the exact remedy, and reports `UNVERIFIED` without blocking.

Use `res device artifact-digest PATH` on the artifact's host to print the install kit's SHA-256 without a device lease. For APK/IPA files it hashes the file bytes. For `.app` directories it hashes a compact JSON array, sorted lexicographically by the sequence of relative path components, not by the slash-joined path string. Each regular-file entry is `[path,"file",sha256]`, and each symlink entry is `[path,"link",target]`. JSON uses ASCII escapes for non-ASCII characters. Pin the result with `--sha256`. `--signer` optionally pins the public SHA-256 signer fingerprint. `install --receipt FILE` records host, package, installed build, package hash and signer. Keep installed app builds and service build-info separately in the project receipt.

`safe-state` requires `--reason "<test purpose>"` for a preset that changes a radio. `--restore` defaults to `restore declared baseline`; pass `--reason` to override it. The toolkit appends a durable note under `res`'s `notes/<device>.radio.jsonl` before dispatch (owner/holder, project, task, lease, time, reason and planned restore), then records changes and readback. Pending restore plans remain visible in `res device info`, `res status DEVICE` and the hand-back receipt until a later readback verifies the planned values. A preset is temporary and never updates the profile. An approved project-local/manual runner outside the toolkit must record its own radio changes and supply fresh readback.

`res take DEVICE`, `res status DEVICE`, `res device info DEVICE` and `res return DEVICE` show last known radio evidence and its age without probing the radio switches. A mismatch stays flagged until a later readback verifies the affected fields. A `RADIO_UNVERIFIED` note does not replace a verified value or clear a mismatch. It goes away on a later readback of the affected field or at the next lease. Return journals `phase: return` once per lease for a verified mismatch, but still releases the lease; an unverified note alone does not generate a return row. If older journal history exceeds the read limit, the toolkit flags that history as `UNVERIFIED` rather than assuming the baseline was restored. A hold alone does not prove radio state.

For iOS developer-signed apps, `install` and `verify-developer` refuse fresh (at most 60 seconds old) same-lease evidence of Airplane Mode ON or a confirmed absence of a network path with `IOS_TRUST_NEEDS_NETWORK`. Restore Airplane Mode OFF and verify a working network, then retry. If evidence is inconclusive, the toolkit prints a reminder and includes the last known offline state and its age when available. Read-only `preflight` is advisory. Wi-Fi ON is not proof of connectivity; an approved runner may include boolean `wifiConnected` or `networkReachable` when actually verified.

Already-trusted developer apps can `launch`, `wake` or `open-url` offline. If the last known readback shows the device is offline, a pending same-lease radio change that explains it (for example `webview-silent` or `vak-offline`) allows the launch with a reminder. Otherwise the launch stops with `IOS_OFFLINE_UNEXPLAINED`; for deliberate offline tests, pass `--offline-ok "<reason>"` to record an override for that command. Waiting does not clear an offline readback. `--offline-ok` does not bypass `install` or `verify-developer`.

For a device without a calibrated observation backend (such as iPhone 8), the current lease holder checks the switches in Settings and records what they actually saw. This command only journals the readback; it does not change switches or verify network reachability:

```sh
res device safe-state iphone8 --by HOLDER --project PROJECT --task TASK \
  --manual-readback airplane=off,wifi=on --reason "HOLDER checked both switches in Settings" --receipt NEW_FILE
```

Use `on` or `off` for each switch you checked and a reason of at least 12 characters naming who checked and how. Android and iOS profiles with approved WDA reject manual readback; use `--observe` with approved runner evidence instead. Take, status, info, return and the hand-back receipt label manual readings with their owner and reason. Manual evidence never satisfies or silences the iOS trust readiness reminder, even for Cellular Data ON. A matching readback clears the affected mismatch or unverified note; a verified difference records a mismatch. Do not combine `--manual-readback` with a restore, snapshot, preset or runner backend. If handing back with the manual receipt, retain any separate evidence for non-radio cleanup.

Supply `safe-state --observe FILE` only with a calibrated project observation from this lease. The JSON fields are `device`, `project`, `task`, `leaseStart` (from `info`), `leaseGeneration` (also from `info`; recommended for runner files, mandatory in toolkit snapshots), `observedAt` (ISO time within 60 seconds), `source` (`approved-wda` or `test-app`), and `fields`. Radio values are booleans. iOS volume is a percentage. A missing, stale or superseded field cannot stand in for a readback. `preflight --observe FILE` can also record iOS radio and network readback. Save the resulting per-field evidence via `--receipt`.

Stop only owned processes and helpers. After final state readback, use `hand-back --state-receipt FILE --receipt NEW_FILE`, optionally with the exact owned `--bundle` and `--name` to stop and verify that app. It returns the lease and independently queries the holder. If a field or cleanup cannot be proved, preserve its `UNVERIFIED` status. Existing guarded wrappers may instead keep ownership of `res return` and attach their independent readback to the safe-state receipt.

Keep project-specific navigation, authorized permission dialogs, taps, network/UI selectors, app fixture outputs and benchmark evidence in existing guarded runners during migration. Keep old iPhone 8 perf/Lynx apps and any other project's app untouched. iPad Air remains ask-user and unavailable to VAK, with no qualified toolkit backend. The personal iPhone 15 Pro Max is denied before transport. See the standing device and login-state rules for the exact limits on device work. [Global rules](global-rules.md)
