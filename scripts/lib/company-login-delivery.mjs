import path from 'node:path';
import { companyLoginOutages, loginIssueText } from './company-login.mjs';
import { rulesShared } from './global-rules.mjs';
import { acquireLock, readRegularFile, writeJson } from './shared-file.mjs';
import { validOwner } from './worker-events.mjs';

// The synchronous Stop and async continuation share one receipt per session.
// A failed write to the hook output must not consume the notice.
export async function deliverCompanyLoginOutages(owner, emit, { shared = rulesShared(), now = Date.now() } = {}) {
  if (!validOwner(owner)) return false;
  const outages = companyLoginOutages(shared, now);
  if (!outages.length) return false;
  const file = path.join(shared, 'company-login-delivery', `${owner}.json`);
  const release = acquireLock(file, { timeoutMs: 0, ownerPid: true });
  if (!release) return false;
  try {
    let seen;
    try { seen = new Set(JSON.parse(readRegularFile(file))); }
    catch (error) { if (error.code !== 'ENOENT') throw error; seen = new Set(); }
    const eventKey = ({ account, event }) => `${account}:${event}`;
    const pending = outages.filter(row => !seen.has(eventKey(row)));
    if (!pending.length) return false;
    await emit(pending.map(row => loginIssueText(row)).join('\n'));
    for (const row of pending) seen.add(eventKey(row));
    try { writeJson(file, [...seen]); } catch { /* Output succeeded; retry its receipt on a later hook. */ }
    return true;
  } finally { release(); }
}
