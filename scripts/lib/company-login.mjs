import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { readRegularFile } from './shared-file.mjs';
import { nodeCliEnv } from './node-cli-env.mjs';

const probes = Object.freeze({
  ttadk: { args: ['auth', 'status', '-f', 'json'], fix: '! ttadk auth login sso' },
  trae: { args: ['login', 'status'], fix: '! traecli login --sso' },
  cursor: { args: ['status'], fix: '! "${RULES_SHARED:-${ORCH_ROOT:-$HOME/.claude/orchestrator}/_shared}/cursor-worker/bin/run-cursor" login' },
});
export const LOGIN_ALERT_OWNER = '9850afbb-edd7-492b-b885-913ccbf40020';
export const isCompanyStatusWake = row => row.owner === LOGIN_ALERT_OWNER && row.event === 'message'
  && row.kind === 'risk' && row.wake === true && typeof row.alertId === 'string'
  && /^(?:company-login|company-cli):/.test(row.alertId);
export const isLegacyCompanyOutageWake = row => isCompanyStatusWake(row) && /:\d{4}-\d\d-\d\d$/.test(row.alertId)
  && row.alertId.startsWith('company-login:');
export const companyLoginKind = kind => Object.hasOwn(probes, kind);
export const loginAccountId = value => typeof value === 'string' && /^[a-z0-9][a-z0-9_.-]{0,63}$/i.test(value);
const time = value => Number.isFinite(value) && value >= 0 && value <= 8.64e15 ? value : null;
export const loginStateFile = shared => path.join(shared, 'company-login-alerts.json');
const problemText = Object.freeze({
  'cli-not-runnable': 'CLI not runnable (cli-not-runnable)',
  'status-timeout': 'login status unknown (timeout; status-timeout)',
  'status-unknown': 'login status unknown (unrecognized response; status-unknown)',
});
export const loginToolProblem = value => Object.hasOwn(problemText, value) ? value : null;
export const loginToolProblemText = problem => problemText[problem];
const signedOut = /\bnot (?:currently )?(?:logged in|signed in|authenticated)\b|\b(?:unauthenticated|login required|no active session)\b/i;
const expired = /\b(?:login|sso|session|authentication) (?:has )?expired\b/i;
const statusText = (stdout, stderr) => `${stdout}\n${stderr}`.replace(/\x1b\[[0-9;]*m/g, '');
const expiryTime = value => {
  if (typeof value !== 'string') return null;
  // Treat a zone-less provider timestamp as UTC, not as the probing host's local time.
  const ts = value.trim();
  if (/^\d{4}-\d\d-\d\d[ T]\d\d:\d\d(?::\d\d(?:\.\d+)?)?$/.test(ts)) return time(Date.parse(ts.replace(' ', 'T') + 'Z'));
  return /(?:^\d{4}-\d\d-\d\d$|Z$|[+-]\d\d:?\d\d$)/i.test(ts) ? time(Date.parse(ts)) : null;
};

// Unknown is not signed out: missing binaries, transport errors and unfamiliar status formats give no evidence.
export function parseCompanyLogin(kind, { status, stdout = '', stderr = '', error } = {}, checkedAt = Date.now()) {
  if (!companyLoginKind(kind) || error || ![0, 1].includes(status)) return null;
  let state, expiresAt = null;
  if (kind === 'ttadk') {
    try {
      const { providers } = JSON.parse(stdout);
      if (!Array.isArray(providers) || providers.some(row => typeof row?.provider !== 'string')) return null;
      const sso = providers.find(row => row.provider === 'sso');
      expiresAt = expiryTime(sso?.expiresAt);
      if (sso?.status === 'expired' || (expiresAt !== null && expiresAt <= checkedAt)) state = 'expired';
      else if (sso?.status === 'active') state = 'active';
      else if (!sso || ['inactive', 'missing', 'not_logged_in', 'not logged in'].includes(sso.status)) state = 'signed-out';
    } catch {
      if (status !== 1) return null;
      const output = statusText(stdout, stderr);
      if (expired.test(output)) state = 'expired';
      else if (signedOut.test(output) || /\brun\s+[`'"]?ttadk\s+auth\s+login\b/i.test(output)) state = 'signed-out';
    }
  } else {
    const output = statusText(stdout, stderr);
    if (expired.test(output)) state = 'expired';
    else if (signedOut.test(output)) state = 'signed-out';
    else if (status === 0 && /\b(?:logged in|signed in|authenticated)\b/i.test(output)) state = 'active';
  }
  return state ? { state, expiresAt, checkedAt } : null;
}

export function probeCompanyLogin(kind, bin, { run = spawnSync, now = Date.now, timeout = 30000 } = {}) {
  if (!companyLoginKind(kind) || typeof bin !== 'string' || !path.isAbsolute(bin))
    return { login: null, problem: 'cli-not-runnable' };
  const checkedAt = now();
  const result = run(bin, [...probes[kind].args], { encoding: 'utf8', timeout, maxBuffer: 65536,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: kind === 'cursor' ? process.env : nodeCliEnv() });
  if (result.error?.code === 'ETIMEDOUT') return { login: null, problem: 'status-timeout' };
  const login = parseCompanyLogin(kind, result, checkedAt);
  if (login) return { login, problem: null };
  const unrunnable = ['ENOENT', 'EACCES', 'ENOEXEC', 'EPERM'].includes(result.error?.code)
    || [126, 127].includes(result.status)
    || /\benv:\s+node:\s+(?:No such file or directory|not found)\b/i.test(result.stderr ?? '');
  return { login: null, problem: unrunnable ? 'cli-not-runnable' : 'status-unknown' };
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

// Use the same definitive facts as routing. A failed probe is not evidence of
// a new outage or recovery. A known expiry carries its own stable event time.
export function companyLoginOutages(shared, now) {
  return Object.entries(readCompanyLogins(shared)).flatMap(([account, row]) => {
    const issue = loginIssue(row?.kind, account, row, now);
    if (!issue || issue.state === 'expiring') return [];
    return [{ ...issue, event: `${issue.kind}:${issue.state}:${issue.since}` }];
  });
}

export function companyLoginBanner(shared, now) {
  return Object.entries(readCompanyLogins(shared)).flatMap(([account, row]) => {
    if (!companyLoginKind(row?.kind) || !loginAccountId(account)) return [];
    const format = new Intl.DateTimeFormat('zh-CN', { timeZone: 'America/Los_Angeles', dateStyle: 'medium', timeStyle: 'short' });
    const date = ms => `${format.format(ms)}（美西时间）`;
    const prefix = `公司通道 ${account}：`;
    const fact = loginFact(row);
    const states = { active: '已登录', expired: '登录已过期', 'signed-out': '未登录' };
    const failed = loginToolProblem(row.problem) && time(row.failedAt) !== null && row.failedAt <= now && (!fact || row.failedAt >= fact.checkedAt);
    const issue = loginIssue(row?.kind, account, row, now);
    if (!issue) {
      if (!failed) return [];
      const last = fact ? `上次确认 ${date(fact.checkedAt)}：${states[fact.state]}` : '尚无已确认的登录状态';
      return [{ severity: 'unknown', text: `${prefix}${last}；当前状态未知（${date(row.failedAt)} 检查失败）` }];
    }
    const detail = issue.state === 'expired' ? `登录已过期（自 ${date(issue.since)}）` : `未登录（自 ${date(issue.since)}）`;
    const caveat = failed ? `；当前状态未知（${date(row.failedAt)} 检查失败）` : '';
    return [{ severity: 'outage', text: `${prefix}${detail}；最近确认：${date(fact.checkedAt)}${caveat}；修复：${probes[row.kind].fix}` }];
  });
}
