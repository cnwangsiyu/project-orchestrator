import { shellQuote } from './device-platform.mjs';
import { need } from './dora-common.mjs';

const clock = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/;
const maxBytes = 4 * 1024 ** 2;

// Android may deny shell access to /data/anr. Never elevate or pull a whole
// trace file: select just the exact package/PID section on the device first.
const selectTrace = String.raw`
  bundle=$1; pid=$2; since=$3; limit=$4; seen=0
  [ -r /data/anr ] && [ -x /data/anr ] || exit 2
  export LC_ALL=C
  for file in /data/anr/anr_* /data/anr/traces.txt; do
    [ -f "$file" ] && [ ! -L "$file" ] && [ -r "$file" ] || continue
    seen=$((seen + 1)); [ "$seen" -le 64 ] || exit 3
    size=$(stat -c %s "$file") || continue
    [ "$size" -gt 0 ] && [ "$size" -le "$limit" ] || continue
    trace=$(sed -n "/^----- pid $pid at /,/^----- end $pid -----$/p" "$file") || continue
    header=$(printf '%s\n' "$trace" | sed -n '/^----- pid /p')
    [ "$header" = "$(printf '%s\n' "$trace" | sed -n '1p')" ] || continue
    stamp=$(printf '%s\n' "$header" | sed -n "s/^----- pid $pid at \(....-..-.. ..:..:..\).* -----$/\1/p")
    [ "$stamp" ] && [ "$(printf '%s\n' "$stamp" "$since" | sort | sed -n '1p')" = "$since" ] || continue
    [ "$(printf '%s\n' "$trace" | sed -n '/^Cmd line: /p')" = "Cmd line: $bundle" ] || continue
    [ "$(printf '%s\n' "$trace" | sed -n '$p')" = "----- end $pid -----" ] || continue
    printf '%s\n' "$trace"
    exit 0
  done
  exit 3`;

export async function readAndroidAnrTrace(device, processName, { pid, local } = {}, timeout = 40_000) {
  need(/^[1-9]\d*$/.test(pid ?? '') && clock.test(local ?? ''), 'Dora ANR traces require a verified launch PID and device clock');
  const script = ['sh', '-c', selectTrace, 'dora-anr', processName, pid, local, String(maxBytes)].map(shellQuote).join(' ');
  const { code, output } = await device(['shell', script], timeout, { packageReply: true, operation: true });
  need(code !== 2, 'Dora Android shell cannot read ANR traces; no elevated pull was attempted');
  need(code === 0 && output.length <= maxBytes, 'no readable Dora ANR trace matched the launch window and package/PID');
  const body = output.toString().trimEnd(), lines = body.split(/\r?\n/);
  const start = new RegExp(`^----- pid ${pid} at (.{19})(?:.*) -----$`).exec(lines[0]);
  need(start && clock.test(start[1]) && start[1] >= local
    && lines.filter(line => line.startsWith('----- pid ')).length === 1
    && lines.filter(line => line.startsWith('Cmd line: ')).join('\n') === `Cmd line: ${processName}`
    && lines.at(-1) === `----- end ${pid} -----`, 'Dora ANR trace was not attributed to this launch');
  return body;
}

// am_anr is written by system_server, not the target PID. Filter the event's
// payload on the phone and return only a count, never the reason or other apps.
const countEvents = String.raw`
  set -o pipefail
  logcat -b events -d -T "$1" -v threadtime 'am_anr:I' '*:S' |
    awk -v pid="$2" -v name="$3" '
      /[[:space:]]am_anr[[:space:]]*:[[:space:]]*\[/ {
        sub(/^.*[[:space:]]am_anr[[:space:]]*:[[:space:]]*\[/, "")
        split($0, fields, ",")
        if (fields[1] == "0" && fields[2] == pid && fields[3] == name) count++
      }
      END { print count+0 }'`;

export async function readAndroidAnrEvents(device, since, { pid, name }) {
  need(/^\d{10}\.\d{3,9}$/.test(since) && /^[1-9]\d*$/.test(pid) && /^[A-Za-z0-9_.:]+$/.test(name),
    'Dora ANR events require a verified process and device clock');
  const script = ['sh', '-c', countEvents, 'dora-anr-events', since, pid, name].map(shellQuote).join(' ');
  const { code, output } = await device(['shell', script], 8000, { packageReply: true, operation: true });
  const count = output.toString().trim();
  need(code === 0 && /^\d{1,7}$/.test(count), 'Dora ANR event readback is unverified');
  return { count: Number(count) };
}
