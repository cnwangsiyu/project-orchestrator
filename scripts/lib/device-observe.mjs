import { deviceTool } from '../res/device-tools.mjs';
import { fail } from './device-observe-common.mjs';
import { record } from './device-observe-record.mjs';
import { crashes } from './device-observe-crashes.mjs';
import { perf } from './device-observe-perf.mjs';
import { bugreport } from './device-observe-bugreport.mjs';

export const observabilityOptions = {
  record: ['bundle', 'out', 'seconds', 'audio'],
  crashes: ['bundle', 'name', 'out', 'since', 'until', 'pid', 'include-system', 'approved-card', 'task-dir'],
  perf: ['bundle', 'out', 'seconds', 'perfetto'],
  bugreport: ['bundle', 'out'],
};

export function observabilityActions({ id, profile, lease, checkLease, native, fds }) {
  const target = lease.target;
  const context = { id, profile, lease, target, checkLease, fds,
    adbTool: () => deviceTool('adb'), iosTool: () => deviceTool('pymobiledevice3'),
    adb: (args, opts) => native('adb', ['-s', target, ...args], opts),
    pmd: (args, opts) => native('pymobiledevice3', [...args, '--udid', target,
      ...(id === 'iphone11' && args[0] === 'developer' ? ['--userspace'] : [])], opts),
  };
  return Object.fromEntries(Object.entries({ record, crashes, perf, bugreport }).map(([action, fn]) => [action, (opts, checkScope) => {
    if (profile.host !== 'main-mini') fail('UNSUPPORTED', `${action} is unsupported on ${id}`);
    return fn(opts, checkScope ? { ...context, checkScope } : context);
  }]));
}
