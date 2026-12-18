import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { digestFile, loadDigest, rulesShared } from './global-rules.mjs';
import { addedRuleLines, compareVersion } from './rules-delivery.mjs';
import { hubRPC } from './hub-state.mjs';
import { acquireLock, writeJson } from './shared-file.mjs';
import { contextFile, followerAlive, readEvents, validWorkerIdentifier } from './worker-events.mjs';
import { reconcileTurnEvents } from './worker-turn.mjs';
import { runningWorker, terminalWorker, trackedWorkers, workerHub } from './worker-running.mjs';
import { workerLoadNudge } from './unclaimed-load.mjs';

const runFile = promisify(execFile);
const versionPattern = /^\d{4}-\d{2}-\d{2}\.\d+$/;
const knownVersion = value => typeof value === 'string' && versionPattern.test(value);
const isOlder = (version, target) => !knownVersion(version) || compareVersion(version, target) < 0;
const MAX_MESSAGE_BYTES = 6000;
const DELIVERY_TIMEOUT_MS = 850;
const snapshotFile = version => path.join(rulesShared(), 'worker-rule-versions', `${version}.json`);
const readJson = file => {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
};
const ruleLines = worker => worker.split('\n').filter(line => line.startsWith('- '));
export const rememberWorkerRules = digest => {
  const file = snapshotFile(digest.version);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (!fs.existsSync(file)) writeJson(file, ruleLines(digest.worker));
  return digest.version;
};

const deliveryFile = row => {
  contextFile(row.account, row.thread); // Validate the public identifiers before using them as path components.
  return path.join(rulesShared(), 'worker-rule-deliveries', row.account, `${row.thread}.json`);
};
export const workerRulesVersion = row => {
  if (row.thread && row.turn && row.followerCommand !== 'exec') {
    const receipt = readJson(deliveryFile(row));
    if (receipt?.turn === row.turn && knownVersion(receipt.version)
      && isOlder(row.rulesVersion, receipt.version)) return receipt.version;
  }
  return knownVersion(row.rulesVersion) ? row.rulesVersion : null;
};
export const workerRulesLabel = (row, target) => {
  let version;
  try { version = workerRulesVersion(row); } catch {}
  return `rules=${version ?? 'UNKNOWN'}${target && isOlder(version, target) ? ` (stale; current=${target})` : ''}`;
};

const segmenter = new Intl.Segmenter('en', { granularity: 'sentence' });
const sentences = line => Array.from(segmenter.segment(line.slice(2)), ({ segment }) => segment.trim()).filter(Boolean);
export const workerRulesMessage = (oldVersion, digest, oldLines) => {
  const before = new Set(oldLines.flatMap(sentences));
  const changes = [...new Set(addedRuleLines(ruleLines(digest.worker), oldLines).flatMap(sentences))]
    .filter(sentence => !before.has(sentence)).map(sentence => `- ${sentence}`);
  if (!changes.length) return null;
  const header = `Worker rules changed ${oldVersion} -> ${digest.version}`;
  const message = [header, ...changes].join('\n');
  if (Buffer.byteLength(message) <= MAX_MESSAGE_BYTES) return message;
  const selected = [header, `See ${digestFile()} for the full worker rules.`];
  for (const line of changes.filter(line => /\b(?:must|never)\b/i.test(line))) {
    if (Buffer.byteLength([...selected, line].join('\n')) <= MAX_MESSAGE_BYTES) selected.push(line);
  }
  return selected.join('\n');
};

export const activeClaudeWorkers = async () => {
  const { stdout } = await runFile('claude', ['agents', '--json'], { timeout: DELIVERY_TIMEOUT_MS, maxBuffer: 1024 * 1024 });
  const sessions = JSON.parse(stdout);
  if (!Array.isArray(sessions)) throw Error('invalid Claude agent list');
  return new Set(sessions.filter(row => row && ['working', 'running', 'inProgress', 'busy'].includes(row.status))
    .flatMap(row => [row.sessionId, row.session_id, row.id]).filter(id => typeof id === 'string'));
};

const steer = async (row, message) => {
  const hub = workerHub(row);
  if (!hub) throw Error('account hub is not configured');
  // The server compares the turn ID atomically. A completion or a new turn can race the local tracker.
  const result = await hubRPC(hub, 'turn/steer', { threadId: row.thread, expectedTurnId: row.turn,
    input: [{ type: 'text', text: message }] }, DELIVERY_TIMEOUT_MS);
  if (result?.turnId !== row.turn) throw Error('hub did not confirm the expected turn');
};

const targetFile = row => {
  const id = row.followerCommand === 'exec' || !row.thread ? row.runId : row.thread;
  if (!validWorkerIdentifier(row.account) || !validWorkerIdentifier(id)) throw Error('invalid worker target identifier');
  contextFile(row.account, id);
  return path.join(rulesShared(), 'worker-rule-targets', row.account, `${id}.json`);
};
const targetState = (row, skipped, reason) => {
  const file = targetFile(row), unlock = acquireLock(file, { timeoutMs: 0, ownerPid: true });
  if (!unlock) { if (skipped) return false; throw Error('target state is locked'); }
  try {
    const prior = readJson(file);
    if (prior?.skipped === skipped || !prior && !skipped) return false;
    writeJson(file, { skipped, reason, at: Date.now() });
    return true;
  } finally { unlock(); }
};

export const pushWorkerRules = async ({ owner, digest = loadDigest(), onWork = () => {} } = {}) => {
  const rows = trackedWorkers(reconcileTurnEvents(readEvents()), owner);
  if (!rows.length) return [];
  onWork();
  let claude;
  const probeTarget=row=>runningWorker(row,{terminalThreadWins:true,claudeWorkers:()=>claude??=activeClaudeWorkers()});
  const results = await Promise.all(rows.map(async row => {
    const label = `account=${row.account} thread=${row.thread ?? '-'} worker=${String(row.name ?? row.runId).replace(/\s+/g, ' ').slice(0, 120)}`;
    const undelivered = reason => `NOT DELIVERED ${label} (${reason})`;
    const unconfirmed = reason => `UNCONFIRMED ${label} (${reason})`;
    const skipped = reason => targetState(row, true, reason) ? `SKIPPED ${label} (not running: ${reason})` : null;
    try {
      if (row.event === 'retired' || Number.isFinite(row.interruptedAt)) return null;
      if (terminalWorker(row)) {
        // Invalid legacy targets have no receipt path. Keep normal thread-keyed
        // skip receipts and live Claude status probing unchanged.
        try { targetFile(row); } catch { return null; }
        return skipped(row.status ?? row.event);
      }
      const state = await probeTarget(row);
      if (state.running === false) return skipped(state.reason);
      if (state.running === null) {
        if (row.stale || !followerAlive(row)) return skipped(`stale follower; ${state.reason}`);
        // A live worker already on the current rules has nothing to receive: stay silent.
        return isOlder(workerRulesVersion(row), digest.version) ? unconfirmed(state.reason) : null;
      }
      targetState(row, false);
      // Hub evidence supplies a missing/new turn; a receipt for the old turn cannot cover it.
      const target = state.turn && state.turn !== row.turn ? { ...row, turn: state.turn, rulesVersion: null } : row;
      row = target;
      let version = workerRulesVersion(row);
      const nudge = workerLoadNudge(rulesShared(), row, { exactTurn: true });
      if (!isOlder(version, digest.version) && !nudge.message) return null;
      if (row.followerCommand === 'claude') {
        return undelivered('Claude background sessions have no supported steer transport');
      }
      if (['exec', 'cursor'].includes(row.followerCommand)) return undelivered('one-shot exec has no hub steer transport');
      if (!row.thread || !row.turn) return undelivered('tracked thread/turn ID unavailable');
      const file = deliveryFile(row);
      const unlock = acquireLock(file, { timeoutMs: 0, ownerPid: true });
      if (!unlock) return undelivered('another rules push is in progress');
      try {
        version = workerRulesVersion(row);
        const receipt = readJson(file);
        const seen = receipt?.turn === row.turn ? receipt.loadNudges ?? [] : [];
        const reminder = workerLoadNudge(rulesShared(), row, { exactTurn: true, seen });
        const update = isOlder(version, digest.version);
        if (!update && !reminder.message) return null;
        let message;
        if (update) {
          if (!version) {
            const latest=await probeTarget(row);
            if(latest.running===false)return skipped(latest.reason);
            if(latest.running===null || latest.turn && latest.turn!==row.turn)return unconfirmed('turn changed or ended before digest lookup');
            return undelivered('launch digest version unknown');
          }
          const oldLines = readJson(snapshotFile(version));
          if (!Array.isArray(oldLines)) return undelivered(`worker digest snapshot ${version} unavailable`);
          rememberWorkerRules(digest);
          message = workerRulesMessage(version, digest, oldLines);
        }
        const combined = [message, reminder.message].filter(Boolean).join('\n\n');
        const steerText = Buffer.byteLength(combined) <= MAX_MESSAGE_BYTES ? combined : message;
        const sentReminder = reminder.message && steerText === combined;
        if (steerText) await steer(row, steerText);
        const loadNudges = [...seen, ...(sentReminder ? reminder.ids : [])].slice(-100);
        writeJson(file, { turn: row.turn, version: update ? digest.version : version, ...(loadNudges.length ? { loadNudges } : {}) });
        return update ? `delivered ${label} ${version} -> ${digest.version}${message ? '' : ' (no added or changed worker rules)'}`
          : `delivered ${label} unclaimed-load reminder`;
      } finally { unlock(); }
    } catch {
      if (terminalWorker(row)) return unconfirmed('worker skip state could not be recorded');
      const state = await probeTarget(row);
      try {
        if (state.running === false) return skipped(state.reason);
        if (state.running === null) return row.stale || !followerAlive(row)
          ? skipped(`stale follower; ${state.reason}`) : unconfirmed(state.reason);
      } catch { return unconfirmed('worker target state could not be recorded'); }
      return undelivered('hub did not confirm delivery or receipt could not be recorded');
    }
  }));
  return results.filter(Boolean);
};
