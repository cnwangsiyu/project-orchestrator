# TikTok unattended package pipeline

The pipeline is `prepare → mr → build → wait → fetch → verify → install → grant → launch`, with resumable `run` and standalone subcommands. Keep state and artifacts in the task directory outside every Git worktree. Preparation creates `unattended/<task-id lowercased>`; the resource task identity retains its original spelling. Git server rejection of uppercase branches is confirmed by Webview T498 and Lynx T342.

Host-only patches default to **ttbuild through a separate tiktok_vesdk WIP carrier MR**. The user confirmed on 2026-12-09 that ttbuild trigger comments work only on tiktok_vesdk MRs. The host WIP MR tracks the prepared host branch; the carrier receives the command with `-tb unattended/<task-id lowercased>`. Host auto-CI and Build Package are explicit fallbacks. Both paths require `verify` before any device lease/install. Webview T498's automatic M producer omitted the guarded code and instrumented 14 binaries, so neither a successful CI job nor source build settings qualify the package.

```sh
node scripts/tiktok-unattended.mjs run --dry-run \
  --platform ios --repo ~/Code/TikTok_iOS --base alpha/48.1.0 \
  --patches /absolute/frozen/ios --task T-example --out /absolute/tasks/T-example \
  --group HOST_BITS_SPACE --project-id HOST_GITLAB_ID --codebase-repo ugc/TikTok \
  --carrier-mr VESDK_BITS_WIP_ID \
  --device iphone11 --bundle com.zhiliaoapp.musically.ep --name M-Staff --project lynx-view
```

Replace example IDs, branches and paths with checked inputs. The carrier must already be a Bits-linked WIP MR in tiktok_vesdk, supplied through `--carrier-mr ID`. `--carrier-repo tiktok_vesdk` is the default and resolves to `ies/tiktok_vesdk` for the CLI; that full name is also accepted. Every other repository, including `ies/vesdk`, is refused. The carrier is never inferred from the host MR or `--codebase-repo`. Its Bits/Codebase source linkage and WIP status are checked before comments. Dry-run uses a distinct carrier placeholder when no ID is provided.

For host-only patches the comment is exactly `ttbuild <platform> pack -t TARGET -tb unattended/<task lowercased>`. A supplied `--host-branch` must equal that branch. Android can pin prebuilt SDK versions in the T340 form:

```sh
node scripts/tiktok-unattended.mjs run --dry-run \
  --platform android --repo /absolute/TikTok --base alpha/v4810 \
  --patches /absolute/frozen/android --task T-example --out /absolute/tasks/T-example \
  --group HOST_BITS_SPACE --project-id HOST_GITLAB_ID --codebase-repo ugc-android/TikTok \
  --carrier-mr VESDK_BITS_WIP_ID --target MT \
  --sdk-version vesdk=22.8.0.368_b0099ef9calpha.1-mt,effect=22.8.0_feat_1054_mt_202612080526_b0099ef9cc4 \
  --device s21 --bundle com.zhiliaoapp.musically --name M-Staff --project lynx-view
```

Those historical versions illustrate syntax; select checked prebuilt versions for the actual task. `--sdk-version name=VERSION` is repeatable or comma-separated and emits one `-dv name=VERSION,name=VERSION` argument. It is Android-only. Version pins and `--dependency name=BRANCH` must name different SDKs. Both pinned and unpinned ttbuild paths match the carrier bot receipt against the exact command, host branch/commit, carrier MR, job, version and package link. Existing triggers are read back and never blindly reposted. No IM messages or other comments are sent.

For the **host auto-CI fallback**, select `--host-build auto-ci` and omit carrier/dependency/version options. For another host producer, pin `--job-name NAME`; the default is `build_m`/`build_t` according to target. `wait` correlates the host MR, prepared branch/SHA, successful producer job and package link with the job's own artifacts. It rejects stale, wrong-commit, wrong-job and ambiguous packages. Host package records do not always expose an app version; verification reads version and bundle from the artifact.

Choose the build route when creating the state; route and dependency options are immutable on resume. Use a new state file to select a fallback after a failed carrier build, reconciling the previous trigger first. The pipeline does not automatically trigger a second build.

For an explicitly selected **Build Package workflow template**, use `--host-build package --template-id CHECKED_ID --project-url REPO_URL`. The installed CLI contract is:

```sh
bytedcli --no-auto-upgrade --json bits client workflow pipeline get-template-params --template-id CHECKED_ID
bytedcli --no-auto-upgrade --json bits client workflow pipeline trigger-template \
  --template-id CHECKED_ID --project-id HOST_PROJECT_ID \
  --project-branch unattended/t-example --project-url REPO_URL \
  --env '{"CI_CODE_COVERAGE":"0"}'
```

Select the correct Build Package template and non-secret inputs through the normal CLI before using this mode. The template ID is required; the pipeline does not guess it or issue HTTP requests itself. Triggered pipeline ID and requested coverage setting are recorded; uncertain trigger writes stop for reconciliation rather than retry. Coverage absence must still be proven from the package. This rework uses only dry-run and fixtures; it triggers no live build.

For **SDK patches**, select `--patch-repo vesdk|effectsdk` and an explicit SDK `--repo`. Preparation verifies an SDK origin. The ttbuild route still uses a tiktok_vesdk WIP carrier, and adds `-db <sdk>=unattended/<task lowercased>` to the command. The host input must also be prepared at `unattended/<task lowercased>` in its own repository. `--dependency name=BRANCH` adds other SDK branch dependencies. Host CI/Build Package fallbacks require host-only patches.

`verify` reads compiled package code directly from the archive, without extracting provisioning profiles, certificates, signing directories or app data. It writes a structured report of both feature evidence and coverage evidence, bound to the downloaded SHA-256:

- **iOS:** every `--marker TEXT` must occur verbatim in the patch README and in a Mach-O binary. The default is `TTK_UNATTENDED_TEST`, already named in the frozen iOS patch README. Resource/config strings do not count. Specify multiple distinct pod markers when the patch README declares them. Every included Mach-O binary is scanned for known LLVM/gcov profile section/symbol signatures, including `__llvm_prf`, `__llvm_cov`, `__llvm_profile` and `__gcov_`; any match fails. This detects the T498 package failure even when App settings claim the macro is enabled.
- **Android:** the verifier decodes DEX class-data/static-values and requires the retained static final boolean `BuildConfig.TTK_UNATTENDED_TEST` to equal true. The default retained T342 class is `Lcom/ss/android/ugc/aweme/offline/feedbacker/BuildConfig;`; repeat `--android-build-config DESCRIPTOR` to require other declared classes. A flag name/string, missing field, false field, wrong type or undecodable DEX is rejected. DEX and native libraries are scanned for LLVM/gcov/JaCoCo instrumentation signatures. The patch README must state `BuildConfig.TTK_UNATTENDED_TEST` as its contract.

The inspector uses Python's standard library and does not require a local signing identity, Android SDK or third-party DEX dependency. Known instrumentation signatures are checked; future compiler/instrumentation formats may require additional signatures. Unsupported/corrupt code returns unverified checks and fails closed. A binary marker proves that the associated compiled code is present; it does not prove runtime behavior or every unrelated pod. Record per-pod markers where required. The owning platform tasks still qualify real packages and device behavior.

A failed verification persists its negative report and cancels install. State **v2** is required; v1 checkpoints cannot be resumed to bypass verification. The device proof now requires passing feature and coverage checks for the exact fetched bytes. Changed artifact bytes invalidate the checkpoint. Signing/version and app ownership checks remain in the shared device layer; the proof grants only same-owner in-place install and cold-stop, with no launch arguments/environment, transfer or wipe exception.

S21 uses exactly `adb install -r`, without uninstall, data clear, downgrade flags or backups. iPhone 8/11 default to in-place install, including an empty slot. All other devices are refused. Device steps start after verified fetch, take at most a 90-minute lease, gate each subsequent action, restore the declared radio baseline, and return with readback. Grant first cold-stops the verified package, launches to elicit prompts and uses the existing broad system permission helpers. Final launch cold-stops again, launches without custom inputs and saves one screenshot. Login and menu exploration are outside this flow. Failed install never falls through to the old account app.

Run long waits under a tracked watched worker. A killed process leaves a PID-bearing state lock; verify that exact PID is gone before removing its lock. Interrupted patch application, uncertain writes and unverified device cleanup require reconciliation. Do not edit state to manufacture a passing verification.

Focused fixtures run through `node scripts/test/run-all.mjs --on devbox --files tiktok-unattended-scenarios.mjs,tiktok-unattended-verification-scenarios.mjs,tiktok-unattended-device-scenarios.mjs --shards 2 --no-local-retry --report /absolute/new-receipt.json`. Stop remote suites only with `node scripts/devbox-run.mjs stop --out DIR --run-id UUID`, never TERM the suite runner.
