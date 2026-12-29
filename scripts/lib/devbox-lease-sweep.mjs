import { sameProject } from './project-aliases.mjs';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { confirmDeadSlot, devboxLeaseRows, oldDeadHold, readHold, refreshHostMetrics, refreshToolchains,
  returnConfirmedDead } from '../devbox-run.mjs';
import { LOGIN_ALERT_OWNER as RULES_OWNER } from './company-login.mjs';
import { rulesShared } from './global-rules.mjs';
import { validRulesSession } from './rules-delivery.mjs';
import { acquireLock, writeJson } from './shared-file.mjs';
import { appendWorkerAlert } from './worker-events.mjs';

const MAX_RECOVERIES = 4;
const DAY_SECONDS = 86400;
const localDay = new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit' });
const releaseCommand = slot => `node ~/.agents/skills/project-orchestrator/scripts/devbox-run.mjs release-dead --slot ${slot}`;
const identity = ({ slot }, { by, host, pid, start }) =>
  createHash('sha256').update(JSON.stringify([slot, by, host, pid, start])).digest('hex');

function projectOwner(sessions, project) {
  const matches = new Set(sessions.filter(row => sameProject(row.project, project) && validRulesSession(row.sessionId))
    .map(row => row.sessionId));
  return matches.size === 1 ? [...matches][0] : RULES_OWNER;
}

export async function sweepDevboxLeases({ sessions = [], clock = Date.now } = {}) {
  const file = path.join(rulesShared(), 'session-health', 'devbox-dead-holders.json');
  const unlock = acquireLock(file, { timeoutMs: 0, ownerPid: true });
  if (!unlock) return;
  try {
    let rows;
    try { rows = devboxLeaseRows(); }
    catch (error) { if (error.code === 'ENOENT') return; throw error; }
    const now = clock(), day = localDay.format(now), state = { children: new Set() };
    let previous;
    try { previous = JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    const holders = Object.create(null), candidates = [];
    for (const row of rows) {
      const hold = readHold(row);
      if (!oldDeadHold(hold, now, 0)) continue;
      const fields = hold.fields;
      const lease = identity(row, fields), before = previous?.holders?.[row.slot];
      const observation = holders[row.slot] = {
        lease, holder: fields.by, since: fields.since,
        observedAt: (before?.lease === lease && before.observedAt) || new Date(now).toISOString(),
        attemptedAt: (before?.lease === lease && before.attemptedAt) || 0,
      };
      const age = now / 1000 - Number(fields.start);
      if (fields.remote_cleanup_required) {
        if (before?.lease === lease) observation.notifiedDay = before.notifiedDay;
        if (age > 900) candidates.push({ row, hold, observation, retained: true });
        if (age <= DAY_SECONDS || observation.notifiedDay === day) continue;
        const alertId = `devbox-retained-lease:${lease}:${day}`;
        try {
          const delivered = appendWorkerAlert({ runId: lease, owner: projectOwner(sessions, fields.project), event: 'message',
            project: fields.project, task: fields.task, name: 'devbox lease sweep', kind: 'risk', wake: true,
            text: `${row.slot}: dead local holder ${fields.by} (PID ${fields.pid}); lease age ${Math.floor(age / 3600)}h, remote cleanup unconfirmed. Verify remote work is gone and release with: ${releaseCommand(row.slot)}`,
          }, alertId);
          if (delivered) observation.notifiedDay = day;
        } catch {
          console.error(`devbox lease sweep: could not notify owner of ${row.slot}`);
        }
      } else if (age > 900) candidates.push({ row, hold, observation });
    }
    // Retry uncertain leases after candidates not yet attempted, even across ticks.
    // Ordinary dead holders go first: they are the ones most likely to be confirmed.
    candidates.sort((a, b) => a.observation.attemptedAt - b.observation.attemptedAt
      || Number(Boolean(a.retained)) - Number(Boolean(b.retained)));
    // A retained lease needs its own run's processes confirmed gone as well, exactly
    // as release-dead does. This only reads: it never signals remote work.
    for (const { row, hold, observation, retained } of candidates.slice(0, MAX_RECOVERIES)) {
      observation.attemptedAt = now;
      try {
        const confirmed = await confirmDeadSlot(row, state, retained ? undefined : hold);
        if (!confirmed) continue;
        await returnConfirmedDead(row.slot, confirmed, !retained);
        delete holders[row.slot];
      } catch {
        console.error(`devbox lease sweep: could not confirm or return ${row.slot}`);
      }
    }
    writeJson(file, { holders });
    const leased = rows.filter(row => readHold(row)?.fields.by);
    await Promise.all([refreshHostMetrics(leased, state, { periodic: true }), refreshToolchains(rows, state)]);
  } finally { unlock(); }
}
