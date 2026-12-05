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

Use the project's guarded executor to verify continuous idle and affected project releases. Take the lease from its long-lived wrapper, with the holder PID and a deadline that leaves time for cleanup. Check the exit status before issuing actions. A toolkit command matches the active lease's holder, project, task, local host, PID and age. A hand-back receipt is separate from take admission.

```sh
res take "$device" --by "$holder" --project "$project" --task "$task" \
  --pid "$$" --until '+90m' --for 'own test app acceptance'
res device preflight "$device" --by "$holder" --project "$project" --task "$task" \
  --bundle "$bundle" --name "$name" --thermal
```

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

Compare the ISO `executedAt` values in action results and JSON receipts for timed samples. This is the controller's dispatch time for the action or sample, after its prechecks, not the time you started the CLI. For a multi-command observation without a primary command, it marks the first dispatch. `observedAt` (when present) is the completed readback time.

## Open a URL in an owned test app

Use `res device open-url ID --by HOLDER --project PROJECT --task TASK --bundle BUNDLE --name NAME --url 'demo://control/props?count=3'`. Use a qualified shared device and a live lease; the installed name and version must match the current project's `res device-app` registration. The original registration may be from another task in the same project. Do not supply a card for an owned app. Protected account apps still follow the separate card path below. The kit does not open URLs on iPhone 15 Pro Max or iPad Air.

- **iOS:** The scheme must appear in the installed bundle's URL type metadata or its ownership record. If iOS does not expose the declaration, the lease holder can repeat `--url-scheme demo` style options on an ordinary `res device-app claim` for the same bundle, name and installed version. List the schemes again when reclaiming the app; a new claim does not inherit them. CoreDevice gets the payload with explicit activation of the exact bundle; there is no unscoped URL or DVT fallback. The result verifies the app PID and reports `foreground: "UNVERIFIED"`, as on the iOS account path: CoreDevice's PID readback does not identify the visible app. If the device lacks the CoreDevice payload backend, stop.
- **Android:** An exact VIEW intent for the URL must resolve inside the installed package in user 0, even if the scheme is in the ownership record. The kit pins the resolved activity and waits for stable, matching foreground evidence (up to 20 seconds). A foreground mismatch fails the step without capturing another app's screen. `--receipt FILE` is available on Android; successful readback identifies the package, not the page or the in-app command result.

## Approved iOS account-app tests

On iPhone 8 and iPhone 11, `preflight` without wake can identify the registered TikTok account app. Installation also requires an answered `--approved-card` for the lease project, an existing app registered to the current task, matching name and build, an absolute artifact path, and a matching SHA-256. The kit installs in place, reads back the installed name and build, and updates the ownership registry under the held lease.

When the user's card approves a test of the signed-in app, supply `--approved-card CARD_ID --bundle ID --name NAME` on each `wake`, `preflight --wake`, `launch`, `open-url`, app-scoped `screenshot`, or `logs` (process-filtered iOS syslog) step. The card must be answered in the board log for the lease's project, and the app registry must name the project and current task. The kit records the card ID in the resource action log. The iOS account path uses these verbs. Android has a narrower card-scoped path below.

Under worker rule .24, use the signed-in app only as the approved target and follow the exact path named in the brief. Gate each step on successful readback of the preceding step. Verify the expected foreground before collecting an app screenshot. Stop if the entry is missing. Never launch the account app as a fallback after a failed install or precondition. Launch has no custom arguments or environment on this path. For `open-url --url URL`, the card's `asked` event must record the exact approved read-only navigation URL in `deviceTestReadOnlyUrl`. The kit passes it to the named app using CoreDevice. If that backend fails, stop the plan. Uninstall, clear-data, login, logout, and account writes are outside this approval.

## Approved app replacement and restore

For a transfer across projects, while the recipient holds the device lease, record the current owner's approval with `res device-app claim --transfer-approved-by OWNER --reason REASON --prepare-replacement SHA256`. The claim takes the recipient's project and task and the intended new name and version in `version/build` form. The registry retains the installed app's owner, name and version during preparation.

Use `res device install --replace-approved-by OWNER` with the pinned artifact and its exact display name. Use `--restore-for OWNER` with the original owner's separately pinned artifact and its display name while holding the borrower project/task lease. Both operations require the installed app to be stopped. On iOS the signed team and application-identifier prefix must match. On Android the signer set must match and the version code must permit an in-place update. For iOS and Android, the answered `--approved-card` must cover the exact project, device, package and SHA-256 of a protected install or replacement: use `testArtifactSha256` for the candidate and `restoreArtifactSha256` for the original (each accepts a full digest or an array; `testApkSha256` and `restoreApkSha256` are accepted aliases). A hash-pinned test checks the installed APK or, on iOS, the verified kit install and matching app location in the same lease.

For a protected Android account app already registered to the current project and task, use `res device-app claim --device ID --bundle BUNDLE --by HOLDER --project PROJECT --task TASK --name TEST_NAME --version VERSION/CODE --prepare-replacement TEST_SHA256 --approved-card CARD`. Preparation records the pending card and test APK pin, and reads the original's name, version and SHA-256 from the installed single APK. It does not install or stop the app. Have the byte-identical original APK ready; compare its SHA-256 with `replacement.original.sha256` from preparation before proceeding. A split installation is refused. The test APK must retain the original version code so both directions can use `install -r`.

After stopping the original app, run `res device install ID --by HOLDER --project PROJECT --task TASK --bundle BUNDLE --name TEST_NAME --artifact /path/to/test.apk --sha256 TEST_SHA256 --approved-card CARD`. The pending loan supplies the owner (or add `--replace-approved-by PROJECT`). After stopping the test app, use `--restore-for PROJECT` with the same card and the recorded original name, artifact and SHA-256. The kit checks the installed APK against the loan, verifies the signer set before each install, and logs each dispatch in `log.tsv` with the card ID. It closes the loan only after the original APK and registry readback match. No uninstall, data clearing or downgrade flags are used.

If replacement installs the pinned test APK but post-install verification or registry completion fails, stop dependent test steps. Registry lock contention is retried with backoff without reissuing the install. The owner may use the same card to terminate the recorded test app and restore the exact original even if the loan still shows `pending`; the kit must freshly verify the test APK's name, version and SHA-256 first. If the exact original APK is installed instead, use `res device cancel-replacement ID --by HOLDER --project PROJECT --task TASK --bundle BUNDLE --approved-card CARD` to remove the pending loan without modifying the device. Do not continue if neither APK can be verified.

The claim changes only after installed bundle, version and display name readback. A successful restore returns the claim to the original project and task. Use a new `--receipt` path per install to preserve both identities and the recorded approver. If an install or readback fails, stop dependent actions and have the owner reconcile the observed install and registry before further operations.

## iPhone 8

- `wake` launches the exact owned app with the iOS 16 DVT path and captures the screen. If the DVT launch succeeds but the capture is black, or DVT explicitly reports that the backend is unavailable, try the same app with the CoreDevice wake path. A live PID and visible pixels still need project foreground validation. T416's black polling preceded the confirmed launch-to-wake path.
- `install` supports a signed .ipa or .app. The kit checks package metadata and the public signer, stops the exact owned installed process, checks the installation receipt and reads app identity and build back before registration. Keep the matching classic DDI available. Remount only in the authorized recovery path after a DVT failure or reboot.
- `launch --out console.log --seconds 8` captures both standard streams via DVT. Put machine-readable app receipts on stderr and check a unique marker. `logs` collects process-filtered syslog, which can redact lines or drop its connection.
- An owned non-account helper without version fields can use `terminate` and `launch` only when the observed bundle and exact display name match the owned registry row and the version fields agree. Use `-/-` or `unknown` for two absent fields, or `VERSION/-` or `-/BUILD` for one absent field. Account and protected apps still require both version fields.
- `screenshot --out …` uses DVT. Leave a gap after the previous DVT sampling session. Use core lifecycle operations through this kit or one project-owned DVT connection during an active benchmark.
- `volume` reports `UNVERIFIED` unless supplied an owned app's named `--app-receipt` containing `outputVolume=`. T206 measured 0.25 that way. Use an approved zero-PCM fixture when silence is the requirement. Setting iOS 16 media volume needs Settings or physical controls.
- `safe-state` records available fields and accepts fresh runner evidence. Without a calibrated Settings backend, radio and volume restoration stays with the project executor. Keep app/System UI lock and screenshot evidence separate.

## iPhone 11

- `install` takes a signed .app over CoreDevice. Stage the signed app on the designated host. Guard the registered name and build, especially for borrowed IDs such as `com.ss.iphone.ugc.TrillInhouse1`. The kit queries the installed URL before mapping a process PID back to an owned app.
- `launch` accepts repeated `--env NAME=VALUE` and `--arg VALUE`. Keep the values limited to non-sensitive test inputs. Add `--out …log` for a fresh bounded console attachment, with `--seconds 1–60`. Capture readback proves an owned PID, while project oracles prove the expected page and current-run app marker.
- `screenshot` uses DVT, since devicectl has no still-screenshot command. Keep DVT and CoreDevice sessions separated per device. The kit supplies per-device exclusion and spaces CoreDevice launches and installs on the same host. Existing runners should yield their own DVT/WDA capture session before other exclusive sampling. On 10002, the kit checks trust text, lock and explicit concurrency evidence. Ambiguous 10002 is a stop. Explicit contention outside a trust/lock/signature failure is retried once after host staggering.
- `verify-developer` attempts launch of the exact guarded test app. With a confirmed Verify App prompt, use an approved network that reaches ppq.apple.com, check automatic date/time, open Settings → General → VPN & Device Management and select only the matching Developer App → Verify App. When no matching entry exists, an online direct launch of the same package may perform verification. Use the authorized project UI path when available. Once a confirmed blocker has no usable authorized UI path, run `verify-developer --manual` to format the exact Chinese action for an orchestrator card. Resume with a fresh precondition and the same installed identity.
- For an existing owned WDA session, `safe-state --wda-bundle ID --wda-name NAME --wda-session ID` opens a serial-bound USB forward. It checks the calibrated 414×896 pt geometry, reads unique Settings controls and performs radio changes only for an explicit restore or preset. The Volume Adjustable element is read-only. The Webview T380 preset `webview-silent` means airplane on, Wi-Fi off, Bluetooth on and volume 0. The VAK `vak-offline` preset leaves volume outside the preset. Use an alternative runner with `--observe FILE` when the bound calibration does not apply. An alert or ambiguous control makes affected fields `UNVERIFIED`.
- Record Mac mute independently in the owning harness and restore it separately. Keep only explicitly approved network, proxy and app-specific changes in the owning harness.

## Dora remote iOS (`dora-ios`)

The `dora-ios` lease profile selects one exact idle, online, public physical iPhone in the CN pool running iOS 17 or newer. It is registered only in the executor's memory after `device get` and the current user's occupied list confirm the generation returned by `occupy`. The maximum lease is 1,800 seconds, with no renewal. Local registered devices, iPads, and iPhone 15 Pro Max are excluded. The approved executor is the main mini, where the private BDC client is installed.

```sh
res device dora-run dora-ios --by HOLDER --project PROJECT --task TASK \
  --serial SERIAL --model 'iPhone 17' --os 26.6.1 --seconds 600 \
  --screenshot /task/screen.png --receipt /task/receipt.json
```

Both output paths must be new files in a task directory outside worktrees. The receipt contains the selected serial/model/OS, observed iPhone hardware model and OS, stage timings, outcome categories, screenshot hash, and cleanup readback. No address, occupancy ID, occupier, or raw BDC/provider reply is serialized.

The official standalone BDC client is pinned in `references/device-profiles.json`: version **1.0.0.44**, SCM revision **16a5102b8925c49d074abaca8bcf50e888f8a984**, executable SHA-256 **5f071ac04e76b16a328e98652dd6788bfbe9280d18a37e6d9499bbe5e9053411**. The ARM64 Mac member is `./bdc_mac` in the official archive. The executor verifies the executable hash before waiting for its transport lock and again after acquisition. The client lives under `~/.claude/orchestrator/_shared/tools/bdc/R-dora-ios-res/`; it is not installed on the global PATH. The official installer also modifies shell startup files and signs its copied binary, so the kit extracts only the selected archive member without running that installer.

Official sources:

- [BDC installation](https://cloud.bytedance.net/docs/bits/docs/6480709f2207580224c6b2d2/6576fac15328da02fc3dd077)
- [Standalone command reference](https://bytest.bytedance.net/base/file/s/obj/auto-test-tos/scripts/COMMANDS.md)
- [iOS command reference](https://cloud.bytedance.net/docs/bits/docs/6480709f2207580224c6b2d2/675157793e27b9036188bebc)

The executor obtains `device bdc` only after the lease readback, then uses documented `connect`, `list-devices --type iOS --option udid`, and `get-deviceinfo --argument ProductType|ProductVersion` commands. Every remote command explicitly selects both the leased serial and its companion. BDC's documented `~/bdc_config` files live in a fresh private subprocess home, which is deleted after cleanup. It never scans the caller's client configuration or USB devices.

Identity requires Dora's lease, model and OS metadata plus an exact BDC UDID match. ProductType and ProductVersion are best-effort evidence: each read records `VERIFIED` or `UNVERIFIED`, and an unavailable, unknown or mismatching metadata reply allows the next read and official screenshot while the lease and UDID gates continue to hold. Unknown JSON replies record bounded top-level types and nested key names, omitting private-looking names and all arbitrary values. Parsing supports nested objects, data/result wrappers, key/value arrays and JSON strings as well as the documented scalar, key/value and XML replies.

Screenshots use only documented `bdc screenshot`. The PNG must be complete before it is copied to the requested output. There is no Android screen fallback, UI setup, WDA installation, app install/resign/launch, settings change, pairing, debugger attach, or whole-device log capture. A missing official screen path produces `UNVERIFIED`; a required command or lease/UDID readback failure stops subsequent device steps. A run can report `PASS` with `UNVERIFIED` metadata when the screenshot and all required identity and cleanup checks succeed.

Cleanup removes only the private BDC route, reads back its absence, deletes the private client directory and reads back its absence, then releases the lease only when the current generation and occupancy still match and enough time remains. Lost release replies are read back rather than retried. An ambiguous occupy reply never causes a release by serial. The transient registration is removed on exit. Unverified cleanup writes a marker containing the receipt path, without the device identity, at `locks/.device-kit-dora-ios-quarantine.json`; future iOS leases stop until the resource owner verifies that receipt and clears the marker.

For the card-scoped install trial, an absent fixture only closes an install that received a definite re-sign or install rejection and a numeric BDC exit code without a timeout. Missing or ambiguous results, including an acknowledgement without the fixture, quarantine the run. The owner-approved `--reconcile` command removes only the unchanged marker for its exact prior receipt, under the transport lock, after it saves verified fixture-absence and lease-release readbacks. It leaves replaced and multi-receipt markers in place.

Phase A uses fake devices and client commands only, apart from public inventory/schema queries and client help. Stop after the local commit and wait for the owner's landing note. Phase B permits one read-only run of at most 600 seconds on one idle iPhone, with a maximum of two phones overall; it must be separately resumed after that note. Documented capabilities and fake results do not prove a live BDC connection or screenshot.

The separate `C-20261205-dora-ios-install` fixture trial adds paired `--ipa /task/DoraIOSTrial.ipa --sha256 SHA256` to this command. It requires the exact task/project and IPA hash in the profile, with a 360 to 900 second lease and no renewal. The normal command remains read-only. The install trial requires physical iPhone/OS readback and initial app absence, requests BDC server-side re-sign, and verifies bundle/name/version/build before launching once. Install receipts retain only exit status, bounded reply shapes and diagnostic categories. A recognized failure cancels launch; an unfamiliar reply requires exact on-phone identity before advancing. A PNG is published only with matching foreground readbacks. Cleanup uninstalls only when initial absence, the dispatched pinned install, current fixture identity, and the original lease/UDID prove ownership. Unverified app cleanup activates quarantine. The owner-authorized `--reconcile` exception is bound to the original trial receipt and its exact phone; it cannot upload, launch or take a screenshot. No local signing, device settings changes, URL staging, or second install/launch/uninstall in the same lease.

## Dora remote Android (`dora-android`)

Card **C-20261204-dora-android** covers one idle public physical Android in the CN pool, for at most 1,800 seconds without renewal. Use the main mini's scoped executor, not the default ADB server:

```sh
res device dora-run dora-android --by HOLDER --project PROJECT --task TASK \
  --serial SERIAL --model MODEL --sdk SDK --artifact /task/signed.apk --sha256 SIGNED_SHA256 \
  --screenshot /task/dora.png --log /task/dora.log [--seconds 90..1800]
```

When choosing a candidate from the public idle list, prefer Samsung, Google, Motorola or Sony. The executor rechecks the selected candidate's reported manufacturer before occupancy and skips OPPO, OnePlus, realme, vivo, iQOO, Xiaomi, Redmi, Honor and Huawei by default. If explicitly asked to use one, pass `--allow-confirmation-vendor BRAND` for that exact brand; this does not authorize interacting with a confirmation dialog. The receipt gives only categorized install and cleanup outcomes, not raw ADB replies. `CONFIRM_PENDING_SUSPECTED` is a timeout on an explicitly selected confirmation-prone brand, not proof of a dialog.

Have the signed, registered artifact and shared signing receipt ready before taking the lease. Only the unique blank `org.example.doratrial.r20261204a93c` fixture is allowed: SDK default debug key, certificate SHA-256 `7da789c9…71af`, no permissions, no network or login. Check the PNG visually for `R-DORA-A93C` and no other content. The JSON result gives per-step wall times and cleanup readbacks; the log contains only the fixture's PID/tag-matched resume marker.

The wrapper verifies Dora occupancy and generation before registering a lease-scoped profile in memory. No permanent `res add`, endpoint/serial log or shared ADB transport is used. The profile, serial, generation, private endpoint and installed-app claim are not reusable outside the wrapper. User 0 must be active and the only full or non-profile user; extra users must be explicitly identified as profiles or clones. Incomplete inventories and additional full users fail closed. Failure evidence may contain only user IDs and sanitized flag names/types, not user or account names.

The typed sequence is install without replace, verified launch, foreground, screenshot, PID-filtered logcat, and `uninstall`. Install, launch and uninstall target only user 0; the fixture must be absent before install, installed only for user 0 afterward, and absent for every user after uninstall. Uninstall is internal and requires prior absence, an install issued by this lease, current ownership and the exact installed APK hash. It cannot be used on an account/protected app, S21, iPhone or an arbitrary installed APK.

On error or interrupt the wrapper cancels dependent steps, attempts only verifiably owned cleanup, disconnects and stops its private ADB, releases the same Dora generation and checks both detail and occupied inventory before deregistering. An ambiguous acquisition is never blindly released or retried. `UNVERIFIED` means stop and reconcile with the owner, not try another phone. If the controller is forcibly killed before it can call the provider, the private ADB shuts down on pipe EOF and Dora's original deadline bounds the server-side lease.

## S21

- `wake` uses a non-toggle wake key and dumpsys readback. `ensure-unlocked`, `launch` and `screenshot` read Android display and keyguard state. They can send `KEYCODE_WAKEUP` when the screen is off and `wm dismiss-keyguard` only when the showing keyguard is explicitly non-secure. They read back each change, never enter credentials, and stop on a secure or unverified keyguard. An awake, unlocked display can still produce black pixels (for example, `FLAG_SECURE`).
- `install` always uses `adb install -r`. The candidate APK is pinned by SHA-256 and validated with Android SDK `aapt2` and `apksigner`. In-place upgrade checks installed APK signature and version code. It reads back package, label, build, signer and exact base-APK SHA-256. The scratch copy contains only the installed base APK. Play Protect, AirWatch or signing failure stops the run. No uninstall, clear-data, enrollment/policy changes or logged-in fallback launch. The protected TikTok IDs use the limited card-scoped operations below and guarded in-place installation where the device profile allows it.
- `launch` resolves the owned package's launcher component in Android user 0, or uses the owned test app's explicit `--activity .Activity`. It refuses packages installed only in another user/profile. For test apps, repeated `--env` and `--arg` become JSON string extras `res_device_env` and `res_device_args`. The app must implement this contract.
- Launch requires a verified foreground and PID, including when Android brings a running task to the front. The foreground check polls for up to about eight seconds and uses the default-display, user-0 focused window, focused app or resumed activity, in that order. A foreign window overrides an underlying target activity. Launch failures include the masked command result and all three parsed focus fields. After a launch attempt, the kit records current display and keyguard state and tries to save a private PNG only if capture is still safe next to `--out` (the console log), or in the current task directory if `--out` is omitted; the failure receipt names the PNG or explains why capture was withheld or unverified. If the display went off during launch, the kit reports `SCREEN_OFF` instead of treating null focus as a parser failure. It does not wake or dismiss keyguard for diagnostic capture after a failed launch. Treat this PNG as private device evidence. Recognized Android runtime-permission dialogs, Play Protect, app-update dialogs and named system overlays return `SYSTEM_DIALOG` with the system package and any observed activity and window. The permission prompt may be included when UIAutomator can verify the same active controller window; it never returns the hierarchy. Launch does not tap or dismiss these overlays. A failed or unverified launch is not permission to take app actions. `logs` uses exact PID-filtered logcat. `screenshot` uses `exec-out screencap`.

### Android account-app diagnostics

Use `res device logs`, `res device dumpsys` and `res device wake` for logcat, diagnostics and display wake on registered user-account devices. Raw ADB is not allowed on these devices.

Foreground-gated Android actions poll the default display's window focus and resumed activity while the app starts or switches activities. An exact user-0 package match can include an Android process suffix. A named foreign focused window is never overridden by a matching activity behind it. Lifecycle checks do not use UIAutomator.

`dismiss-debug-dialog` retries an invalid UIAutomator hierarchy up to three total attempts, then returns `DEBUG_DIALOG_DUMP_UNAVAILABLE` without another tap. A confirmation first seen after retrying the immediate post-tap dump is reported as pending instead of tapped.

Put the following fields on the card's `asked` event. The answered card must belong to the lease project. Register the exact app to the current project and task before the approved operations.

| Field | Value |
| --- | --- |
| `devices` | Array of exact res device IDs, for example `["s21"]`. |
| `deviceTestPackage` | Exact target package, for example `"com.ss.android.ugc.trill"`. |
| `deviceTestReadOnlyUrl` | One exact URL string or an array of exact URL strings. Each deep link must be approved as written, including query parameters. |
| `deviceTestKeys` | Array of allowed keys from `["HOME","POWER","BACK"]`. Omit it when there is no key step. |
| `deviceTestUiTargets` | Array of exact `text:LABEL`, `desc:DESCRIPTION` or `id:RESOURCE_ID` selectors. Append `@row:LABEL` for an exact row anchor. |
| `deviceTestText` | Array of exact test strings, at most 64 characters each, without newlines. Never use it for login or account data. |
| `deviceTestTextField` | One exact `id:` selector for the focused editable test field, optionally with `@row:ANCHOR`. The resource ID must survive typing. |
| `deviceTestSubmit` | Boolean `true` only if the card also authorizes submitting the approved text from the approved field. |

Record exact scope on `asked` and any user-selected changes on `answered` (`approved: false` records a refusal). Only the rules owner may supplement an answered card via a `scope` event: use the same `id` and `project`, `by` set to the rules owner's session ID, and `scopeSource` equal to the original title. A peer's appended scope is not approval: scope change needs a new user card or the rules owner.

- `launch --approved-card CARD` starts only the registered package's default launcher activity with no custom environment, arguments or activity; it verifies a PID and foreground. `screenshot --out FILE --approved-card CARD` requires the running package in the foreground. `terminate --approved-card CARD` force-stops only that package and checks that its main and service processes are gone. On Android, `launch`, `dumpsys`, `screenshot` and `terminate` accept the installed original APK if its SHA-256 matches the card’s restore pin. `open-url` and `keyevent` still require the installed APK to match a test pin on a hash-pinned card.
- `open-url --url URL --approved-card CARD` opens the exact URL with a VIEW intent scoped to the approved package. If the package has no main PID before dispatch, it polls foreground for up to 20 seconds after Android accepts the intent, waiting past the starting window or splash activity for a stable activity in that package. This verifies the foreground package, not the page. A foreground mismatch reports focus and top activity and saves a diagnostic screenshot if the screen is on and unlocked. Use `--receipt FILE` to record the run start and target PID for subsequent logs.
- `dumpsys --service activity|package|meminfo|audio|media.audio_flinger --out FILE --approved-card CARD` writes package diagnostics or audio lines associated with the selected package or its PIDs. An audio sample with `evidence: UNVERIFIED` did not contain matching lines.
- `dismiss-debug-dialog --approved-card CARD [--out PREFIX]` is Android-only. From the task directory, run it with the exact registered bundle and name to dismiss an in-house host dialog such as `ErrCode:2 Sandbox-AG Control`. It taps one verified `IGNORE FOREVER` button and logs it. If that tap immediately raises the approved app's own "Are you sure you want to ignore it?" dialog, it taps and logs one exact `Confirm` button only while the app owns focus. A pre-existing confirmation returns `DEBUG_DIALOG_CONFIRMATION_PENDING` without a tap. Success requires both dialogs to be gone. The task directory gets redacted `PREFIX-before.xml` and `PREFIX-after.xml` for the first tap, `PREFIX-confirmation-before.xml` and `PREFIX-confirmation-after.xml` for the second, and a final `PREFIX-after.png` screenshot. The default prefix is unique. A mismatch or failed readback stops the test; do not fall back to a generic tap or another button. The existing bound iOS WDA path is calibrated for Settings only and does not support this operation.
- `logs --seconds 1..60 --out FILE --approved-card CARD` captures logcat for the app's main PID starting at the device clock. Use `--tag TAG` for a single exact tag and `--since-receipt FILE` to include the approved navigation run, up to ten minutes later, while the original PID is still present.
- `keyevent --key HOME|POWER|BACK --approved-card CARD` verifies the target app is running. HOME requires the app in the foreground and verifies it left the foreground. POWER requires the screen to be on and verifies it went off or started dozing. BACK requires the approved app in the foreground with the screen on and unlocked, then reports whether the app is still in front; verify the expected page separately. Check keyguard state separately when a test requires a locked screen. Stop at passcode or sign-in prompts.
- For a lock-then-wake test, check `screen-state` is `on`, send one approved POWER event, then read `screen-state` to confirm off/dozing and check `locked` if that is required. Use `wake` to turn the display back on or `ensure-unlocked` when the next step needs an unlocked screen. Read back the requested state before proceeding. Never send POWER to wake a dark or dozing screen.
- `ui-dump --out FILE --approved-card CARD` records only the focused approved Android app’s hierarchy, with text and descriptions masked by default except exact card labels and short, non-account-like clickable leaf labels outside rows containing other text. It fails cleanly if UIAutomator cannot dump the page, including some pages with playing video.
- `tap --approved-card CARD (--element-text TEXT | --element-desc DESC | --element-id ID) [--row-text ANCHOR]` taps one visible, enabled match on the approved app, with no raw coordinates or row index. It saves a private post-tap PNG only if the app still owns focus. An unresolved selector returns the path of a masked hierarchy. The dump and tap evidence stay under the launcher’s task directory (`CODEX_WORKER_TASK_DIR`); standalone callers provide `--task-dir DIR`. The directory must resolve to an existing `tasks/TASK` beneath `~/.claude/orchestrator/` or `~/code/.claude-data/orchestrator/`, with `TASK` matching `--task` and the lease. `--out` must resolve inside that directory.
- Android window verification failures for tap and text report a reason and the path to a private JSON dump of allowlisted window geometry. Text uses the same task-directory validation as tap.
- `text --value VALUE --approved-card CARD [--submit]` sends only the exact listed value to the focused editable field matching `deviceTestTextField`. It supports printable ASCII without literal `%s`. With `--submit`, it also needs `deviceTestSubmit: true` and reverifies the same field before sending ENTER. It never handles password fields or grants a separate ENTER key action.
- Tap, text, and submit require two matching node and bounds samples separated by 300 ms and an unobscured point in the app’s safe frame. Visible overlays, keyboard overlap, system insets, and missing window geometry can stop the action. Receipts record pre-input and observed post-input bounds (which may be unavailable after navigation).
- Write fresh receipts and diagnostics under the current task directory. A failed step stops dependent actions. Confirm the app is on the exact approved test page before taking a key step.

APK inspection uses Android build-tools 34 or newer and JDK 17, including the Homebrew OpenJDK 17 and shared VESDK SDK on the main mini. The APK manifest supplies the actual display label. The S21 profile maps the legacy Trill registry name to the verified label `TikTok`. When base APK metadata is unavailable, try the package-manager dumps and accept a label only when it is explicitly present. Installation still requires the original APK signer.

Within one lease, commands can reuse verified base APK identity while the installed version code, last update time and APK paths still match a live package query. A missing or changed marker requires fresh inspection. Installs always inspect before and after the change. Ownership and approval checks are not cached. On iOS the live app inventory already supplies the identity and is read on every check.

- `volume` reports the active media route and its range. `--set N` rechecks the value. Speaker volume and Bluetooth or remote-submix captures can differ. Use the approved audio time window and the task's PCM policy.
- `safe-state --snapshot FILE` captures the actual run baseline. `--restore FILE` restores known radio/volume values in dependency order and rereads after each change. The screen state is observed, since restoring sleep could hide a prompt. Treat inability to read a field as `UNVERIFIED`. Keep VAK's in-app toggles and the passive health job in their existing owners.

## Evidence and hand-back

Use `--sha256` to pin APK/IPA bytes. For .app directories, hash the UTF-8 canonical JSON array of entries sorted by relative path. Each regular-file entry is `[path,"file",sha256]`, and each symlink entry is `[path,"link",target]`. Use compact JSON and ASCII escapes for non-ASCII characters. `--signer` optionally pins the public SHA-256 signer fingerprint. `install --receipt FILE` records host, package, installed build, package hash and signer. Keep installed app builds and service build-info separately in the project receipt.

Supply `safe-state --observe FILE` only with a calibrated project observation from this lease. The JSON fields are `device`, `project`, `task`, `leaseStart` (from `info`), `observedAt` (ISO time within 60 seconds), `source` (`approved-wda` or `test-app`), and `fields`. Radio values are booleans. iOS volume is a percentage. A missing or stale field cannot stand in for a readback. Save the resulting per-field evidence via `--receipt`.

Stop only owned processes and helpers. After final state readback, use `hand-back --state-receipt FILE --receipt NEW_FILE`, optionally with the exact owned `--bundle` and `--name` to stop and verify that app. It returns the lease and independently queries the holder. If a field or cleanup cannot be proved, preserve its `UNVERIFIED` status. Existing guarded wrappers may instead keep ownership of `res return` and attach their independent readback to the safe-state receipt.

Keep project-specific navigation, authorized permission dialogs, taps, network/UI selectors, app fixture outputs and benchmark evidence in existing guarded runners during migration. Keep old iPhone 8 perf/Lynx apps and any other project's app untouched. iPad Air remains ask-user and unavailable to VAK, with no qualified toolkit backend. The personal iPhone 15 Pro Max is denied before transport. See the standing device and login-state rules for the exact limits on device work. [Global rules](global-rules.md)
