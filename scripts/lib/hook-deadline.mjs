// Internal work budgets start after static module loading; host settings also bound cold startup.
const defaults = Object.freeze({ inbox: 1500, replyLanguage: 1500, toolGuard: 3000 });

export function hookDeadlineMs(hook, env = process.env) {
  const override = env.HOOK_DEADLINE_MS;
  const ms = Number(override);
  return /^[1-9]\d*$/.test(override ?? '') && Number.isSafeInteger(ms) && ms <= 2147483647
    ? ms : defaults[hook];
}
