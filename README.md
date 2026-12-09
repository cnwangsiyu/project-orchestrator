# Continuous host samples on the main mini

Run the sampler once with `python3 -B scripts/res/host-sampler.py --once`. For a per-user LaunchAgent, run these commands from the installed repository. The agent samples every 60 seconds and writes under the shared resource directory. See [the sample schema](references/host-samples.md).

```sh
plist="$HOME/Library/LaunchAgents/com.user.host-sampler.plist"
python3 - "$plist" "$PWD/scripts/res/host-sampler.py" <<'PY'
import plistlib, sys
with open(sys.argv[1], "xb") as stream:
    plistlib.dump(dict(Label="com.user.host-sampler", RunAtLoad=True, KeepAlive=True,
                       ProgramArguments=[sys.executable,"-B",sys.argv[2],"--loop","60"]), stream)
PY
launchctl bootstrap "gui/$(id -u)" "$plist"
```

Uninstall with `launchctl bootout "gui/$(id -u)/com.user.host-sampler" && rm "$HOME/Library/LaunchAgents/com.user.host-sampler.plist"`.

For main-mini compute, `res status local` shows active weighted claims and the live headroom gate. Lane IDs are allocated on demand; they do not represent fixed slots. See the [resource contract](references/res-contract.md#weighted-local-and-mini2-claims).

The [TikTok unattended package pipeline](references/tiktok-unattended.md) defaults to ttbuild through a separate `tiktok_vesdk` WIP carrier MR, including host-only patches. Its command targets the lowercase host `unattended/<task>` branch. Android supports prebuilt SDK pins with `--sdk-version` (`-dv`); host auto-CI and Build Package with `CI_CODE_COVERAGE=0` are explicit fallbacks. Every path requires compiled test-marker/BuildConfig and coverage verification before installation.
