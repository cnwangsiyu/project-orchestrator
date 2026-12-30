import { randomUUID } from 'node:crypto';
import { accountRegistryPath, readAccountRegistry } from './personal-accounts.mjs';
import { cursorProfile } from './cursor-lane.mjs';
import { rulesShared } from './global-rules.mjs';
import { withLock, writeJson } from './shared-file.mjs';
import { appendWorkerAlert } from './worker-events.mjs';
import { LOGIN_ALERT_OWNER, companyLoginKind, loginAccountId, loginFact, loginIssue, loginIssueText, loginStateFile,
  loginToolProblem, loginToolProblemText,
  probeCompanyLogin, readCompanyLogins } from './company-login.mjs';

const HOUR = 3600000;
let ownerClock;
const newOwnerClock = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles',
  year: 'numeric', month: '2-digit', day: '2-digit' });
const ownerDay = now => {
  const { year, month, day } = Object.fromEntries((ownerClock ??= newOwnerClock()).formatToParts(now).map(p => [p.type, p.value]));
  return `${year}-${month}-${day}`;
};
const warningHours = env => {
  const raw = env.COMPANY_LOGIN_WARNING_HOURS?.trim();
  const value = raw ? Number(raw) : NaN;
  return Number.isFinite(value) && value >= 0 ? value : 12;
};

export function reportCompanyLoginToolProblems(problems, { now = Date.now(), emit = appendWorkerAlert } = {}) {
  if (!problems.length) return; // Formatting the day costs each launch several milliseconds.
  const day = ownerDay(now);
  for (const { account, kind, problem } of problems) {
    if (!companyLoginKind(kind) || !loginAccountId(account) || !loginToolProblem(problem)) continue;
    const alertId = `company-cli:${kind}:${account}:${problem}:${day}`;
    try {
      emit({ runId: alertId, owner: LOGIN_ALERT_OWNER, event: 'message', account, name: 'company-cli',
        kind: 'risk', wake: true, text: `company lane ${account}: ${loginToolProblemText(problem)}; check the CLI probe. No login action is indicated.` }, alertId);
    } catch { /* A diagnostics write must not change route admission or confirmed login status. */ }
  }
}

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
  const problems = [], samples = new Map([...profiles].map(([name, { kind, bin }]) => {
    const startedAt = clock();
    let result;
    try { result = probe(kind, bin); }
    catch { result = { problem: 'status-unknown' }; }
    const fact = loginFact(result?.login), problem = loginToolProblem(result?.problem) ?? 'status-unknown';
    if (!fact) problems.push({ account: name, kind, problem });
    return [name, { fact, problem, startedAt }];
  }));
  const now = clock(), day = ownerDay(now), file = loginStateFile(shared);
  const warnMs = warningHours(env) * HOUR;

  reportCompanyLoginToolProblems(problems, { now, emit });
  return withLock(file, () => {
    const previous = readCompanyLogins(shared), accounts = Object.create(null), pending = [];
    for (const [name, { kind }] of profiles) {
      const old = Object.hasOwn(previous, name) && previous[name]?.kind === kind ? previous[name] : null;
      const prior = loginFact(old), { fact, problem, startedAt } = samples.get(name);
      const lastAttempt = Math.max(prior?.checkedAt ?? 0, old?.failedAt ?? 0);
      if ((fact?.checkedAt ?? startedAt) < lastAttempt || (fact?.checkedAt ?? startedAt) > now) {
        if (old) accounts[name] = old;
        continue;
      }
      if (!fact) {
        accounts[name] = { ...old, kind, problem, failedAt: startedAt };
        continue;
      }
      const issue = loginIssue(kind, name, fact, now, warnMs);
      const same = issue && old?.issue === issue.state && /^[0-9a-f-]{36}$/.test(old.incident ?? '')
        && (issue.state !== 'expiring' || fact.expiresAt === prior?.expiresAt);
      const row = accounts[name] = { kind, ...fact };
      if (!issue) continue;
      Object.assign(row, { issue: issue.state, since: same ? loginIssue(kind, name, old, now, warnMs)?.since ?? issue.since : issue.since,
        incident: same ? old.incident : randomUUID(),
        notifiedDay: same && /^\d{4}-\d\d-\d\d$/.test(old.notifiedDay ?? '') ? old.notifiedDay : null });
      // Outages are delivered once to each orchestrator by the Stop hooks.
      // The early warning remains a rules-owner event.
      if (issue.state !== 'expiring' || row.notifiedDay) continue;
      const alertId = `company-login:${row.incident}:early`;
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
