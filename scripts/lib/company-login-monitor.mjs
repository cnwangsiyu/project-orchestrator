import { randomUUID } from 'node:crypto';
import { accountRegistryPath, readAccountRegistry } from './personal-accounts.mjs';
import { cursorProfile } from './cursor-lane.mjs';
import { rulesShared } from './global-rules.mjs';
import { withLock, writeJson } from './shared-file.mjs';
import { appendWorkerAlert } from './worker-events.mjs';
import { LOGIN_ALERT_OWNER, loginAccountId, loginFact, loginIssue, loginIssueText, loginStateFile,
  probeCompanyLogin, readCompanyLogins } from './company-login.mjs';

const HOUR = 3600000;
const warningHours = env => {
  const raw = env.COMPANY_LOGIN_WARNING_HOURS?.trim();
  const value = raw ? Number(raw) : NaN;
  return Number.isFinite(value) && value >= 0 ? value : 12;
};

export function monitorCompanyLogins({ shared = rulesShared(), env = process.env, clock = Date.now,
  registry, cursor = cursorProfile, probe = probeCompanyLogin, emit = appendWorkerAlert } = {}) {
  if (registry === undefined) {
    try { registry = readAccountRegistry(accountRegistryPath({ ...env, RULES_SHARED: shared })); }
    catch (error) { if (error.code !== 'ENOENT') throw error; registry = {}; }
  }
  const profiles = new Map(Object.entries(registry)
    .filter(([name, p]) => name !== 'cursor' && loginAccountId(name) && ['trae', 'ttadk'].includes(p.kind))
    .map(([name, p]) => [name, { kind: p.kind, bin: p.kind === 'ttadk' ? p.ttadkBin : p.bin }]));
  try {
    const p = cursor(shared);
    if (p) profiles.set('cursor', { kind: 'cursor', bin: p.bin });
  } catch {
    profiles.set('cursor', { kind: 'cursor' }); // Retain the last definitive status on a configuration/probe error.
  }
  const samples = new Map([...profiles].map(([name, { kind, bin }]) => {
    try { return [name, bin ? loginFact(probe(kind, bin)) : null]; }
    catch { return [name, null]; }
  }));
  const now = clock(), day = new Date(now).toISOString().slice(0, 10), file = loginStateFile(shared);
  const warnMs = warningHours(env) * HOUR;

  return withLock(file, () => {
    const previous = readCompanyLogins(shared), accounts = Object.create(null), pending = [];
    for (const [name, { kind }] of profiles) {
      const old = Object.hasOwn(previous, name) && previous[name]?.kind === kind ? previous[name] : null;
      const prior = loginFact(old), sample = samples.get(name);
      const fact = sample && sample.checkedAt <= now && (!prior || sample.checkedAt >= prior.checkedAt) ? sample : prior;
      if (!fact) continue;
      const issue = loginIssue(kind, name, fact, now, warnMs);
      const same = issue && old?.issue === issue.state && /^[0-9a-f-]{36}$/.test(old.incident ?? '')
        && (issue.state !== 'expiring' || fact.expiresAt === prior?.expiresAt);
      const row = accounts[name] = { kind, ...fact };
      if (!issue) continue;
      Object.assign(row, { issue: issue.state, since: same ? loginIssue(kind, name, old, now, warnMs)?.since ?? issue.since : issue.since,
        incident: same ? old.incident : randomUUID(),
        notifiedDay: same && /^\d{4}-\d\d-\d\d$/.test(old.notifiedDay ?? '') ? old.notifiedDay : null });
      if (row.notifiedDay === day || (issue.state === 'expiring' && row.notifiedDay)) continue;
      const alertId = `company-login:${row.incident}:${issue.state === 'expiring' ? 'early' : day}`;
      pending.push({ row, alertId, notice: { runId: row.incident, owner: LOGIN_ALERT_OWNER, event: 'message',
        account: name, name: 'company-login', kind: 'risk', wake: true,
        text: loginIssueText({ ...issue, since: row.since }) } });
    }
    // Persist the incident before appending the inbox event so retry after a crash uses the same alert ID.
    if (JSON.stringify(previous) !== JSON.stringify(accounts)) writeJson(file, { version: 1, accounts });
    let delivered = 0;
    for (const { row, alertId, notice } of pending) if (emit(notice, alertId) !== null) {
      row.notifiedDay = day;
      delivered++;
    }
    if (delivered) writeJson(file, { version: 1, accounts });
    return delivered;
  }, { timeoutMs: 200, retryMs: 20, ownerPid: true });
}
