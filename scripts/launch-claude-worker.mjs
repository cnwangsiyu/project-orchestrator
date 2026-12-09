#!/usr/bin/env node
import { sharedCliEnv } from './lib/worker-launch.mjs';
import { nodeCliCommand, nodeCliEnv } from './lib/node-cli-env.mjs';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { loadDigest, workerInstructions } from './lib/global-rules.mjs';
import { appendEvent, launcherIdentity, resolveOwner, saveWorkerContext } from './lib/worker-events.mjs';

const [metadata, command, ...args] = process.argv.slice(2);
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
const { name, model, effort, project, task, reportFile, owner: explicitOwner, thread = randomUUID() } = JSON.parse(metadata);
const owner = resolveOwner(explicitOwner);
const digest = loadDigest();
const rulesVersion = digest.version;
const row = { account: 'claude', owner, thread, name, model, effort, project, task, reportFile, reportSince: Date.now(), rulesVersion, followerCommand: 'claude',
  runId: randomUUID(), cwd: process.cwd(), launcher: launcherIdentity(owner) };
// Publish identity before Claude's SessionStart hook can run.
if (owner) {
  saveWorkerContext(row);
  appendEvent({ ...row, event: 'running', mayRun: true });
}
const prompt = args.pop();
const child = spawnSync(nodeCliCommand(command), [...args, '--session-id', thread, '--append-system-prompt', workerInstructions(digest, { vendor: 'claude' }), prompt],
  { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', timeout: 60000, killSignal: 'SIGKILL',
    env: nodeCliEnv({ ...process.env, ...sharedCliEnv }) });
if (child.status !== 0 && /workspace (?:is )?not trusted/i.test(`${child.stdout ?? ''}\n${child.stderr ?? ''}`)) {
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
