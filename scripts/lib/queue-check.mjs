const MIN_LIFETIME = 2 * 60 * 60_000;
export const KERBEROS_CHECK = 'kerberos-tgt';

export function queueCheck(item) {
  if (item.check !== undefined && item.check !== null) return item.check === KERBEROS_CHECK ? item.check : null;
  // Legacy kinit-keeper prompts predate --check. Never infer a check from
  // arbitrary questions containing 'kinit' (e.g. a lab troubleshooting card).
  return ['orchestrator', 'project-orchestrator', 'rules'].includes(item.project) && !item.task &&
    item.question?.startsWith('自动续期 Kerberos 票据失败（kinit -R 和 kinit --keychain 都失败') ? KERBEROS_CHECK : null;
}

export function kerberosTicketExpiry(output, now, realm) {
  let expiry = 0;
  for (const line of output.split('\n')) {
    const match = /^\s*(.*?)\s{2,}(.*?)\s{2,}krbtgt\/([^@\s]+)@([^\s]+)\s*$/.exec(line);
    if (!match || match[3] !== match[4] || realm && match[4] !== realm) continue; // Not a cross-realm or service ticket.
    const date = value => {
      const numeric = /^(\d\d)\/(\d\d)\/(\d{2}|\d{4}) (\d\d):(\d\d):(\d\d)$/.exec(value);
      if (numeric) {
        const [, month, day, year, h, m, s] = numeric;
        return Date.parse(`${year.length === 2 ? '20' : ''}${year}-${month}-${day}T${h}:${m}:${s}`);
      }
      return /^[A-Z][a-z]{2}\s+\d{1,2}\s+\d\d:\d\d:\d\d\s+\d{4}$/.test(value) ? Date.parse(value) : NaN;
    };
    const since = date(match[1]), until = date(match[2]);
    if (since <= now && until - now > MIN_LIFETIME) expiry = Math.max(expiry, until);
  }
  return expiry || null;
}
