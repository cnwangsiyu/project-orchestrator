# TikTok unattended package pipeline

The pipeline is `prepare → mr → build → wait → fetch → verify → install → grant → launch`, with resumable `run` and standalone subcommands. Keep state and artifacts in the task directory outside every Git worktree. Preparation creates `unattended/<task-id lowercased>`; the resource task identity retains its original spelling. Git server rejection of uppercase branches is confirmed by Webview T498 and Lynx T342.

Host-only patches default to **host WIP Bits MR auto-CI**, with no ttbuild comment. Webview T498 proved that a comment on a TikTok_iOS host MR receives no reply. Its automatic M producer built the expected commit but omitted the guarded code and instrumented 14 binaries. Neither a successful CI job nor source build settings qualify an unattended package: `verify` must pass before any device lease/install.

```sh
node scripts/tiktok-unattended.mjs run --dry-run \
  --platform ios --repo ~/Code/TikTok_iOS --base alpha/48.1.0 \
  --patches /absolute/frozen/ios --task T-example --out /absolute/tasks/T-example \
  --group HOST_BITS_SPACE --project-id HOST_GITLAB_ID --codebase-repo ugc/TikTok \
  --device iphone11 --bundle com.zhiliaoapp.musically.ep --name M-Staff --project lynx-view
```

Replace example IDs, branches and paths with checked inputs. For another host producer, pin `--job-name NAME`; the default is `build_m`/`build_t` according to target. `wait` correlates the MR, prepared branch/SHA, successful producer job and package link with the job's own artifacts. It rejects stale, wrong-commit, wrong-job and ambiguous packages. Host package records do not always expose an app version; verification reads version and bundle from the artifact.

For an explicitly selected **Build Package workflow template**, use `--host-build package --template-id CHECKED_ID --project-url REPO_URL`. The installed CLI contract is:

```sh
bytedcli --no-auto-upgrade --json bits client workflow pipeline get-template-params --template-id CHECKED_ID
bytedcli --no-auto-upgrade --json bits client workflow pipeline trigger-template \
  --template-id CHECKED_ID --project-id HOST_PROJECT_ID \
  --project-branch unattended/t-example --project-url REPO_URL \
  --env '{"CI_CODE_COVERAGE":"0"}'
```

Select the correct Build Package template and non-secret inputs through the normal CLI before using this mode. The template ID is required; the pipeline does not guess it or issue HTTP requests itself. Triggered pipeline ID and requested coverage setting are recorded; uncertain trigger writes stop for reconciliation rather than retry. Coverage absence must still be proven from the package. This rework uses only dry-run and fixtures; it triggers no live build.

The **ttbuild path is restricted to patches in an SDK repository**. Select `--patch-repo vesdk|effectsdk`, an explicit SDK `--repo`, `--host-branch HOST_BRANCH`, and a Bits-linked VESDK WIP `--carrier-mr ID --carrier-repo ies/tiktok_vesdk`. Preparation verifies an SDK origin. The carrier receives exactly one command, `ttbuild <platform> pack -t TARGET -tb HOST_BRANCH -db <sdk>=unattended/<task lowercased>`. Repeated `--dependency name=BRANCH` adds SDK dependencies. Host-only patches reject carrier/dependency options. The carrier source/WIP and recent comments are read back first; an existing trigger is never blindly reposted. No IM messages or other comments are sent.

`verify` reads compiled package code directly from the archive, without extracting provisioning profiles, certificates, signing directories or app data. It writes a structured report of both feature evidence and coverage evidence, bound to the downloaded SHA-256:

- **iOS:** every `--marker TEXT` must occur verbatim in the patch README and in a Mach-O binary. The default is `TTK_UNATTENDED_TEST`, already named in the frozen iOS patch README. Resource/config strings do not count. Specify multiple distinct pod markers when the patch README declares them. Every included Mach-O binary is scanned for known LLVM/gcov profile section/symbol signatures, including `__llvm_prf`, `__llvm_cov`, `__llvm_profile` and `__gcov_`; any match fails. This detects the T498 package failure even when App settings claim the macro is enabled.
- **Android:** the verifier decodes DEX class-data/static-values and requires the retained static final boolean `BuildConfig.TTK_UNATTENDED_TEST` to equal true. The default retained T342 class is `Lcom/ss/android/ugc/aweme/offline/feedbacker/BuildConfig;`; repeat `--android-build-config DESCRIPTOR` to require other declared classes. A flag name/string, missing field, false field, wrong type or undecodable DEX is rejected. DEX and native libraries are scanned for LLVM/gcov/JaCoCo instrumentation signatures. The patch README must state `BuildConfig.TTK_UNATTENDED_TEST` as its contract.

The inspector uses Python's standard library and does not require a local signing identity, Android SDK or third-party DEX dependency. Known instrumentation signatures are checked; future compiler/instrumentation formats may require additional signatures. Unsupported/corrupt code returns unverified checks and fails closed. A binary marker proves that the associated compiled code is present; it does not prove runtime behavior or every unrelated pod. Record per-pod markers where required. The owning platform tasks still qualify real packages and device behavior.

A failed verification persists its negative report and cancels install. State **v2** is required; v1 checkpoints cannot be resumed to bypass verification. The device proof now requires passing feature and coverage checks for the exact fetched bytes. Changed artifact bytes invalidate the checkpoint. Signing/version and app ownership checks remain in the shared device layer; the proof grants only same-owner in-place install and cold-stop, with no launch arguments/environment, transfer or wipe exception.

S21 uses exactly `adb install -r`, without uninstall, data clear, downgrade flags or backups. iPhone 8/11 default to in-place install, including an empty slot. All other devices are refused. Device steps start after verified fetch, take at most a 90-minute lease, gate each subsequent action, restore the declared radio baseline, and return with readback. Grant first cold-stops the verified package, launches to elicit prompts and uses the existing broad system permission helpers. Final launch cold-stops again, launches without custom inputs and saves one screenshot. Login and menu exploration are outside this flow. Failed install never falls through to the old account app.

Run long waits under a tracked watched worker. A killed process leaves a PID-bearing state lock; verify that exact PID is gone before removing its lock. Interrupted patch application, uncertain writes and unverified device cleanup require reconciliation. Do not edit state to manufacture a passing verification.

Focused fixtures run through `node scripts/test/run-all.mjs --on devbox --files tiktok-unattended-scenarios.mjs,tiktok-unattended-verification-scenarios.mjs,tiktok-unattended-device-scenarios.mjs --shards 2 --no-local-retry --report /absolute/new-receipt.json`. Stop remote suites only with `node scripts/devbox-run.mjs stop --out DIR --run-id UUID`, never TERM the suite runner.
