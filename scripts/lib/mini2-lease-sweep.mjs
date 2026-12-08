import { sameProject } from './project-aliases.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execute } from '../devbox-run.mjs';
import { LOGIN_ALERT_OWNER as RULES_OWNER } from './company-login.mjs';
import { rulesShared } from './global-rules.mjs';
import { validRulesSession } from './rules-delivery.mjs';
import { acquireLock, writeJson } from './shared-file.mjs';
import { appendWorkerAlert } from './worker-events.mjs';

const monitor = fileURLToPath(new URL('../res/mini2_monitor.py', import.meta.url));
const localDay = new Intl.DateTimeFormat('en-CA', { year:'numeric', month:'2-digit', day:'2-digit' });
const runSweep = async () => {
  // The monitor's existing recovery wrapper owns and stops its Node/SSH group.
  const result = await execute('python3',['-B',monitor,'--session-sweep'],{timeout:660000});
  if (result.code) throw Error('mini2 lease sweep failed');
  return JSON.parse(result.stdout);
};

export async function sweepMini2Leases({sessions=[],clock=Date.now,recover=runSweep,notify=appendWorkerAlert}={}) {
  const file = path.join(rulesShared(),'session-health','mini2-dead-holders.json');
  const unlock = acquireLock(file,{timeoutMs:0,ownerPid:true});
  if (!unlock) return;
  try {
    let previous = {};
    try { previous = JSON.parse(fs.readFileSync(file,'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    const result = await recover(), day = localDay.format(clock());
    const holders = {};
    for (const row of result.failures ?? []) {
      if (!/^mini2-exec-[1-9]\d*$/.test(row.slot ?? '') ||
          !/^[0-9a-f-]{36}$/.test(row.runId ?? '') || !/^[0-9a-f-]{36}$/.test(row.generation ?? '')) continue;
      const lease = `${row.runId}:${row.generation}`, before = previous.holders?.[row.slot];
      const observation = holders[row.slot] = {lease,reason:row.reason,
        ...(before?.lease === lease ? {notifiedDay:before.notifiedDay} : {})};
      if (observation.notifiedDay === day) continue;
      const owners = [...new Set(sessions.filter(session => sameProject(session.project, row.project) && validRulesSession(session.sessionId))
        .map(session => session.sessionId))];
      const owner = owners.length === 1 ? owners[0] : RULES_OWNER;
      try {
        const alert = notify({runId:row.runId,owner,event:'message',project:row.project,task:row.task,
          name:'mini2 lease sweep',kind:'risk',wake:true,
          text:`${row.slot}: dead-holder run ${row.runId} retained (${row.reason}); automatic reconciliation remains unconfirmed. Inspect its exact run evidence before release.`},
          `mini2-retained-lease:${lease}:${day}`);
        if (alert) observation.notifiedDay = day;
      } catch { console.error(`mini2 lease sweep: could not notify owner of ${row.slot}`); }
    }
    // Keep notification history for candidates deferred by the four-run bound.
    for (const row of result.deferred ?? []) {
      const before = previous.holders?.[row.slot];
      if (before?.lease === `${row.runId}:${row.generation}`) holders[row.slot] = before;
    }
    writeJson(file,{holders});
    return result;
  } finally { unlock(); }
}
