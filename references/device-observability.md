# Device observability

Use the exact holder, project and task of your live `res` lease. These verbs do not require an approval card, and do not install, launch, stop or clear the app named by `--bundle`. The existing lease and device registration rules still apply. Outputs are local, must be new, and require an existing parent directory. A successful JSON receipt on stdout names the output and gives its size in bytes, SHA-256 and elapsed time. `--bundle` is only a label for full-screen recordings and full-device bugreports; it does not restrict what is captured. Keep artifacts in the task directory and review them before sharing.

| Verb | iPhone 11 | iPhone 8 | S21 | Dora Android |
|---|---|---|---|---|
| `record` | WDA MJPEG → MP4 | `UNSUPPORTED` | scrcpy, optionally with audio | native Dora MP4, video only |
| `crashes` | CrashReports via pymobiledevice3 | same | crash logcat + DropBox | unsupported |
| `perf` | DVT, automatic userspace tunnel | legacy DVT | dumpsys + optional Perfetto | unsupported |
| `bugreport` | unsupported | unsupported | `bugreportz` | unsupported |

## `record`

```sh
res device record iphone11 --by "$H" --project "$P" --task "$T" --seconds 10 --out "$D/ios.mp4"
res device record s21 --by "$H" --project "$P" --task "$T" --audio --seconds 15 --out "$D/android.mkv"
res device record dora-android --lease "$LEASE" --by "$H" --project "$P" --task "$T" --seconds 10 --out "$D/dora.mp4"
```

- iPhone 11 forwards device port 9100 over the registered USB serial, using an existing MJPEG stream or starting the installed WDA runner (`com.example.T44WDA.xctrunner`) through DVT XCTest. It stops only the forward and host runner process it started. It uses the existing exclusive iOS transport lock; other kit operations on that phone must finish before the recording or wait until afterward. No CoreDevice screen-record fallback: iOS 18.5 rejected it in the probe.
- S21 uses scrcpy without a window or controls; audio uses device `output` with Opus. With `--audio`, `.mkv` retains the native container and `.mp4` remuxes it. No 180-second cap. A static screen can produce few frames even if scrcpy ran for the requested window; after verifying the elapsed recording window (including scrcpy's time-limit completion for timed captures), the wrapper may hold the final frame to cover it (`paddedStaticVideo: true`).
- On local phones, omit `--seconds` to stop with `Ctrl-C` or a TERM signal to the `res device` process. Keep the lease live until finalization; if it expires, an unfinished or short recording may be retained instead of published. On Dora, first obtain a project lease generation via `dora-lease dora-android` with `--approved-card`, `--bundle` and `--sha256`. Its answered card must match the lease project and specify `approved: true`, `devices: ["dora-android"]`, `deviceTestPackage` and `testApkSha256`. Pass the returned generation as `--lease`; the lease owner runs native export on the verified device. The default is 10 seconds, the provider maximum is 300 seconds, and Dora recording does not support audio.
- `ffprobe` must find video, requested audio, and a duration within 10% of the capture window (minimum tolerance 0.75 seconds, maximum 3 seconds). Failure returns a nonzero exit and, if produced, the raw artifact under a private `.device-record-*` directory next to the intended output. It does not publish an unvalidated recording at `--out`.

## `crashes`

```sh
res device crashes s21 --by "$H" --project "$P" --task "$T" --bundle org.example.test --since 2026-12-08T01:00:00Z --out "$D/crashes.json"
```

`--bundle` is required. Use ISO 8601 with a timezone or Unix seconds for `--since`; it defaults to the current lease start. `--out` is the summary JSON and `<out>.files/` holds matching reports, newest first. Reports with missing bundle or timestamp evidence are not included, and a Java/native crash seen in both Android sources is counted once when process and timestamp correlate. The summary contains the report count, newest timestamp and top frame when parseable. Only named iOS crash files are pulled, never a whole container or crash catalog. Reports are locally masked; `count: 0` means no matching retained report, not proof that the app never crashed.

For iOS lifecycle investigations, add `--include-system` with an explicit `--since` and `--until` (inclusive start, exclusive end; at most two hours). Use `--task-dir` for the named orchestrator task unless the worker already supplies its task root. The installed bundle must be registered to this lease's project/task; account and loan slots need their matching `--approved-card`. `--pid` optionally narrows the evidence to a known historical process; it is never a standalone match for another app. No running process is required.

```sh
res device crashes iphone11 --by "$H" --project "$P" --task "$T" \
  --bundle "$B" --approved-card "$CARD" --include-system \
  --since 2026-12-12T06:15:00-08:00 --until 2026-12-12T06:26:00-08:00 \
  --task-dir "$D" --out "$D/ios-lifecycle-crashes.json"
```

The opt-in mode reads named crash reports without deleting them. It considers installed app name variants and system categories such as JetsamEvent, ExcResource, ExcUserFault, and FrontBoard/watchdog (including `.ips.synced` files). It labels scoped `0x8BADF00D` and other identified watchdog reports `watchdog` and retains their named event and thermal fields when present. It never publishes a raw system process table. Correlation uses the report's exact bundle, an unambiguous watchdog victim in the termination reason, or the installed executable name (and PID when supplied); executable-only matches are labeled, not proof that the app was killed.

For windows ending in the last two minutes or later, the query can re-list twice (after three and then five seconds) to pick up late or incomplete reports within the same lease and scan limits. It does not force the device to move or flush its reports. `scan.listings` records the number of attempts; `coverage: PARTIAL` means the scan hit a limit or could not read a listing or candidate. A live `reportType:CrashLog` request is not evidence that an `.ips` was saved or exposed to the crash-copy service. Use the live log if no matching file is visible; even `AVAILABLE_REPORTS_ONLY` cannot rule out a termination.

## iOS lifecycle syslog

```sh
res device logs iphone11 --by "$H" --project "$P" --task "$T" \
  --bundle "$B" --approved-card "$CARD" --task-dir "$D" \
  --process runningboardd --process SpringBoard --process FrontBoard \
  --seconds 660 --out "$D/ios-lifecycle.log"
```

Start the stream before the test block. It does not require a live app PID and can overlap same-lease app lifecycle actions. One iOS syslog relay per device is allowed. The repeatable `--process` selector accepts only allowlisted lifecycle daemons, and a row is retained only when its message names the exact guarded bundle. `--grep` optionally narrows messages further. Retained JSON lines contain the time, daemon, sender PID, and masked message. When a watchdog line identifies the guarded victim, the row can also include its watchdog code, victim PID, event, and thermal state/level. The command receipt includes `lastWatchdogThermal` when observed in a retained row; this is the event's thermal reading, not the current device state. A truncation marker means some rows were omitted. There is no historical iOS syslog API in `res device`: the native archive collector has no bundle/process filter and would copy unrelated logs before local filtering. `--since-receipt` stays on the approved Android path.

## `perf`

```sh
res device perf iphone8 --by "$H" --project "$P" --task "$T" --bundle org.example.test --seconds 10 --out "$D/ios-perf.json"
res device perf s21 --by "$H" --project "$P" --task "$T" --bundle org.example.test --seconds 10 --perfetto --out "$D/android-perf.json"
```

`--seconds` defaults to 10. For iOS app CPU, RSS and energy, provide the bundle of an already-running app; omit it for device-wide graphics only. iOS graphics FPS and GPU are device-wide, not per-app; the DVT graphics stream does not expose a jank count, so `jankPct` is `null`. Android requires a bundle and samples new gfxinfo frames, deltas of Android's jank counters, meminfo RSS, cpuinfo and the battery estimate since charge. It does not reset counters. Missing measurements appear as JSON `null`, not zero. A negative iOS DVT energy status is reported as `energyScore: null`; it does not invalidate CPU, RSS or graphics samples. Summary fields are `avgFps`, nearest-rank `p95Fps`, `jankPct`, `peakRssBytes`, and `avgCpuPct`. Each sample gives its source and elapsed milliseconds. `--perfetto` adds `<out>.pftrace`, pulls it from `/data/misc/perfetto-traces`, and removes the device copy with readback.

## `bugreport`

```sh
res device bugreport s21 --by "$H" --project "$P" --task "$T" --out "$D/s21-bugreport.zip"
```

Generation is capped at six minutes; leave at least 6m45s in the lease for generation, transfer and cleanup. The wrapper pulls only the archive path returned by `bugreportz`, verifies that it looks like a nonempty ZIP, removes that exact device copy and reads back its absence. If `bugreportz` does not return a path or removal cannot be read back, the failure receipt reports `deviceCopy: UNVERIFIED`. The full-device report can contain sensitive logs; the command does not extract, print or upload it.

`syslog` remains unchanged: the capability probe did not observe Settings process messages and did not find an owned fixture app to verify the bounded capture end to end.
