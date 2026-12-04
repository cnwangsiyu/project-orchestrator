import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { sshArgs } from '../mini2-run.mjs';
import { shellQuote } from './device-platform.mjs';

const config = JSON.parse(fs.readFileSync(new URL('../../references/device-profiles.json', import.meta.url)));
export const { devices: profiles, leaseProfiles } = config;
export const cableProbe = fileURLToPath(new URL('./mini2_link.py', import.meta.url));

export function cableCommand(link, executable, args) {
  if (link.link !== 'UP') throw Error('mini2 verified cable path unavailable');
  // Lock the cable identity and preserve each typed argument without expanding
  // its contents on the remote host.
  const command = 'test "$(hostname)" = Bytedances-Mac-mini.local && . "$HOME/.mini2-env.sh" && exec ' +
    [executable, ...args].map(shellQuote).join(' ');
  return sshArgs(link.address, command, link.interface);
}

// Internal res link probe, called when taking or inspecting one remote device.
// It performs no app or device mutation and shares the same verified cable path.
function linkProbe(id, target) {
  const profile = Object.hasOwn(profiles, id) && profiles[id];
  if (!profile || profile.host !== 'mini2' || !profile.transport || profile.policy === 'never'
    || !/^[A-Za-z0-9-]{4,80}$/.test(target ?? '')) throw Error('invalid mini2 device');
  const adb = profile.platform === 'android';
  const executable = adb ? 'adb' : 'ideviceinfo';
  const args = adb ? ['-s', target, 'get-state'] : ['-u', target, '-k', 'ProductVersion'];
  const probeOptions = { encoding: 'utf8', timeout: 10_000 };
  let result;
  if (os.hostname() === 'Bytedances-Mac-mini.local') {
    result = spawnSync(executable, args, probeOptions);
  } else {
    const cable = spawnSync('python3', ['-B', cableProbe, '--probe'], { ...probeOptions, timeout: 16_000 });
    if (cable.status !== 0) throw Error('mini2 cable probe failed');
    const ssh = cableCommand(JSON.parse(cable.stdout), executable, args);
    result = spawnSync('/usr/bin/ssh', ssh, probeOptions);
  }
  const output = result.stdout?.trim();
  if (result.status !== 0 || !(adb ? output === 'device' : /^\d+[.]\d+(?:[.]\d+)?$/.test(output))) {
    throw Error('mini2 device link unavailable');
  }
  console.log('connected');
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { linkProbe(process.argv[2], process.argv[3]); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
