// What a devbox run recorded about its remote jobs. Stop uses this to account for
// every attempt; anything the records cannot explain is a gap, never a success.
import fs from 'node:fs';
import path from 'node:path';
import { processIdentityActive } from './process-identity.mjs';

// Suite brokers allow a stop two minutes. This covers all remote confirmation and
// leaves the rest for lease returns. The override only shortens it.
export function stopBudgetMs(value = process.env.DEVBOX_STOP_BUDGET_SECONDS) {
  const seconds = Number(value);
  return (Number.isFinite(seconds) && seconds >= 5 && seconds < 80 ? seconds : 80) * 1000;
}

function readRecord(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); }
  catch (error) { return error.code === 'ENOENT' ? { missing: true } : { unreadable: true }; }
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' ? { value } : { unreadable: true };
  } catch { return { unreadable: true }; }
}

const names = (dir, pattern) => {
  try { return fs.readdirSync(dir).filter(name => pattern.test(name)); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
};

// True once this run can start no further remote job.
export function runnerSettled(out, runId, active = processIdentityActive) {
  const run = readRecord(path.join(out, 'run.json')).value;
  if (run?.finished === true || readRecord(path.join(out, 'summary.json')).value?.runId === runId) return true;
  if (!run?.runner || active(run.runner)) return false;
  // A dead runner's shards notice within a second and then clean up themselves.
  for (let shard = 1; shard <= (run.shards || 0); shard++) {
    const { value } = readRecord(path.join(out, `active-${shard}.json`));
    // A shard that has not signed in yet may still be starting.
    if (value && (!value.owner || active(value.owner))) return false;
  }
  return true;
}

export function readStopEvidence(out, runId, shared, rows) {
  const jobs = new Map(), gaps = [], unlaunched = [];
  const add = (slot, run, fields = {}) => {
    if (typeof slot !== 'string' || typeof run?.control !== 'string') return false;
    const known = Object.fromEntries(Object.entries({ target: run.target, ...(run.by ? { by: run.by, pid: run.pid } : {}), ...fields })
      .filter(([, value]) => value !== undefined));
    const previous = jobs.get(run.control);
    if (previous && previous.slot !== slot) { gaps.push({ slot, error: 'conflicting slots for one recorded run' }); return true; }
    jobs.set(run.control, { slot, control: run.control, ...previous, ...known });
    return true;
  };

  const run = readRecord(path.join(out, 'run.json')).value;
  const summaryRecord = readRecord(path.join(out, 'summary.json'));
  const summary = summaryRecord.value;
  if (summary && summary.runId !== runId) throw Error('summary identity mismatch');
  if (summaryRecord.unreadable || summary && !Array.isArray(summary.shards)) gaps.push({ error: 'unreadable summary.json' });
  const reported = new Map((Array.isArray(summary?.shards) ? summary.shards : []).map(item => [item.shard, item]));

  // Shared records outlive the output directory and name the run by its UUID.
  for (const name of names(path.join(shared, 'devbox-cleanup-pending'), /\.json$/)) {
    const slot = name.slice(0, -5), { value } = readRecord(path.join(shared, 'devbox-cleanup-pending', name));
    if (!Array.isArray(value?.runs)) {
      if (rows.some(row => row.slot === slot)) gaps.push({ slot, error: 'unreadable cleanup-pending marker' });
      continue;
    }
    for (const item of value.runs.filter(item => item.runId === runId)) add(slot, item);
  }
  for (const name of names(path.join(shared, 'devbox-run-holds'), /\.json$/)) {
    const { value } = readRecord(path.join(shared, 'devbox-run-holds', name));
    if (value?.runId !== runId) continue;
    add(value.slot, { control: value.control, target: rows.find(row => row.slot === value.slot)?.target,
      by: value.holder?.by, pid: value.holder?.pid });
  }
  for (const name of names(out, /^retained-\d+\.json$/)) {
    const { value } = readRecord(path.join(out, name));
    if (value && value.runId !== runId) continue;
    if (!add(value?.slot, value?.retainedRun, { shard: Number(name.slice(9, -5)) })) gaps.push({ receipt: name, error: 'unreadable stop receipt' });
  }

  const listed = Number.isSafeInteger(run?.shards) ? Array.from({ length: run.shards }, (_, index) => index + 1) : [];
  const started = names(out, /^active-\d+\.json$/).map(name => Number(name.slice(7, -5)));
  for (const shard of [...new Set([...listed, ...reported.keys(), ...started])].sort((a, b) => a - b)) {
    const receipt = `active-${shard}.json`, { value: active, missing } = readRecord(path.join(out, receipt));
    const attempts = reported.get(shard)?.attempts || [];
    if (!missing && (!active || active.runId !== runId)) { gaps.push({ shard, receipt, error: 'unreadable stop receipt' }); continue; }
    if (Array.isArray(active?.runs)) {
      const own = active.runs.map(item => add(item?.slot, item, { shard, attempt: item?.attempt, started: item?.started }));
      if (own.includes(false)) gaps.push({ shard, receipt, error: 'unreadable stop receipt' });
      const total = Math.max(1, attempts.length, ...active.runs.map(item => item?.attempt || 0));
      for (let attempt = 1; attempt <= total; attempt++) {
        if (active.runs.some(item => item?.attempt === attempt)) continue;
        const { slot = null, host = null, commandStarted } = attempts[attempt - 1] || {};
        if (commandStarted) gaps.push({ shard, attempt, slot, host, error: 'the command started but no remote run was recorded' });
        else unlaunched.push({ shard, attempt, slot, host });
      }
      continue;
    }
    // Older runners kept only the newest run, so match each attempt to one record.
    if (active && !add(active.slot, active.retainedRun, { shard })) gaps.push({ shard, receipt, error: 'unreadable stop receipt' });
    for (const [index, item] of attempts.entries()) if (item.retainedRun) add(item.slot, item.retainedRun, { shard, attempt: index + 1 });
    if (!attempts.length && !active) gaps.push({ shard, receipt, error: 'no launch evidence for this shard' });
    const used = new Set();
    for (const [index, { slot, host, commandStarted }] of [...attempts.entries()].reverse()) {
      const attempt = index + 1;
      const match = [...jobs.values()].find(item => item.slot === slot && !used.has(item.control)
        && (item.shard ?? shard) === shard && (item.attempt ?? attempt) === attempt);
      if (match) {
        used.add(match.control);
        Object.assign(match, { shard, attempt, ...(commandStarted ? { started: true } : {}) });
      } else if (!host) unlaunched.push({ shard, attempt, slot: slot ?? null, host: null });
      else gaps.push({ shard, attempt, slot, host, error: 'no remote run was recorded for this attempt' });
    }
  }
  // Without a shard count or a summary, there is no telling what was started.
  if (run?.evidence !== 2 && !summary) gaps.push({ error: 'no summary, and this runner version did not record its launches' });
  return { jobs: [...jobs.values()], gaps, unlaunched };
}
