import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { readRegularFile } from './shared-file.mjs';

const probes = Object.freeze({
  ttadk: { args: ['auth', 'status', '-f', 'json'], fix: '! ttadk auth login sso' },
  trae: { args: ['login', 'status'], fix: '! traecli login --sso' },
  cursor: { args: ['status'], fix: '! "${RULES_SHARED:-${ORCH_ROOT:-$HOME/.claude/orchestrator}/_shared}/cursor-worker/bin/run-cursor" login' },
});
export const LOGIN_ALERT_OWNER = '9850afbb-edd7-492b-b885-913ccbf40020';
export const isCompanyLoginWake = row => row.owner === LOGIN_ALERT_OWNER && row.event === 'message'
  && row.kind === 'risk' && row.wake === true && typeof row.alertId === 'string' && row.alertId.startsWith('company-login:');
export const companyLoginKind = kind => Object.hasOwn(probes, kind);
export const loginAccountId = value => typeof value === 'string' && /^[a-z0-9][a-z0-9_.-]{0,63}$/i.test(value);
const time = value => Number.isFinite(value) && value >= 0 && value <= 8.64e15 ? value : null;
export const loginStateFile = shared => path.join(shared, 'company-login-alerts.json');

// Unknown is not signed out: missing binaries, transport errors and unfamiliar status formats give no evidence.
export function parseCompanyLogin(kind, { status, stdout = '', stderr = '', error } = {}, checkedAt = Date.now()) {
  if (!companyLoginKind(kind) || error || ![0, 1].includes(status)) return null;
  let state, expiresAt = null;
  if (kind === 'ttadk') {
    if (status !== 0) return null;
    try {
      const { providers } = JSON.parse(stdout);
      if (!Array.isArray(providers) || providers.some(row => typeof row?.provider !== 'string')) return null;
      const sso = providers.find(row => row.provider === 'sso');
      expiresAt = typeof sso?.expiresAt === 'string' ? time(Date.parse(sso.expiresAt)) : null;
      if (sso?.status === 'expired' || (expiresAt !== null && expiresAt <= checkedAt)) state = 'expired';
      else if (sso?.status === 'active') state = 'active';
      else if (!sso || ['inactive', 'missing', 'not_logged_in', 'not logged in'].includes(sso.status)) state = 'signed-out';
    } catch { return null; }
  } else {
    const output = `${stdout}\n${stderr}`.replace(/\x1b\[[0-9;]*m/g, '');
    if (/\b(?:login|sso|session|authentication) (?:has )?expired\b/i.test(output)) state = 'expired';
    else if (/\bnot (?:currently )?(?:logged in|signed in|authenticated)\b|\b(?:unauthenticated|login required|no active session)\b/i.test(output)) state = 'signed-out';
    else if (status === 0 && /\b(?:logged in|signed in|authenticated)\b/i.test(output)) state = 'active';
  }
  return state ? { state, expiresAt, checkedAt } : null;
}

export function probeCompanyLogin(kind, bin, { run = spawnSync, now = Date.now, timeout = 6000 } = {}) {
  if (!companyLoginKind(kind) || typeof bin !== 'string' || !path.isAbsolute(bin)) return null;
  const checkedAt = now();
  return parseCompanyLogin(kind, run(bin, [...probes[kind].args],
    { encoding: 'utf8', timeout, maxBuffer: 65536, stdio: ['ignore', 'pipe', 'pipe'] }), checkedAt);
}

export function loginFact(value) {
  if (!['active', 'expired', 'signed-out'].includes(value?.state) || time(value.checkedAt) === null) return null;
  return { state: value.state, expiresAt: time(value.expiresAt), checkedAt: value.checkedAt };
}

export function loginIssue(kind, account, value, now, warningMs = 0) {
  if (!companyLoginKind(kind) || !loginAccountId(account)) return null;
  const fact = loginFact(value);
  if (!fact || fact.checkedAt > now) return null;
  const { expiresAt } = fact;
  const state = fact.state !== 'active' ? fact.state
    : expiresAt === null ? null : expiresAt <= now ? 'expired' : expiresAt - now < warningMs ? 'expiring' : null;
  if (!state) return null;
  const since = time(value.since);
  return { account, kind, state, expiresAt, since: state === 'expired' && expiresAt !== null && expiresAt <= now
    ? expiresAt : since !== null && since <= now ? since : fact.checkedAt };
}

export function loginIssueText({ account, kind, state, expiresAt, since }, routing = false) {
  const iso = value => new Date(value).toISOString();
  const detail = state === 'expired'
    ? `login expired since ${iso(since)}`
    : state === 'expiring' ? `login expires at ${iso(expiresAt)}`
      : `not logged in (detected ${iso(since)})`;
  return `company lane ${account}${routing ? ' skipped' : ''}: ${detail}; fix: ${probes[kind].fix}`;
}

export function readCompanyLogins(shared) {
  try {
    const state = JSON.parse(readRegularFile(loginStateFile(shared)).toString('utf8'));
    if (state.version === 1 && state.accounts && typeof state.accounts === 'object' && !Array.isArray(state.accounts)) return state.accounts;
    throw Error('invalid company login alert state');
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw error;
  }
}

export function companyLoginBanner(shared, now) {
  return Object.entries(readCompanyLogins(shared)).flatMap(([account, row]) => {
    const issue = loginIssue(row?.kind, account, row, now);
    return issue ? [loginIssueText(issue)] : [];
  });
}
