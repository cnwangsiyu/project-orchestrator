#!/usr/bin/env node
import { sharedCliEnv } from './lib/worker-launch.mjs';
import { nodeCliCommand, nodeCliEnv } from './lib/node-cli-env.mjs';
import { execFile, spawnSync } from 'node:child_process';
import { processScope, processWorkerEnv, reapProcessTurn, recordProcessTurn } from './lib/worker-process.mjs';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isBrowserHostMachine, mainMiniHostname } from './lib/browser-host.mjs';
import { serveIdentity } from './browser-identity.mjs';
import { loadDigest, rulesShared, workerInstructions } from './lib/global-rules.mjs';
import { appendEvent, launcherIdentity, resolveOwner, saveWorkerContext } from './lib/worker-events.mjs';
import { acquireWorkerStart } from './lib/worker-start-guard.mjs';
import { takeWorkerSettings, WORKER_SESSION_SETTINGS } from './lib/claude-launch.mjs';

const [metadata, command, ...givenArgs] = process.argv.slice(2);
if (metadata === '--help' || metadata === '-h') {
  console.log('Usage: launch-claude-worker.mjs METADATA_JSON COMMAND [ARGS...] | --stop SESSION_ID');
  process.exit(0);
}
if (metadata === '--stop') {
  const env={...process.env,...sharedCliEnv};
  const list=()=>{
    const agents=spawnSync('claude',['agents','--all','--json'],{encoding:'utf8',timeout:3000,env});
    if(agents.status!==0) throw Error('Claude agent readback failed');
    const rows=JSON.parse(agents.stdout);
    if(!Array.isArray(rows)) throw Error('Claude agent readback was not an array');
    return rows;
  };
  const settled=row=>['stopped','done','failed'].includes(row?.state)&&!['busy','waiting'].includes(row.status);
  try {
    const rows=list(), session=rows.filter(row=>row.kind==='background'&&row.sessionId===command);
    if(session.length!==1) throw Error('exact Claude session not visible');
    const [row]=session;
    if(settled(row)) process.exit(0);
    if(!/^[a-zA-Z0-9]{8}$/.test(row.id)||rows.filter(other=>other.id===row.id).length!==1) throw Error('Claude short id is not unique');
    const stopped=spawnSync('claude',['stop',row.id],{stdio:'ignore',timeout:10000,env});
    if(stopped.status!==0) throw Error('Claude stop did not succeed');
    for (let i=0;i<5;i++) {
      if (list().some(found=>found.sessionId===command&&found.id===row.id&&settled(found))) process.exit(0);
      await new Promise(resolve=>setTimeout(resolve,250));
    }
    throw Error('Claude stop was not confirmed by agent readback');
  } catch (error) { console.error(`launch-claude-worker: ${error.message}`); process.exit(1); }
}
let args = givenArgs;
const { name, model, effort, project, task, reportFile, browserOrigins, browserHost, owner: explicitOwner, thread = randomUUID() } = JSON.parse(metadata);
if (browserOrigins !== undefined && (!Array.isArray(browserOrigins) || !browserOrigins.length
  || browserOrigins.some(origin => typeof origin !== 'string' || !origin.trim()) || !args.includes('--chrome'))) {
  console.error('BLOCKED: Claude browser launch requires explicit origins and --chrome.');
  process.exit(2);
}
if (browserHost !== undefined && (!browserOrigins || !isBrowserHostMachine(browserHost, os.hostname()))) {
  console.error(`BLOCKED: host-bound Claude browser launch must run on the main mini (${mainMiniHostname}) with explicit browser origins.\nWORKER-RESULT: blocked-environment`);
  process.exit(2);
}
const workerArgs = takeWorkerSettings(args.slice(0, -1));
if (!workerArgs) {
  console.error('Claude worker launcher reserves --settings for worker-scoped hooks and the Remote Control override. Use project settings for other hooks.');
  process.exit(2);
}
args = [...workerArgs, ...args.slice(-1)];
const owner = resolveOwner(explicitOwner);
try {
  const start = await acquireWorkerStart({ name, project, replace: !!JSON.parse(metadata).replace });
  process.once('exit', start.release);
} catch (error) { console.error(error.message); process.exit(2); }
const digest = loadDigest();
const rulesVersion = digest.version;
const row = { account: 'claude', owner, thread, name, model, effort, project, task, reportFile, reportSince: Date.now(), rulesVersion, followerCommand: 'claude',
  runId: randomUUID(), cwd: process.cwd(), launcher: launcherIdentity(owner) };
// Publish identity before Claude's SessionStart hook can run.
if (owner) {
  saveWorkerContext(row);
  appendEvent({ ...row, event: 'running', mayRun: true });
}
let prompt = args.pop(), identity;
if (browserOrigins !== undefined) {
  identity = await serveIdentity({ once: true });
  prompt += `\n\nBrowser machine proof: ${identity.url}\nExpected marker: ${identity.token}\n`
    + 'This launcher created the verification page on the target machine. Its exact loopback URL is allowed only for verification. '
    + 'Before any task action, list connected browsers, select each candidate by its current id and open this URL in a new verification tab. '
    + 'Continue only on the browser whose page shows the exact expected marker; otherwise report BLOCKED. '
    + 'Names, isLocal, remembered ids and a sole listed browser do not prove identity. After proof, stay on that browser and use task-created tabs only.';
}
const shared = path.resolve(rulesShared());
const scope = processScope({ cwd: row.cwd, taskDir: reportFile && path.dirname(reportFile), shared, project, task: task ?? name,
  env: nodeCliEnv(processWorkerEnv({ ...process.env, ...sharedCliEnv, KIT_WORKER_CLAUDE: '1' })) });
if (!recordProcessTurn(scope, row.account, thread, row.runId)) throw Error('Invalid Claude worker process identity');
const quote = arg => `'${arg.replaceAll("'", "'\\''")}'`;
const hook = [{ hooks: [{ type: 'command', timeout: 20, command: 'exec ' + [process.execPath,
  fileURLToPath(new URL('./hooks/claude-worker-process.mjs', import.meta.url)), thread, row.runId, shared].map(quote).join(' ') }] }];
// Scope only this launch. Settings carry the bootstrap through --bg without
// installing hooks in user settings or enrolling existing Claude sessions.
const shellEnv = Object.fromEntries(['BASH_ENV', 'ZDOTDIR', 'KIT_WORKER_NODE', 'KIT_WORKER_PYTHON', 'KIT_WORKER_HYGIENE',
  'KIT_WORKER_CLAUDE', 'KIT_WORKER_SHELL_ACTIVE', 'KIT_WORKER_PROCESS_SCOPE'].map(name => [name, scope.env[name]]));
const settings = JSON.stringify({ ...WORKER_SESSION_SETTINGS, env: shellEnv, hooks: { Stop: hook, SessionEnd: hook } });
const options = { encoding: 'utf8', timeout: 60000, killSignal: 'SIGKILL', env: scope.env };
const childArgs = [...args, '--settings', settings, '--session-id', thread, '--append-system-prompt', workerInstructions(digest, { vendor: 'claude' }), prompt];
let child;
try {
  // Browser startup must leave the event loop free to serve the proof page,
  // including when the background worker verifies it during CLI startup.
  child = identity ? await new Promise(resolve => {
    let interrupted;
    const launched = execFile(nodeCliCommand(command), childArgs, options, (error, stdout, stderr) => {
      process.removeListener('SIGINT', stopInt); process.removeListener('SIGTERM', stopTerm);
      resolve({ stdout, stderr, status: interrupted ?? (error ? (Number.isInteger(error.code) ? error.code : null) : 0),
        error: interrupted ? null : error?.killed ? Object.assign(error, { code: 'ETIMEDOUT' }) : error });
    });
    const stop = signal => { interrupted = signal === 'SIGINT' ? 130 : 143; identity.close(); launched.kill(signal); };
    const stopInt = () => stop('SIGINT'), stopTerm = () => stop('SIGTERM');
    process.once('SIGINT', stopInt); process.once('SIGTERM', stopTerm);
    // Match the noninteractive launch's ignored stdin while keeping HTTP live.
    launched.stdin?.end();
  })
    : spawnSync(nodeCliCommand(command), childArgs, { ...options, stdio: ['ignore', 'pipe', 'pipe'] });
} catch (error) {
  identity?.close();
  throw error;
}
const untrusted = child.status !== 0 && /workspace (?:is )?not trusted/i.test(`${child.stdout ?? ''}\n${child.stderr ?? ''}`);
// --bg ends the launcher, not the worker. In that mode only its own hooks
// (or a launch known not to have started) can close the scope.
if (!args.some(arg => arg === '--bg' || arg === '--background') || untrusted || child.error?.code === 'ENOENT')
  await reapProcessTurn(row.account, thread, row.runId, shared);
if (untrusted) {
  appendEvent({ ...row, event: 'failed', reason: 'workspace not trusted', settled: true, mayRun: false });
  console.error(`BLOCKED: Claude task directory is not trusted: ${JSON.stringify(row.cwd)}. The user must approve workspace trust.`);
  process.exitCode = 1;
} else if (child.error?.code === 'ETIMEDOUT') {
  appendEvent({ ...row, event: 'failed', reason: 'Claude launch timed out; worker state unconfirmed', mayRun: true });
  console.error(`BLOCKED: Claude background launch timed out after 60s in ${JSON.stringify(row.cwd)}.`);
  process.exitCode = 1;
} else {
  if (child.stdout) process.stdout.write(child.stdout);
  if (child.stderr) process.stderr.write(child.stderr);
  if (child.status === 0) {
    if (process.connected) process.send({ kind: 'reroute-successor', thread }, () => {});
  } else appendEvent({ ...row, event: 'failed', exit: child.status, reason: 'Claude launch failed', mayRun: true });
  if (child.error) console.error(`launch-claude-worker: ${child.error.message}`);
  process.exitCode = child.status ?? 1;
}
if (identity) {
  if (process.exitCode) identity.close();
  const close = () => identity.close();
  process.once('SIGINT', close); process.once('SIGTERM', close);
  // Claude --bg returns before the browser worker necessarily starts. Keep
  // the listener until its first valid hit or its bounded ten-minute expiry.
  await identity.closed;
  process.removeListener('SIGINT', close); process.removeListener('SIGTERM', close);
}
