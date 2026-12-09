# TikTok unattended test pipeline

`scripts/tiktok-unattended.mjs` applies a numbered `git format-patch` series to a requirement branch in an isolated task worktree, pushes only `unattended/<task>`, creates a Bits WIP MR without coverage fields, and builds through a supported **Bits carrier MR**. The carrier kind is configurable with `--carrier-repo`; the current guide documents VESDK carriers. Its linked Codebase MR receives exactly the one-line ttbuild command with `-tb unattended/<task>`.

Acceptance of an arbitrary host `unattended/<task>` branch in `-tb` is **pending live proof**, owned by Lynx T342 (Android) and the iOS patch task. This pipeline task uses dry-run and fixtures and posts no live comments. The real platform patch series are separate inputs; the fixtures use a trivial placeholder patch and a local bare Git remote.

```sh
node scripts/tiktok-unattended.mjs run --dry-run \
  --platform ios --repo ~/Code/TikTok_iOS --base alpha/48.1.0 \
  --patches /absolute/frozen/ios --task T-example --out /absolute/tasks/T-example \
  --group HOST_BITS_SPACE --project-id HOST_GITLAB_ID --codebase-repo GROUP/HOST \
  --carrier-mr BITS_CARRIER_ID --carrier-repo ies/tiktok_vesdk --target m \
  --device iphone11 --bundle com.zhiliaoapp.musically.ep --name M-Staff --project lynx-view
```

Replace the space, GitLab ID, carrier ID, branch, paths, package name and owning project with checked inputs. `prepare`, `mr`, `build`, `wait`, `fetch`, `install`, `grant`, and `launch` also work individually with the same `--state /absolute/tasks/T-example/unattended-state.json`. Subsequent commands reuse recorded configuration; conflicting parameters are refused. Run under a tracked watched worker for long waits. State and artifacts must be outside every Git worktree. A killed process leaves a PID-bearing state lock: confirm that exact PID has exited before removing only that lock. Interrupted Git application or uncertain external writes stop for reconciliation; a readback that finds the MR/comment resumes without creating another.

Android defaults to a sparse/blobless clone of `git@code.byted.org:ugc-android/TikTok.git` inside the task directory, including directories touched by the patch. iOS defaults to `~/Code/TikTok_iOS`. Base must resolve to a local commit/ref (fetch the requirement branch through normal Git first). The kit itself is never pushed by this command.

Current comment forms are `ttbuild ios pack -t <t|m> -tb unattended/<task> [-db name=branch]` and `ttbuild android pack -t <target> -tb unattended/<task> [-db name=branch]`. Repeated `--dependency effectsdk=BRANCH` adds a dependency. The build step checks recent comments first. It does not resend an existing trigger or send any IM message. `wait` reads MR comments, optionally the explicitly supplied `--chat-id` through `lark-cli im +chat-messages-list --as user`, with a bounded timeout. It requires one completion notification matching command, carrier MR, trigger time, exact host commit, job, version, and platform package URL. Missing/ambiguous provenance stops before fetch/install; CLI response formats outside the covered fixture contracts require adaptation with named, masked evidence. A receipt that lists only an SDK commit cannot qualify a host package.

`fetch` streams only company artifact URLs, checks ZIP CRC and package structure, records SHA-256, and journals partial targets. It does not access login files or local signing material. A successful fetch does not prove the compiled flag is enabled; live patch/device acceptance remains with the platform owners.

Device stages take a 90-minute lease only after fetch, restore the declared radio baseline using the shared device layer, and return with readback. Every step gates the next. S21 always uses in-place `adb install -r` without uninstall, data clear, downgrade flags, or backups. iPhone 8/11 also default to in-place installation, including an empty slot; this command never wipes an account container. To qualify a clean install separately, follow the existing device wipe/backup rules. iPhone 15 Pro Max, iPad Air and all other devices are refused.

The compiled test flags need no launch arguments or environment. The existing account launch guard stays intact. `--unattended-proof STATE` is a narrow device-layer exception for **install and cold-stop only**, bound to the same owning project/task, registered device, exact package, prepared `unattended/<task>` commit, matched build receipt and artifact SHA-256. It cannot grant cross-project transfer, a fresh-container wipe, custom launch options, login, or another device action. Cold-stop verifies the installed APK hash or the persisted iOS install identity; an altered source/artifact fails closed. iOS persistence uses a separate `unattendedInstallProof` and leaves card proofs intact.

`grant` first verifies/cold-stops the installed test build, launches to elicit permission prompts, then uses the existing system-alert helper. It reports every prompt handled and chooses the helper's broadest system grant. Unknown prompts stop the sequence. `launch` cold-stops that same verified package, launches without arguments, and saves one PNG screenshot. App login and menu exploration are not part of this pipeline. A failed install never falls through to the user's old app.

Focused verification: `node scripts/test/run-all.mjs --on devbox --files tiktok-unattended-scenarios.mjs,tiktok-unattended-device-scenarios.mjs --shards 2 --no-local-retry --report /absolute/new-receipt.json`. Stop a remote test only through `node scripts/devbox-run.mjs stop --out DIR --run-id UUID`; do not TERM the suite runner.
