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

export async function readAndroidAnrTrace(device, bundle, { pid, local } = {}) {
  need(/^[1-9]\d*$/.test(pid ?? '') && clock.test(local ?? ''), 'Android ANR traces require a verified launch PID and device clock');
  const script = ['sh', '-c', selectTrace, 'dora-anr', bundle, pid, local, String(maxBytes)].map(shellQuote).join(' ');
  const { code, output } = await device(['shell', script], 40_000, { packageReply: true, operation: true });
  need(code !== 2, 'Android shell cannot read ANR traces; no elevated pull was attempted');
  need(code === 0 && output.length <= maxBytes, 'no readable Android ANR trace matched the launch window and package/PID');
  const body = output.toString().trimEnd(), lines = body.split(/\r?\n/);
  const start = new RegExp(`^----- pid ${pid} at (.{19})(?:.*) -----$`).exec(lines[0]);
  need(start && clock.test(start[1]) && start[1] >= local
    && lines.filter(line => line.startsWith('----- pid ')).length === 1
    && lines.filter(line => line.startsWith('Cmd line: ')).join('\n') === `Cmd line: ${bundle}`
    && lines.at(-1) === `----- end ${pid} -----`, 'Android ANR trace was not attributed to this launch');
  return body;
}
