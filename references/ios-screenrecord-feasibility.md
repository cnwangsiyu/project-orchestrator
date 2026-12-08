# iOS screen recording feasibility

Mac inspection on December 8, 2026. No phone was queried or operated. The
recorded profiles are iPhone 11 (iOS 18.5, CoreDevice) and iPhone 8 (iOS
16.7.10, legacy DVT), not current device observations.

| Option | What the host proves | Phone requirements and prompts |
| --- | --- | --- |
| Xcode `devicectl` 651.13.5 | `device capture screen-record --help` exposes bounded MP4 recording with `--duration`, `--destination` and `--timeout`; it also exposes still screenshots. The help does not state the minimum phone OS or prove that recording is prompt-free. | iPhone 11 is the only CoreDevice candidate. A new or invalid USB pairing can require unlock, the phone passcode and Trust This Computer; developer-service readiness may also need Developer Mode. No recorder signing is indicated. The iPhone 8 profile has no CoreDevice path. |
| Installed `pymobiledevice3` | `developer dvt --help` and `developer core-device screen-capture --help` expose still PNGs. `developer core-device display --help` labels video streaming iOS 27+ and outputs raw RTP/HEVC. Still frames are not a video stream. | Neither recorded OS qualifies for the documented stream. DVT on iOS 16 needs a mounted Developer Disk Image; already-trusted devices may not reprompt, but a new pairing or enabling Developer Mode is not prompt-free. |
| QuickTime Player / Mac-side AVFoundation | QuickTime Player is installed. Its connected-device Movie Recording workflow uses an iPhone as the video input. The installed macOS SDK exposes CoreMediaIO's `kCMIOHardwarePropertyAllowScreenCaptureDevices` for host-side capture-device discovery. No on-phone recorder package or new iOS signing is inherent to that path. | Candidate for both phones over USB. A phone that is not already trusted can present Trust This Computer and require unlock/passcode. An already trusted phone may need no new phone prompt; this was not verified. Mac camera/microphone access may be requested separately depending on the host process and input. |

The referenced project recorder, `~/code/lynx-games/tools/iphone-screen-rec`,
was not present on this host, so it could not be inspected and was not run.

**Recommendation:** Keep `res device screenrecord` disabled on iOS. In a
separate approved device run, first check native `devicectl` recording on the
already paired iPhone 11 without responding to a new phone prompt. If the
service is unavailable, qualify a USB-selected QuickTime/AVFoundation host
recorder on that phone and iPhone 8. Before integrating, prove no new on-phone
prompt, exact device binding, foreground/app-card gating, duration and output
limits, stop/readback, and private task-local evidence. Neither path currently
meets those acceptance conditions from help or source alone.

References: local command help and `CMIOHardwareSystem.h`; Apple QuickTime
Player User Guide, *Record a movie in QuickTime Player on Mac*, and Apple
Support, *About the 'Trust This Computer' alert message on your iPhone, iPad,
or iPod touch*.
