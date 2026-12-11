// Keep raw, scope-bearing flags: an omitted default and an explicit default
// have different constraint hashes. Only presentation/approval flags are removed.
export const UNSCOPED_FLAGS = ['user-ok', 'json', 'dry', 'table', 'fresh', 'mode', 'replace'];
export const flagArgs = (flags) => Object.entries(flags).flatMap(([key, value]) =>
  value === false || value == null ? [] : [`--${key}`, ...(value === true ? [] : [String(value)])]);
export const exclusionFlags = ['exclude-account', 'exclude-model', 'exclude-lane'];
export const queueExclusionRefPlaceholder = '<stall-or-queue-notice-id>';
export const cursorTaskDirRepair = 'repair:TASK_DIRECTORY_SANDBOX_UNSUPPORTED';
const csv = value => String(value ?? '').split(',').map(v => v.trim()).filter(Boolean);
export const exclusionRefs = value => [...new Set(csv(value))];
export const exclusionSelectors = flags => [...new Set(exclusionFlags.flatMap(flag => csv(flags[flag]).map(value => `${flag}:${value}`)))];
export function addExclusionRefs(args, ...refs) {
  const next = [...args], at = next.indexOf('--exclude-reason');
  const old = at < 0 ? [] : exclusionRefs(next.splice(at, 2)[1]);
  const all = [...new Set([...old, ...refs.flatMap(exclusionRefs)])];
  return all.length ? [...next, '--exclude-reason', all.join(',')] : next;
}
export const scopedFlags = (flags) => Object.fromEntries(Object.entries(flags).filter(([key]) => !UNSCOPED_FLAGS.includes(key)));
export const scopedRouteArgs = (task) => [task.category, ...flagArgs(scopedFlags(task.flags))];
