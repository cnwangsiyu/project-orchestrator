// How background Claude workers start: Bypass mode, without Remote Control.
// The user's settings turn Remote Control on at startup for main conversations,
// so every worker launch carries a per-session override.
export const WORKER_SESSION_SETTINGS = Object.freeze({ remoteControlAtStartup: false });
export const workerSettingsArg = JSON.stringify(WORKER_SESSION_SETTINGS);
export const claudeWorkerFlags = Object.freeze(['--bg', '--settings', workerSettingsArg, '--permission-mode', 'bypassPermissions']);
export const remoteControlFlag = arg => arg === '--remote-control' || arg.startsWith('--remote-control=');

export const flagValue = (args, name) => {
  let value;
  args.forEach((arg, i) => {
    if (arg === name) value = args[i + 1];
    else if (arg.startsWith(`${name}=`)) value = arg.slice(name.length + 1);
  });
  return value;
};
const parsed = text => {
  try { const value = JSON.parse(text); return value && typeof value === 'object' && !Array.isArray(value) ? value : null; } catch { return null; }
};
export const remoteControlOff = args => parsed(flagValue(args, '--settings'))?.remoteControlAtStartup === false;

// A --bg session does not keep the launcher's --session-id. The launch record's thread is in the hook the launcher adds.
export const launchedThread = args => /claude-worker-process\.mjs' '([\w-]+)'/.exec(flagValue(args, '--settings') ?? '')?.[1] ?? null;

// The launcher adds its own --settings, and Claude reads only one. Take the
// override out of the arguments so the launcher can merge it. Other settings
// return null: they could replace the worker-scoped hooks.
export function takeWorkerSettings(args) {
  const rest = [];
  for (let i = 0; i < args.length; i++) {
    const inline = args[i].startsWith('--settings=');
    if (args[i] !== '--settings' && !inline) { if (!remoteControlFlag(args[i])) rest.push(args[i]); continue; }
    const value = parsed(inline ? args[i].slice('--settings='.length) : args[++i]);
    if (!value || Object.keys(value).some(key => key !== 'remoteControlAtStartup') || value.remoteControlAtStartup !== false) return null;
  }
  return rest;
}
