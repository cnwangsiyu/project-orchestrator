# iPhone 8: DVT WDA enablement

The shipped `iphone8` profile does not enable the pinned DVT flow. Enable it
only after approving and qualifying a separate iOS 16-compatible XCTest runner. The
existing iPhone 11 artifact is built for iOS 18 and is not reusable.

## Owner deployment

1. Obtain an arm64 runner and test bundle supporting iOS 16.7.10. Before a live
   run, review its loopback-only HTTP configuration, per-launch status marker,
   session settings and exact target/alert routes. Managed DVT uses WDA's
   automatic application selection so it can read SpringBoard even when the
   test app still reports foreground. Verify both the selected app/PID for
   tap and the system-owned source for alerts, including the full alert text.
   Use the approved H6 workflow for the hash-registered test build. Verify
   iPhone 8 device coverage, application identifier, minimum OS, profile
   expiry and output digest.
2. Keep the current iPhone 8 radio, protected-app, forbidden-action and
   manual-readback settings. Use this block in a reviewed qualification
   checkout. After qualification, add **only** this block to `devices.iphone8`
   in the deployed `references/device-profiles.json`, filling in the real
   installed runner identity and artifact digest:

   ```json
   "wda": {
     "viewport": [375, 667],
     "launch": "dvt",
     "settings": false,
     "runner": {
       "bundle": "REPLACE_WITH_RUNNER_BUNDLE_ID",
       "name": "REPLACE_WITH_EXACT_DISPLAY_NAME",
       "sha256": "REPLACE_WITH_SIGNED_IPA_SHA256"
     }
   }
   ```

3. In a separately approved lease, ensure unlocked and paired/trusted, with
   Developer Mode enabled and the kit's pinned classic Developer Disk Image
   mounted. The user performs any reboot, security setting change or passcode
   step. An ordinary pairing or developer trust prompt may need resolution
   before WDA is available; the alert handler cannot do this bootstrap.
4. Install the runner and the approved test-app artifacts with `res device
   install` and SHA-256 pins in that lease. Keep both app registrations owned
   by the lease project. Confirm developer trust with the kit's
   `verify-developer` as appropriate; it does not verify XCTest. Return the
   runner to the stopped state before managed use. Launch only the approved
   test app; the tap/alert actions do not launch or activate it.
5. Run an exact app-control smoke test. Qualify a named system permission
   prompt, both allowlisted and unlisted, with the shared `alert` action and
   `tap --auto-alerts`, and read back the owner, choice, result and runner
   cleanup. Default tap does not accept alerts. Do not enable production
   profile data until these checks pass in the approved test.

## Runtime contract

Use the same `--wda-bundle`, `--wda-name`, app/card and exact-selector options
as on iPhone 11. Omit `--wda-session` for a short-lived, USB-serial-bound DVT
start; supply it to attach to the existing owned runner's verified session.
An existing runner without a session ID is not restarted or taken over. After
a managed command, if cleanup cannot be verified, stop and reconcile; do not
repeat a possibly completed tap or alert press.

```sh
res device tap iphone8 --by HOLDER --project PROJECT --task TASK \
  --bundle TEST_BUNDLE --name 'Test App' --approved-card CARD \
  --wda-bundle RUNNER_BUNDLE --wda-name 'Runner Name' \
  --element-id EXACT_ID --auto-alerts
res device alert iphone8 --by HOLDER --project PROJECT --task TASK \
  --bundle TEST_BUNDLE --name 'Test App' --approved-card CARD \
  --wda-bundle RUNNER_BUNDLE --wda-name 'Runner Name' --accept
```

The test-app card still binds project, device, exact bundle and the installed
test-app SHA-256. `deviceTestUiTargets` and `deviceTestAlerts` have the same
meaning as on iPhone 11. The runner additionally needs same-lease install
provenance matching the profile's runner SHA-256. A missing or stale pin is a
stop, not permission to select another runner.

375 x 667 points is the portrait viewport, not a calibration for Settings.
The iPhone 8 Control Center pulls up from the bottom, unlike iPhone 11's
top-right gesture. Leave `safe-state` on manual or qualified `--observe`
readback; DVT tap/alert enablement never enables WDA Settings automation.
