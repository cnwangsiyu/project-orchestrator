# TikTok unattended package pipeline

The pipeline is `prepare → mr → build → wait → fetch → verify → install → grant → launch`, with resumable `run` and standalone subcommands. Keep state and artifacts in the task directory outside every Git worktree. Preparation creates `unattended/<task-id lowercased>`; the resource task identity retains its original spelling. Git server rejection of uppercase branches is confirmed by Webview T498 and Lynx T342.

iOS host M packages default to the installed **host-MR Build Package CLI**. The verified selectors are:

| Build configuration | Bundle | Product | Channel |
| --- | --- | --- | --- |
| `InhouseRelease` (default) | `com.zhiliaoapp.musically.ep` | `MusicallyInhouseRelease` | `Inhouse` |
| `Release` | `com.zhiliaoapp.musically` | regular Musically | `Inhouse` |

`--build-configuration InhouseRelease|Release` sets `TTX_BUILD_CONFIGURATION`; the bundle defaults to the corresponding slot. Supplying only an explicit regular Musically bundle selects `Release`; omitting both selects `.ep` / `InhouseRelease`. An explicit `--bundle com.zhiliaoapp.musically.ep --build-configuration Release` fails before any command. The channel remains `Inhouse`: the build configuration selects `.ep`. The other fixed inputs are `CUSTOM_CD_APP_NAME=Musically` and `CI_CODE_COVERAGE=0`.

Webview T498c qualified job `1007202628` with `InhouseRelease`: bundle `.ep`, version `48.1.0`, all three retained macro markers and no `__llvm_prf*` or `__llvm_cov*` sections across 35 Mach-O files. The earlier same-channel `Release` job produced regular Musically and lacked the marker-owning frameworks. A successful build does not qualify an unattended package; both paths require verification before a device lease or install.

```sh
node scripts/tiktok-unattended.mjs run --dry-run \
  --platform ios --repo ~/Code/TikTok_iOS --base alpha/48.1.0 \
  --patches /absolute/frozen/ios --task T-example --out /absolute/tasks/T-example \
  --group HOST_BITS_SPACE --project-id HOST_GITLAB_ID --codebase-repo ugc/TikTok \
  --device iphone11 --bundle com.zhiliaoapp.musically.ep --name M-Staff --project lynx-view
```

The dry run prints this Build Package command for the prepared host WIP MR:

```sh
bytedcli --no-auto-upgrade --json bits mr build-package --mr-id HOST_BITS_ID \
  --custom-env '{"CUSTOM_CD_APP_NAME":"Musically","CD_CHANNEL_NAME":"Inhouse","TTX_BUILD_CONFIGURATION":"InhouseRelease","CI_CODE_COVERAGE":"0"}' --yes
```

The installed CLI supplies `source_type=package_trigger`. It resolves the host MR identity and returns a confirmed trigger response; it does not guarantee a pipeline ID. The pipeline records pre-trigger job IDs, then correlates a new package with the host MR, prepared branch/SHA, successful producer job and the job's own artifact URL. It rejects stale, wrong-commit, wrong-job and ambiguous packages. Version and bundle are read from the artifact. An uncertain trigger is never retried without reconciliation. No template ID or project URL is required.

Other host targets default to `--host-build auto-ci`, which observes the host WIP MR without submitting a trigger. iOS M can also select it explicitly. `--job-name NAME` pins another checked producer; the default is `build_m`/`build_t` according to target. Route, bundle and build configuration are immutable on resume. Use a new state to change producers after reconciling the previous trigger.

The **ttbuild-comment path is for SDK-repo changes only**, selected with `--patch-repo vesdk|effectsdk` and an explicit SDK `--repo`. Preparation verifies an SDK origin. It requires an already-open Bits-linked tiktok_vesdk WIP `--carrier-mr ID`. `--carrier-repo tiktok_vesdk` resolves to `ies/tiktok_vesdk`; that full name is also accepted. Every other carrier is refused. Its Bits/Codebase source linkage and WIP status are checked before commenting. The carrier is never a host MR. Host CI/Build Package requires host-only patches.

The SDK command is `ttbuild <platform> pack -t TARGET -tb unattended/<task lowercased> -db <sdk>=unattended/<task lowercased>`. Prepare the host input at that same branch in its own repository. `--host-branch`, when supplied, must equal it. `--dependency name=BRANCH` adds other SDK branches. Android supports repeatable or comma-separated `--sdk-version name=VERSION`, emitting `-dv name=VERSION,name=VERSION`; a version pin cannot also name an SDK branch dependency. Both pinned and unpinned paths match the carrier bot receipt against the exact command, host branch/commit, carrier MR, job, version and package link. Existing triggers are read back and never blindly reposted. No IM messages or unrelated comments are sent.

**`ttbuild ios pack -t m` forces `CI_CODE_COVERAGE=1`.** `build_m` ignores `CUSTOM_CI_CODE_COVERAGE=False`; `-cg cc` only enables coverage and `-tp` is Effect-only. There is no supported coverage-disable flag. This backend cannot produce a coverage-free M host package, so the pipeline warns for SDK M builds and verification rejects the resulting instrumentation before install. T498c's carrier job `1006987873` had the correct bundle and three markers but failed coverage in 14 of 35 Mach-O files.

`verify` reads compiled package code directly from the archive, without extracting provisioning profiles, certificates, signing directories or app data. It writes a structured report of both feature evidence and coverage evidence, bound to the downloaded SHA-256:

- **iOS:** every `--marker TEXT` must occur verbatim in the patch README and in a Mach-O binary. The default is `TTK_UNATTENDED_TEST`, already named in the frozen iOS patch README. Resource/config strings do not count. Specify multiple distinct pod markers when the patch README declares them. Every included Mach-O binary is scanned for known LLVM/gcov profile section/symbol signatures, including `__llvm_prf`, `__llvm_cov`, `__llvm_profile` and `__gcov_`; any match fails. This detects the T498 package failure even when App settings claim the macro is enabled.
- **Android:** the verifier decodes DEX class-data/static-values and requires the retained static final boolean `BuildConfig.TTK_UNATTENDED_TEST` to equal true. The default retained T342 class is `Lcom/ss/android/ugc/aweme/offline/feedbacker/BuildConfig;`; repeat `--android-build-config DESCRIPTOR` to require other declared classes. A flag name/string, missing field, false field, wrong type or undecodable DEX is rejected. Android ELF libraries with only weak undefined gcov/LLVM profile hooks do not fail coverage; the verifier lists them in `coverage.weakUndefinedHooks`. Defined or strong undefined coverage symbols, coverage/counter sections, and `.gcda`/`.profraw` writer signatures still fail. DEX signature scanning is unchanged. The patch README must state `BuildConfig.TTK_UNATTENDED_TEST` as its contract.

The inspector uses Python's standard library and does not require a local signing identity, Android SDK or third-party DEX dependency. Known instrumentation signatures are checked; future compiler/instrumentation formats may require additional signatures. Unsupported/corrupt code returns unverified checks and fails closed. A binary marker proves that the associated compiled code is present; it does not prove runtime behavior or every unrelated pod. Record per-pod markers where required. The owning platform tasks still qualify real packages and device behavior.

A failed verification persists its negative report and cancels install. State **v2** is required; v1 checkpoints cannot be resumed to bypass verification. The device proof now requires passing feature and coverage checks for the exact fetched bytes. Changed artifact bytes invalidate the checkpoint. Signing/version and app ownership checks remain in the shared device layer; the proof grants only same-owner in-place install and cold-stop, with no launch arguments/environment, transfer or wipe exception.

S21 uses exactly `adb install -r`, without uninstall, data clear, downgrade flags or backups. iPhone 8/11 default to in-place install, including an empty slot. All other devices are refused. Device steps start after verified fetch, take at most a 90-minute lease, gate each subsequent action, restore the declared radio baseline, and return with readback. Grant first cold-stops the verified package, launches to elicit prompts and uses the existing broad system permission helpers. Final launch cold-stops again, launches without custom inputs and saves one screenshot. Login and menu exploration are outside this flow. Failed install never falls through to the old account app.

Run long waits under a tracked watched worker. A killed process leaves a PID-bearing state lock; verify that exact PID is gone before removing its lock. Interrupted patch application, uncertain writes and unverified device cleanup require reconciliation. Do not edit state to manufacture a passing verification.

Focused fixtures run through `node scripts/test/run-all.mjs --on devbox --files tiktok-unattended-scenarios.mjs,tiktok-unattended-verification-scenarios.mjs,tiktok-unattended-device-scenarios.mjs --shards 2 --no-local-retry --report /absolute/new-receipt.json`. Stop remote suites only with `node scripts/devbox-run.mjs stop --out DIR --run-id UUID`, never TERM the suite runner.
