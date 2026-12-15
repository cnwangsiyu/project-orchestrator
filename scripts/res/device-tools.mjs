import fs from 'node:fs';
import { spawnSync } from 'node:child_process';

const lookup = fs.readFileSync(new URL('./device-tools.sh', import.meta.url), 'utf8');
const tools = new Set(['adb', 'afcclient', 'idevice_id', 'ideviceinfo', 'pymobiledevice3']);
const resolved = new Map();

export function deviceTool(name) {
  if (!resolved.has(name)) {
    const result = spawnSync('/bin/bash', ['-c', lookup + '\nres_device_tool "$1"', 'res-device-tool', name],
      { encoding: 'utf8', timeout: 2000 });
    resolved.set(name, result.status === 0 ? result.stdout.replace(/\n$/, '') : '');
  }
  const executable = resolved.get(name);
  if (!executable) throw Object.assign(Error(`${name} unavailable`), { kind: 'TOOL_UNAVAILABLE' });
  return executable;
}

// Shell snippets receive the resolved tool as their first argument. For a cable
// command resolve it on the device host, never using a path from the controller.
export function deviceInvocation(exe, args, shellTool, remote = false) {
  const name = shellTool ?? exe;
  if (!tools.has(name)) return [exe, args];
  if (!remote) {
    const executable = deviceTool(name);
    if (!shellTool) return [executable, args];
    const [flag, script, label, ...rest] = args;
    return [exe, [flag, 'device_tool=$1; shift\n' + script, label, executable, ...rest]];
  }
  const dispatch = shellTool
    ? `exec "$1" "$2" 'device_tool=$1; shift
'"$3" "$4" "$tool" "\${@:5}"`
    : 'exec "$tool" "$@"';
  return ['/bin/bash', ['-c', lookup + `
name=$1; shift
tool=$(res_device_tool "$name") || { printf '%s unavailable\n' "$name" >&2; exit 127; }
${dispatch}`, 'res-device-tool', name, ...(shellTool ? [exe, ...args] : args)]];
}
