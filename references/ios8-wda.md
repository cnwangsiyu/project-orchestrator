# iPhone 8: DVT WDA enablement

The shipped `iphone8` profile does not enable managed WDA. The iPhone 11 runner (`com.example.T44WDA.xctrunner`) was built in VESDK T44 from WDA 10.2.1 with the startup keyboard-preferences write removed, using Xcode 27.1 and an iOS 18.0 deployment target. Do not reuse its artifact, signature, registration or iPhone 11 Settings calibration.

Classic DVT can capture screenshots and start an installed XCTest runner; it does not provide a qualified SpringBoard alert press. In pymobiledevice3 11.61.2, `developer accessibility` offers audit/focus/read commands; the library's `AccessibilityAudit.perform_press` is documented as limited to targets with `task_for_pid-allow`, not a verified system-alert channel. `developer core-device` HID/touch requires iOS 17+. Do not substitute coordinates, accessibility settings changes or a generic button press. `OWN_APP_ALERT_PENDING` is read-only screen evidence, not the WDA input guard.

## Build the unsigned runner

1. Select a qualified macOS build host and Xcode via the resource kit. Use a per-command `DEVELOPER_DIR`, not a global Xcode switch. **Check Xcode before reserving a build:** with that `DEVELOPER_DIR`, run `/usr/bin/xcrun vtool -arch arm64 -show-build` on `Platforms/iPhoneOS.platform/Developer/Library/Xcode/Agents/XCTRunner.app/XCTRunner`, and on the corresponding `Frameworks/{XCTest,XCUIAutomation}.framework` and `PrivateFrameworks/{XCTestCore,XCTestSupport,XCTAutomationSupport}.framework` executables. Require iOS arm64 with `minos <= 16.7.10` for each. Check the runner template's `MinimumOSVersion` too. The main mini's current Xcode 27.1 has `minos 17.0` for that arm64 template; changing the project deployment target cannot lower it. No compatible Xcode was verified in this task.
2. Use a fresh task-local source tree from Appium WebDriverAgent `v10.2.1`, commit `40a93f077b1792700b83c4ad45a774181971a8eb`. The checked archive is `https://codeload.github.com/appium/WebDriverAgent/tar.gz/40a93f077b1792700b83c4ad45a774181971a8eb`, SHA-256 `050d687d9428b194f7f16b32c7332dcaab4499c8005cf9d3d12a7c8b5db59524`. Verify the hash, extract into an empty directory, and verify/apply the audited T44 patch from `~/code/.claude-data/orchestrator/vesdk-mainline/tasks/T44/wda-safe/patches/0001-skip-startup-keyboard-preferences.patch` using `git apply --check "$PATCH"` then `git apply "$PATCH"` in the source tree. Record the patch digest. Review that the only change removes the startup keyboard preference write. Confirm source supports the `USE_IP`, `USE_PORT` and `WDA_PRODUCT_BUNDLE_IDENTIFIER` runtime overrides; the kit supplies `127.0.0.1`, port `8100`, and its per-launch status marker. Default alert action must stay off.
3. In the admitted build wrapper for the selected host, with `WDA_SRC` set to that source tree, `JOB` an absolute fresh build directory, and `DEVELOPER_DIR` the verified toolchain, run:

   ```sh
   export DEVELOPER_DIR
   /usr/bin/xcodebuild -project "$WDA_SRC/WebDriverAgent.xcodeproj" \
     -scheme WebDriverAgentRunner -configuration Debug -sdk iphoneos \
     -destination 'generic/platform=iOS' -derivedDataPath "$JOB/DerivedData" \
     -jobs 6 -disableAutomaticPackageResolution -skipPackageUpdates \
     ARCHS=arm64 ONLY_ACTIVE_ARCH=NO IPHONEOS_DEPLOYMENT_TARGET=16.0 \
     PRODUCT_BUNDLE_IDENTIFIER=com.example.IPhone8PermissionWDA \
     CODE_SIGNING_ALLOWED=NO CODE_SIGNING_REQUIRED=NO CODE_SIGN_IDENTITY= \
     build-for-testing
   ```

4. Inspect `$JOB/DerivedData/Build/Products/Debug-iphoneos/WebDriverAgentRunner-Runner.app` and its `PlugIns/WebDriverAgentRunner.xctest`. Read `CFBundleIdentifier`, `CFBundleDisplayName` (fall back to `CFBundleName`), `CFBundleShortVersionString`, `CFBundleVersion`, and `MinimumOSVersion` with `plutil -extract FIELD raw FILE`. Require the outer ID `com.example.IPhone8PermissionWDA.xctrunner` and the test ID `com.example.IPhone8PermissionWDA`; stop rather than signing a different ID. Check the runner, test executable, embedded frameworks and dylibs with `xcrun vtool -arch arm64 -show-build`; each must be iOS arm64 and compatible with 16.7.10. Check unsigned/ad-hoc status with `codesign -dv --verbose=4`. Save the source/build metadata and verification output in the task. DVT does not use the generated `.xctestrun` file.

## Owner-only H6 registration and signing

Use a new owner-assigned canonical task root `~/code/.claude-data/orchestrator/<project>/tasks/T<digits>...` (required by H6 v2). The rules owner stages the reviewed `.app` as `prepared/WebDriverAgentRunner-Runner.app`, with a distinct output `signed/WebDriverAgentRunner-Runner.app`. Do not edit the app after taking the input hashes. Use the shared **`user-signing/signers/ios-sign-v2`** wrapper; do not reuse the T44 signing scripts or touch the iPhone 11 identity.

Create `prepared/manifest.json` with the measured build metadata above and the signer fields `task` (the canonical task basename), `arm: "iphone8-wda"`, `path` (absolute prepared `.app`), `bundleId` (outer ID), `preparedExecutableSHA256`, and `bundleSHA256`. For the v2 bundle digest, recursively visit entries in JavaScript `readdirSync(dir).sort()` order, hash each file (relative symlinks are hashed as link text), and SHA-256 the UTF-8 JSON serialization of the ordered array of `{path,sha256}` rows. Use the shared signer's `appFiles` contract, **not** the kit install digest. The owner verifies that the allowlisted, unexpired `ios-h6` H6B5VSY2L3 wildcard development profile covers the exact app ID and iPhone 8 device, and prepares `prepared/entitlements.plist`: `application-identifier = H6B5VSY2L3.com.example.IPhone8PermissionWDA.xctrunner`, `com.apple.developer.team-identifier = H6B5VSY2L3`, `get-task-allow = true`. Do not add groups unless the app needs them and the profile explicitly permits them.

**Registry entry proposal** (owner fills measured values; keep disabled until reviewed):

| Field | Proposed value |
|---|---|
| `id`, `kind`, `identity_id` | `iphone8-permission-wda-v10-2-1`, `ios-app`, `ios-h6` |
| `enabled`, `one_shot`, `requested_by` | `false`; `{ "max_uses": 1, "expires_at": "<owner-set UTC deadline>", "used_at": null }`; owner-approved task reference |
| `input` | `{path: INPUT, sha256_executable: EXE_SHA, hash_source: {path: MANIFEST}}` |
| `expected_certificate` | `{team: "H6B5VSY2L3", sha1: H6_CERT_SHA1}` from the approved identity |
| `output` | `{path: OUTPUT, in_place: false, bundle_id: BUNDLE, target_device_udid: IPHONE8_UDID}` |
| `receipt`, `method_receipt` | `SHARED/receipts/iphone8-permission-wda-v10-2-1.json`, `TASK_ROOT/signed/signing-receipt.json` |
| `method` | `type: ios-script`; `script: SHARED/signers/ios-sign-v2/user-sign.sh`; `script_sha256` and `signer_sha256` of that wrapper and `sign-ios.mjs`; `identity: H6_CERT_SHA1`, `profile: H6_PROFILE`, `entitlements: ENTITLEMENTS`; copy only the registered v2 H6 unlock contract by reference from the allowlist (designated source via stdin, once per run); `argv` exactly as below |

Register the exact expanded argument array following `user-sign.sh` (do not include the wrapper itself):

```sh
"$SHARED/signers/ios-sign-v2/user-sign.sh" \
  --id iphone8-permission-wda-v10-2-1 --task-root "$TASK_ROOT" \
  --manifest-task "${TASK_ROOT##*/}" --arm iphone8-wda \
  --input "$INPUT" --output "$OUTPUT" --manifest "$MANIFEST" --bundle "$BUNDLE" \
  --executable-sha256 "$EXE_SHA" --bundle-sha256 "$BUNDLE_SHA" \
  --identity "$H6_CERT_SHA1" --team H6B5VSY2L3 \
  --profile "$H6_PROFILE" --profile-uuid "$H6_PROFILE_UUID" --device "$IPHONE8_UDID" \
  --entitlements "$ENTITLEMENTS" --receipt "$SHARED_RECEIPT" --method-receipt "$METHOD_RECEIPT"
```

`SHARED` here means `~/.claude/orchestrator/_shared/user-signing`; all path values are absolute. The owner enables the one-use entry and executes that exact array through the approved H6 once-per-run unlock/relock workflow. The wrapper enforces the registry but does not own the unlock; no `sign-all.sh` was present in the shared signing dir during this task. If the approved signer executor is unavailable, stop rather than improvising an unlock. Require both `PASS` receipts, then `codesign --verify --deep --strict "$OUTPUT"`. Verify the signed app's public signer, team, profile UUID/expiry, permitted device and exact application ID. Stage only the signed output as a new `Payload/WebDriverAgentRunner-Runner.app`, ZIP that `Payload` as a new `iphone8-permission-wda.ipa` with `ditto -c -k --norsrc --keepParent Payload iphone8-permission-wda.ipa` from the staging directory. Verify the `Payload/WebDriverAgentRunner-Runner.app/` layout with `unzip -Z -1`, and `shasum -a 256` the IPA. Use this **IPA** digest for both install and the device profile.

## Device registration, install and qualification

Only in a separately approved lease, on an unlocked and paired/trusted device with Developer Mode enabled and the pinned classic DDI mounted. Keep all existing policy/radio settings. In a reviewed qualification checkout (not the deployed profile yet), add these fields to `devices.iphone8.wda`:

```json
{
  "viewport": [375, 667],
  "launch": "dvt",
  "settings": false,
  "runner": { "bundle": "com.example.IPhone8PermissionWDA.xctrunner", "name": "<verified installed name>", "sha256": "<signed IPA SHA-256>" }
}
```

```sh
res holder iphone8  # require free and no prior promise before taking
res take iphone8 --by "$HOLDER" --project "$PROJECT" --task "$TASK" \
  --for 'Qualify pinned iOS 16 permission runner' --until +60m --priority low --pid "$$"
res device install iphone8 --by "$HOLDER" --project "$PROJECT" --task "$TASK" \
  --bundle "$BUNDLE" --name "$RUNNER_NAME" --artifact "$IPA" --sha256 "$IPA_SHA" \
  --receipt "$TASK_ROOT/runner-install.json"
res device-app list --device iphone8
res device wda-status iphone8 --by "$HOLDER" --project "$PROJECT" --task "$TASK" \
  --wda-bundle "$BUNDLE" --wda-name "$RUNNER_NAME"
res device alert iphone8 --by "$HOLDER" --project "$PROJECT" --task "$TASK" \
  --bundle "$TEST_BUNDLE" --name "$TEST_NAME" --wda-bundle "$BUNDLE" \
  --wda-name "$RUNNER_NAME" --button Allow
res return iphone8 --by "$HOLDER"
res holder iphone8  # require free after return
```

Gate each command on the preceding readback. `res device install` runs the app guard and registers the exact installed display name/version; `device-app claim` alone cannot establish install provenance. The runner must be registered to the current lease's project and installed from the profile hash **in that lease**. Arrange the runner slot with the current owner before a different project uses it; do not take over a foreign runner. The runner starts through serial-bound DVT and loopback forwarding; omit `--wda-session` for managed use. A running runner without a session ID is not restarted/taken over. Verify cleanup before retrying any action.

Test with the separately approved owned no-login fixture first. Qualify one named own system permission (including Local Network), a foreign prompt, an unrecognized own-app modal, and a forbidden confirmation; verify SpringBoard or owned-app scope, unlocked readback, the exact selected button, post-click clearance, and runner cleanup. Foreign and forbidden prompts must not receive input. Also qualify exact `tap --element-id ... --approved-card ...` and `tap --auto-alerts` against their existing SHA/card/alert scope; no settings automation. Restore/read back the declared baseline before returning; record unavailable reads as `UNVERIFIED`. Publish only the measured WDA profile block after qualification, leaving `settings: false`.

The standalone no-card `alert` path is narrower than card-pinned app interaction: it grants only one matched, allowlisted system permission for an ordinary same-project installed app; no launch, screenshot, custom tap, generic acknowledgement or deny. For Lynx T418 the exact target is `com.zhiliaoapp.musically.ep` / `TikTok M-Staff`; the runner must be provisioned for the Lynx lease before trying this command. This does not approve inspecting other screens in that app.
