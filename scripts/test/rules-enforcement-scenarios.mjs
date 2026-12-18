#!/usr/bin/env node
import { fixtureArtifact, fixtureReviewBrief, fixtureScope } from './helpers/review-intent.mjs';
import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
// Real hook/launch/wrapper/review entry points; synthetic metadata and stub providers/res only.
import fs from 'node:fs';
import { WORKER_NOTES } from '../lib/fixed-worker-notes.mjs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { loadDigest } from '../lib/global-rules.mjs';
import { kitSuitePreamble } from '../lib/worker-launch.mjs';
import { workerResultInstructions } from '../lib/worker-result.mjs';

const scripts = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rules-enforcement-'));
const shared = path.join(tmp, '.claude/orchestrator/_shared'), log = path.join(shared, 'route-log.jsonl');
const env = { ...process.env, NODE_OPTIONS: `--import=${path.join(scripts, 'test/fixtures/hook-autoupdate.mjs')}`, HOME: tmp, RULES_SHARED: shared, ROUTE_LOG_FILE: log, TRAE_PROBE: '0', QUOTA_LOG: '0' };
const append = (row) => fs.appendFileSync(log, JSON.stringify({ ...row,
  ...(row.pick ? { pick: { effort: 'high', sandbox: 'read-only', ...row.pick } } : {}) }) + '\n');
const rows = () => fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map(JSON.parse);
const cli = (script, args = [], overrides = {}) => execFileSync(process.execPath, [path.join(scripts, script), ...args,
  ...(script === 'launch-audit.mjs' ? [...(!args.includes('--effort') ? ['--effort', 'high'] : []), ...(!args.includes('--sandbox') ? ['--sandbox', 'read-only'] : [])] : [])],
  { env: { ...env, ...overrides }, encoding: 'utf8', timeout: 10000, stdio: ['pipe', 'pipe', 'pipe'] });
const tick = (ms) => new Promise((r) => setTimeout(r, ms));
const wrapperChildren = new Map();
const trackWrapper = (child) => {
  const exited = once(child, 'exit');
  wrapperChildren.set(child, exited);
  return exited;
};
async function waitForWrapper(predicate, child, message) {
  const deadline = Date.now() + 10000;
  while (!predicate()) {
    assert.equal(child.exitCode, null, `${message}: wrapper exited ${child.exitCode}`);
    assert.equal(child.signalCode, null, `${message}: wrapper caught ${child.signalCode}`);
    assert.ok(Date.now() < deadline, message);
    await tick(20);
  }
}
try {
  fs.mkdirSync(shared, { recursive: true }); fs.writeFileSync(log, '');
  const digest = loadDigest();
  assert.ok(digest.text.split('\n').length <= 70);
  const workerLines = digest.worker.split('\n');
  const loginRule = workerLines.findIndex((line) => line.includes('Forbidden for every worker: never read, copy, load or inject LOGIN material'));
  assert.ok(loginRule >= 0); assert.match(workerLines[loginRule + 1], /Allowed with the user's 2026-11-13 authorization: sign OUR OWN TEST packages.*registry.json.*identities.json/);
  const invoke = (input, overrides = {}) => {
    const start = performance.now();
    const result = spawnSync(process.execPath, [path.join(scripts, 'rules-digest-hook.mjs')],
      { env: { ...env, ...overrides }, input: typeof input === 'string' ? input : JSON.stringify(input), encoding: 'utf8', timeout: 2000 });
    assert.equal(result.status, 0); assert.ok(performance.now() - start < 1100, 'hook must complete within about 1s (700ms self-deadline plus startup)');
    assert.equal(result.stderr, ''); return result.stdout.trim() ? JSON.parse(result.stdout) : null;
  };
  const event = (extra = {}) => ({ hook_event_name: 'SessionStart', source: 'startup', session_id: 's1', cwd: tmp, ...extra });
  assert.equal(invoke(event()), null);
  let output = invoke(event({ session_title: 'Test 主对话' }));
  assert.equal(output.hookSpecificOutput.hookEventName, 'SessionStart');
  assert.ok(output.hookSpecificOutput.additionalContext.includes(digest.text));
  assert.equal(JSON.parse(fs.readFileSync(path.join(shared, 'rules-seen.json'))).s1.version, digest.version);
  const compact = invoke(event({ source: 'compact' })).hookSpecificOutput.additionalContext;
  assert.match(compact, /No changes since/);
  assert.ok(compact.includes(`## Orchestrator Rules\n${digest.orchestrator}`));
  assert.match(compact, /# Owner playbook/);
  fs.writeFileSync(path.join(shared, 'orchestrators.txt'), '# comment\nRoster owner\n工作秘书 mini\n');
  assert.ok(invoke(event({ session_id: 's2', session_title: 'Roster owner' })));
  assert.equal(invoke(event({ session_id: 'retired-roster', session_title: '工作秘书 mini' })), null);
  assert.equal(invoke(event({ session_id: 'retired-title', session_title: '工作秘书主对话' })), null);
  const seenPath = path.join(shared, 'rules-seen.json');
  const withRetired = JSON.parse(fs.readFileSync(seenPath));
  withRetired.retired = { ...withRetired.s1, title: 'Secretary', version: '2026-11-30.1' };
  fs.writeFileSync(seenPath, JSON.stringify(withRetired));
  assert.equal(invoke(event({ session_id: 'retired', source: 'resume' })), null);
  assert.equal(JSON.parse(fs.readFileSync(seenPath)).retired.version, '2026-11-30.1');
  const transcript = path.join(tmp, '.claude/projects/fixture/session.jsonl');
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.writeFileSync(transcript, JSON.stringify({ tool_input: { file_path: '/skills/project-orchestrator/SKILL.md' } }));
  assert.ok(invoke(event({ session_id: 's3', transcript_path: transcript })));
  const changed = path.join(tmp, 'digest.md');
  const [versionDate, revision] = digest.version.split('.');
  const changedVersion = `${versionDate}.${Number(revision) + 1}`, removedVersion = `${versionDate}.${Number(revision) + 2}`;
  fs.writeFileSync(changed, digest.text.replace(digest.version, changedVersion).replace('## Details', '- New version test rule.\n\n## Details'));
  output = invoke(event({ source: 'resume' }), { RULES_DIGEST: changed });
  assert.ok(output.hookSpecificOutput.additionalContext.includes(`${digest.version} -> ${changedVersion}`));
  assert.match(output.hookSpecificOutput.additionalContext, /New version test rule/);
  fs.writeFileSync(changed, fs.readFileSync(changed, 'utf8').replace(changedVersion, removedVersion).replace('- New version test rule.\n', ''));
  assert.match(invoke(event({ source: 'compact' }), { RULES_DIGEST: changed }).hookSpecificOutput.additionalContext,
    /Removed\/replaced:\n- New version test rule/);
  for (const input of ['{broken', '{}', event({ source: 'invalid' }), event({ session_id: '__proto__' })]) assert.equal(invoke(input), null);
  assert.equal(invoke(event({ session_title: 'Fail 主对话' }), { RULES_DIGEST: path.join(tmp, 'missing') }), null);
  fs.mkdirSync(path.join(shared, 'rules-seen.json.lock'));
  const contended = invoke(event({ session_title: 'Contended 主对话', session_id: 's4' })).hookSpecificOutput.additionalContext;
  assert.match(contended, /Rules acknowledgement unavailable/);
  assert.ok(contended.includes(`## Orchestrator Rules\n${digest.orchestrator}`));
  assert.match(contended, /# Owner playbook/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(shared, 'rules-seen.json'))).s4, undefined);
  fs.rmdirSync(path.join(shared, 'rules-seen.json.lock'));
  console.log('ok   hook identity, roster/transcript, versions, fail-open parsing/contention and bounded SessionStart wall time');

  const stalledIO = path.join(tmp, 'stalled-io.mjs');
  fs.writeFileSync(stalledIO, `import fs from 'node:fs/promises';
const open=fs.open, write=fs.writeFile, realpath=fs.realpath;
const stalled=()=>new Promise(()=>{});
fs.open=(file,...args)=>((process.env.STALL_PHASE==='seen'&&String(file).endsWith('rules-seen.json'))||(process.env.STALL_PHASE==='digest'&&String(file).endsWith('global-rules.md')))?stalled():open(file,...args);
fs.writeFile=(file,...args)=>process.env.STALL_PHASE==='write'?stalled():write(file,...args);
fs.realpath=(file,...args)=>process.env.STALL_PHASE==='transcript'?stalled():realpath(file,...args);
`);
  for (const phase of ['seen', 'digest', 'write', 'transcript']) {
    const start = performance.now();
    const input = phase === 'transcript' ? event({ session_id: 'stall-transcript', transcript_path: transcript }) : event({ session_id: 'stall-' + phase, session_title: 'Stall 主对话' });
    const result = spawnSync(process.execPath, ['--import', stalledIO, path.join(scripts, 'rules-digest-hook.mjs')],
      { env: { ...env, STALL_PHASE: phase }, input: JSON.stringify(input), encoding: 'utf8', timeout: 1500 });
    const elapsed = performance.now() - start;
    assert.equal(result.status, 0, `${phase}: ${result.stderr}`);
    assert.equal(result.stdout, ''); assert.equal(result.stderr, '');
    assert.ok(elapsed >= 600 && elapsed < 1000, `${phase}: hard fail-open deadline, ${elapsed}ms`);
    fs.rmSync(path.join(shared, 'rules-seen.json.lock'), { recursive: true, force: true });
  }
  assert.equal(JSON.parse(fs.readFileSync(path.join(scripts, '../templates/session-start-hook.json'))).hooks.SessionStart[0].hooks[0].timeout, 2);
  console.log('ok   async hook hard deadline under stalled seen/digest/transcript reads and atomic writes');

  const now = Date.now();
  append({ t: now - 1000, project: 'p', name: 'T1', category: 'implement', pick: { vendor: 'codex', model: 'gpt-6.1-sol', account: 'ttadk' } });
  cli('launch-audit.mjs', ['--name', 'p-T1-fix1', '--account', 'ttadk', '--model', 'gpt-6.1-sol', '--vendor', 'codex', '--sandbox', 'read-only']);
  assert.equal(rows().at(-1).routeAt, now - 1000);
  assert.equal(rows().at(-1).sandbox, 'read-only');
  assert.equal(rows().filter((row) => row.kind === 'unrouted').length, 0);
  const missing = spawnSync(process.execPath, [path.join(scripts, 'launch-audit.mjs'), '--name', 'T10', '--account', 'main', '--model', 'gpt-6.1-sol'], { env, encoding: 'utf8' });
  assert.equal(missing.status, 2); assert.match(missing.stderr, /UNROUTED_LAUNCH/);
  assert.equal(rows().filter((row) => row.kind === 'unrouted').length, 1);
  append({ t: now - 25 * 3600000, name: 'old', category: 'lookup' });
  assert.throws(() => cli('launch-audit.mjs', ['--name', 'old', '--account', 'main', '--model', 'gpt-6.1-sol']), /UNROUTED_LAUNCH/);
  assert.equal(rows().filter((row) => row.kind === 'unrouted').length, 2);
  console.log('ok   launch admission: project/task prefixes work; missing and stale decisions refuse');

  const transport = path.join(tmp, 'transport.mjs'), captured = path.join(tmp, 'instructions.json');
  fs.writeFileSync(transport, `import fs from 'node:fs';
globalThis.WebSocket=class { constructor(){setImmediate(()=>this.onopen());} close(){} send(raw){
const m=JSON.parse(raw);if(m.id==null)return;if(m.method===(process.env.CAPTURE_METHOD||'thread/start'))fs.writeFileSync(process.env.CAPTURE,JSON.stringify(m.params));
setImmediate(()=>{this.onmessage({data:JSON.stringify({id:m.id,result:m.method==='thread/start'?{thread:{id:'fixture'}}:m.method==='turn/start'?{turn:{id:'turn'}}:{}})});
if(m.method==='turn/start')setImmediate(()=>this.onmessage({data:JSON.stringify({method:'turn/completed',params:{threadId:'fixture',turn:{id:'turn',status:'completed',items:[{type:'agentMessage',text:'DONE'}]}}})}));});}};`);
  const profiles = path.join(tmp, 'profiles.json'); fs.writeFileSync(profiles, JSON.stringify({ main: { home: tmp, hub: 'ws://127.0.0.1:1' } }));
  append({ t: Date.now() - 1, name: 'digest-fixture', category: 'lookup', pick: { account: 'main', model: 'gpt-6.1-sol' } });
  execFileSync(process.execPath, ['--import', transport, path.join(scripts, 'codex-worker.mjs'), '--account', 'main', 'start',
    '--cwd', tmp, '--effort', 'high', '--sandbox', 'read-only', '--model', 'gpt-6.1-sol', '--name', 'digest-fixture', '--log', path.join(tmp, 'worker.jsonl'), 'reply DONE'],
  { env: { ...env, CODEX_ACCOUNTS: profiles, CAPTURE: captured, PATH: '/usr/bin:/bin' }, encoding: 'utf8', timeout: 10000, stdio: ['ignore', 'pipe', 'pipe'] });
  assert.equal(JSON.parse(fs.readFileSync(captured)).config.shell_environment_policy.set.BYTEDCLI_NO_AUTO_UPGRADE, '1');
  const { config, developerInstructions } = JSON.parse(fs.readFileSync(captured));
  const workerPath = `${path.join(scripts, 'hooks/worker-shell/bin')}:${path.join(scripts, 'hooks/shims')}:/opt/homebrew/bin:/opt/homebrew/sbin:/usr/bin:/bin`;
  assert.equal(config.shell_environment_policy.set.PATH, workerPath);
  const expected = `Global worker rules ${digest.version}\n${digest.worker}\n${workerResultInstructions}\n${kitSuitePreamble}`;
  assert.ok(developerInstructions === expected, 'worker launch must send the exact digest, outcome protocol and suite preamble');
  for (const clause of Object.values(WORKER_NOTES)) assert.ok(developerInstructions.includes(clause), clause);
  assert.match(developerInstructions, /never overwrite, delete or move files outside the task's scope.*restore.*byte-for-byte/);
  const workerLaunch = rows().findLast((row) => row.kind === 'launch');
  assert.equal(workerLaunch.account, 'main'); assert.equal(workerLaunch.sandbox, 'read-only');
  assert.equal(rows().at(-1).kind, 'launch-model'); assert.equal(rows().at(-1).thread, 'fixture');
  execFileSync(process.execPath, ['--import', transport, path.join(scripts, 'codex-worker.mjs'), '--account', 'main', 'turn',
    '--thread', 'fixture', '--effort', 'high', '--model', 'gpt-6.1-sol', 'reply DONE'],
  { env: { ...env, CODEX_ACCOUNTS: profiles, CAPTURE: captured, CAPTURE_METHOD: 'thread/resume', PATH: '/usr/bin:/bin' },
    encoding: 'utf8', timeout: 10000, stdio: ['ignore', 'pipe', 'pipe'] });
  assert.equal(JSON.parse(fs.readFileSync(captured)).config.shell_environment_policy.set.PATH, workerPath);
  console.log('ok   real codex-worker start preserves the worker digest, adds the outcome protocol and records launch evidence');
  const claudeEnv = path.join(tmp, 'claude-env.mjs');
  fs.writeFileSync(claudeEnv, 'process.stdout.write(JSON.stringify({upgrade:process.env.BYTEDCLI_NO_AUTO_UPGRADE,path:process.env.PATH,marker:process.env.FIXTURE_MARKER,prompt:process.argv[process.argv.indexOf("--append-system-prompt")+1]}));');
  const claude = JSON.parse(cli('launch-claude-worker.mjs', [JSON.stringify({ name: 'claude-review' }), process.execPath, claudeEnv, 'fixture'],
    { BYTEDCLI_NO_AUTO_UPGRADE: '0', PATH: '/usr/bin:/bin', FIXTURE_MARKER: 'keep-me' }));
  assert.equal(claude.upgrade, '1');
  assert.equal(claude.path, [...new Set([path.dirname(process.execPath), ...workerPath.split(':')])].join(':'));
  assert.equal(claude.marker, 'keep-me');
  assert.match(claude.prompt, /Write questions for the orchestrator in report\.md/);
  assert.match(claude.prompt, /reviewer must not edit source code/);
  assert.ok(!/codex-worker (?:ask|note)|CODEX_WORKER_|To (?:send|ask) the orchestrator/.test(claude.prompt), 'Claude launcher must not inject Codex talkback directions');
  fs.writeFileSync(claudeEnv, `process.stderr.write('error: Workspace not trusted\\nUse interactive Claude to approve.\\n'); process.exitCode = 1;`);
  const untrusted = spawnSync(process.execPath, [path.join(scripts, 'launch-claude-worker.mjs'),
    JSON.stringify({ name: 'untrusted' }), process.execPath, claudeEnv, 'fixture'], { cwd: tmp, env, encoding: 'utf8', timeout: 5000 });
  assert.equal(untrusted.status, 1, untrusted.error?.message);
  assert.equal(untrusted.stdout, '');
  const gitNotice = 'worker-process: installed Git does not support the checked no-lazy-fetch option; skipping GIT_NO_LAZY_FETCH';
  const untrustedLines = untrusted.stderr.trim().split('\n');
  assert.ok(untrustedLines.filter(line => line === gitNotice).length <= 1);
  assert.deepEqual(untrustedLines.filter(line => line !== gitNotice),
    [`BLOCKED: Claude task directory is not trusted: ${JSON.stringify(fs.realpathSync(tmp))}. The user must approve workspace trust.`]);
  const probeBin = path.join(tmp, 'probe-bin'), spawned = path.join(tmp, 'unexpected-hub-spawn');
  fs.mkdirSync(probeBin);
  fs.writeFileSync(path.join(probeBin, 'codex'), `#!/bin/sh\ntouch '${spawned}'\nexit 1\n`, { mode: 0o755 });
  const reachableHub = cli('codex-worker.mjs', ['--account', 'main', 'hub'], { CODEX_ACCOUNTS: profiles,
    NODE_OPTIONS: `--import ${transport}`, PATH: `${probeBin}:${process.env.PATH}` });
  assert.match(reachableHub, /hub up/); assert.ok(!fs.existsSync(spawned));
  console.log('ok   real hub command probes with list and never starts a duplicate reachable hub');

  const res = path.join(tmp, 'res'), reslog = path.join(tmp, 'res.jsonl'), holds = path.join(tmp, 'holds.json');
  fs.writeFileSync(res, `#!/usr/bin/env node
const fs=require('fs');const a=process.argv.slice(2),id=a[1],by=a[a.indexOf('--by')+1];
// This stub intentionally qualifies the rolled-back controller fallback. The
// real v1.4 pair command, contention and signals are covered by res/build.mjs.
if(a[0]==='wait-build'&&id==='--help'){console.log('legacy help fixture');process.exit(1);}
if(a[0]==='--help'){console.log('legacy help fixture');process.exit(0);}
fs.appendFileSync(process.env.RES_LOG,JSON.stringify({cmd:a[0],id,args:a})+'\\n');
let h={};try{h=JSON.parse(fs.readFileSync(process.env.RES_HOLDS));}catch{}
if(a[0]==='wait'){if(process.env.BLOCK_ID===id){setInterval(()=>{},1000);}else if((process.env.FAIL_ID||'').split(',').includes(id)){process.exit(2);}else{h[id]=by;fs.writeFileSync(process.env.RES_HOLDS,JSON.stringify(h));if(process.env.INTERRUPT_RESOURCE===id){process.kill(Number(a[a.indexOf('--pid')+1]),process.env.RACE_SIGNAL);setInterval(()=>{},1000);}}}
if(a[0]==='return'){if(h[id]!==by)process.exit(2);if(process.env.REPEAT_RETURN_SIGNAL){for(const sig of process.env.REPEAT_RETURN_SIGNAL==='TERM'?['SIGTERM','SIGTERM','SIGTERM']:['SIGTERM','SIGHUP','SIGINT'])process.kill(process.ppid,sig);}delete h[id];fs.writeFileSync(process.env.RES_HOLDS,JSON.stringify(h));}
`, { mode: 0o755 });
  const buildEnv = { ...env, RES_COMMAND: res, RES_LOG: reslog, RES_HOLDS: holds, HEAVY_BUILD_BY: 'fixture-holder',
    HEAVY_BUILD_PROJECT: 'p', HEAVY_BUILD_TASK: 'B1', HEAVY_BUILD_TIMEOUT: '0.01' };
  const reset = () => { fs.writeFileSync(reslog, ''); fs.writeFileSync(holds, '{}'); };
  const resrows = () => fs.readFileSync(reslog, 'utf8').split('\n').filter(Boolean).map(JSON.parse);
  for (const status of [0, 7]) {
    reset();
    const result = spawnSync('/bin/bash', [path.join(scripts, 'heavy-build.sh'), '--needs', 'private-inputs', '/bin/sh', '-c', `exit ${status}`], { env: buildEnv, encoding: 'utf8', timeout: 15000 });
    assert.equal(result.status, status, result.stderr);
    assert.deepEqual(resrows().map((row) => `${row.cmd}:${row.id}`), ['wait:heavy-build', 'wait:heavy-lane-1', 'return:heavy-lane-1', 'return:heavy-build']);
    assert.deepEqual(JSON.parse(fs.readFileSync(holds)), {});
    assert.ok(resrows().filter((row) => row.cmd === 'wait').every((row) => row.args.includes('--pid') && row.args.includes('--timeout')));
  }
  reset();
  const missed = spawnSync('/bin/bash', [path.join(scripts, 'heavy-build.sh'), '--needs', 'private-inputs', '/bin/true'], { env: { ...buildEnv, FAIL_ID: 'heavy-lane-1,heavy-lane-2,heavy-lane-3' }, encoding: 'utf8', timeout: 15000 });
  assert.equal(missed.status, 2, missed.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(holds)), {});
  const missedReturns = resrows().filter((row) => row.cmd === 'return').map((row) => row.id);
  assert.ok(missedReturns.length >= 1 && missedReturns.every((id) => id === 'heavy-build'));
  for (const [failIds, lane] of [['heavy-lane-1', 'heavy-lane-2'], ['heavy-lane-1,heavy-lane-2', 'heavy-lane-3']]) {
    reset();
    const fallback = spawnSync('/bin/bash', [path.join(scripts, 'heavy-build.sh'), '--needs', 'private-inputs', '/bin/sh', '-c', 'exit 0'], {
      env: { ...buildEnv, FAIL_ID: failIds }, encoding: 'utf8', timeout: 15000 });
    assert.equal(fallback.status, 0, fallback.stderr);
    assert.deepEqual(resrows().filter((row) => row.cmd === 'return').map((row) => row.id), [lane, 'heavy-build']);
    assert.deepEqual(JSON.parse(fs.readFileSync(holds)), {});
  }
  const raceDriver = path.join(tmp, 'race-driver.sh');
  fs.writeFileSync(raceDriver, `set -T
hit=0
race() {
  local cmd="$1"
  [ "$hit" -eq 0 ] || return 0
  case "$RACE_STAGE" in
    before_pid) [ "$cmd" = 'child=$!' ] && [ "\${acquiring_id:-}" = "$RACE_RESOURCE" ] ;;
    after_wait) [ "$cmd" = 'status=$?' ] && [ "\${acquiring_id:-}" = "$RACE_RESOURCE" ] ;;
    clear_child) [ "$cmd" = "child=''" ] && [ "\${acquiring_id:-}" = "$RACE_RESOURCE" ] ;;
    before_return) [ "$cmd" = 'return "$status"' ] && [ "\${acquiring_id:-}" = "$RACE_RESOURCE" ] ;;
    before_held) { [ "$cmd" = 'build_held=1' ] && [ "$RACE_RESOURCE" = heavy-build ]; } || { [ "$cmd" = 'lane_held=1' ] && [ "$RACE_RESOURCE" = heavy-lane-1 ]; } ;;
    after_held) [ "$cmd" = 'acquiring=0' ] && [ "\${acquiring_id:-}" = "$RACE_RESOURCE" ] ;;
    payload_pid) [ "$cmd" = 'child=$!' ] && [ "\${acquiring:-0}" -eq 0 ] && [ "\${lane_held:-0}" -eq 1 ] ;;
    build_return_gap) [ "$cmd" = 'build_held=0' ] && [ "$RACE_RESOURCE" = heavy-build ] ;;
    *) return 0 ;;
  esac || return 0
  hit=1
  if [ "\${RACE_CHILD_EXIT:-0}" -eq 1 ]; then
    # Exercise an inherited EXIT handler without depending on fork-to-exec scheduling.
    (trap cleanup EXIT; exit 143)
  fi
  kill -s "$RACE_SIGNAL" "$$"
}
trap 'race "$BASH_COMMAND"' DEBUG
source "$BUILD_WRAPPER" --needs private-inputs "$@"
`);
  // Mixed pending signals have no delivery order. Repeat TERM here while the
  // existing matrix verifies first-signal retention against mixed later signals.
  for (const [signal, repeat] of [['SIGTERM', ''], ['SIGINT', ''], ['SIGHUP', ''], ['SIGTERM', 'TERM']]) {
    reset();
    const released = spawnSync('/bin/bash', [raceDriver, '/bin/sh', '-c', 'exit 0'], { env: { ...buildEnv,
      BUILD_WRAPPER: path.join(scripts, 'heavy-build.sh'), RACE_RESOURCE: 'heavy-build',
      RACE_SIGNAL: signal, RACE_STAGE: 'build_return_gap', FAIL_ID: 'heavy-lane-1,heavy-lane-2,heavy-lane-3',
      REPEAT_RETURN_SIGNAL: repeat },
      encoding: 'utf8', timeout: 15000 });
    const returns = resrows().filter(row => row.cmd === 'return').map(row => row.id);
    console.log('release-gap fixture', JSON.stringify({ signal, repeat: Boolean(repeat), status: released.status, returns }));
    assert.deepEqual(returns, ['heavy-build'], 'a signal after returning the build must never return it twice');
    assert.equal(released.status, { SIGTERM: 143, SIGINT: 130, SIGHUP: 129 }[signal], released.stderr);
    assert.deepEqual(JSON.parse(fs.readFileSync(holds)), {});
  }
  reset();
  const inheritedExit = spawnSync('/bin/bash', [raceDriver, '/bin/true'], { env: { ...buildEnv,
    BUILD_WRAPPER: path.join(scripts, 'heavy-build.sh'), RACE_RESOURCE: 'heavy-build',
    RACE_SIGNAL: 'SIGTERM', RACE_STAGE: 'before_pid', RACE_CHILD_EXIT: '1',
  }, encoding: 'utf8', timeout: 15000 });
  assert.equal(inheritedExit.status, 143, inheritedExit.stderr);
  assert.deepEqual(resrows().filter(row => row.cmd === 'return').map(row => row.id), ['heavy-build'],
    'an inherited child EXIT cannot return the wrapper-owned build');
  assert.deepEqual(JSON.parse(fs.readFileSync(holds)), {});
  for (const resource of ['heavy-build', 'heavy-lane-1']) for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
    for (const stage of ['before_pid', 'after_wait', 'clear_child', 'before_return', 'before_held', 'after_held']) {
      reset();
      const result = spawnSync('/bin/bash', [raceDriver, '/bin/true'], { env: { ...buildEnv, BUILD_WRAPPER: path.join(scripts, 'heavy-build.sh'), RACE_RESOURCE: resource, RACE_SIGNAL: signal, RACE_STAGE: stage, REPEAT_RETURN_SIGNAL: '1' }, encoding: 'utf8', timeout: 15000 });
      assert.equal(result.status, { SIGTERM: 143, SIGINT: 130, SIGHUP: 129 }[signal], `${resource} ${stage}: ${result.stderr}`);
      assert.deepEqual(JSON.parse(fs.readFileSync(holds)), {}, `${resource} ${stage}`);
      const returns = resrows().filter((row) => row.cmd === 'return').map((row) => row.id);
      if (returns.length !== new Set(returns).size) console.error('wrapper return race', JSON.stringify({ resource, signal, stage, returns, rows: resrows() }));
      assert.equal(returns.length, new Set(returns).size,
        `no double return after held-flag assignment: ${resource} ${signal} ${stage}; ${JSON.stringify(resrows())}`);
    }
    reset();
    const interrupted = spawnSync('/bin/bash', [path.join(scripts, 'heavy-build.sh'), '--needs', 'private-inputs', '/bin/true'], { env: { ...buildEnv, INTERRUPT_RESOURCE: resource, RACE_SIGNAL: signal, REPEAT_RETURN_SIGNAL: '1' }, encoding: 'utf8', timeout: 15000 });
    assert.equal(interrupted.status, { SIGTERM: 143, SIGINT: 130, SIGHUP: 129 }[signal]);
    assert.deepEqual(JSON.parse(fs.readFileSync(holds)), {});
  }
  reset();
  assert.equal(spawnSync('/bin/bash', [raceDriver, '/bin/sleep', '10'], { env: { ...buildEnv, BUILD_WRAPPER: path.join(scripts, 'heavy-build.sh'), RACE_RESOURCE: 'heavy-lane-1', RACE_STAGE: 'payload_pid', RACE_SIGNAL: 'SIGTERM' }, timeout: 15000 }).status, 143);
  assert.deepEqual(JSON.parse(fs.readFileSync(holds)), {});
  console.log('ok   interrupted acquisition before/after PID, wait, return and held flags; cleanup survives repeated signals');
  const cleanupGapWrapper = path.join(tmp, 'cleanup-gap-wrapper.sh');
  const wrapperSource = fs.readFileSync(path.join(scripts, 'heavy-build.sh'), 'utf8');
  const cleanupShield = "  trap '' INT TERM HUP\n  trap - EXIT";
  assert.ok(wrapperSource.includes(cleanupShield));
  fs.writeFileSync(cleanupGapWrapper, wrapperSource.replace(cleanupShield, () => `  if [ "\${CLEANUP_GAP_HIT:-0}" -eq 0 ]; then
    CLEANUP_GAP_HIT=1
    kill -s "$RACE_SECOND_SIGNAL" "$$"
  fi
${cleanupShield}`));
  for (const resource of ['heavy-build', 'heavy-lane-1']) for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
    reset();
    const result = spawnSync('/bin/bash', [raceDriver, '/bin/true'], { env: { ...buildEnv,
      BUILD_WRAPPER: cleanupGapWrapper, RACE_RESOURCE: resource, RACE_STAGE: 'before_held', RACE_SIGNAL: signal,
      RACE_SECOND_SIGNAL: signal === 'SIGHUP' ? 'SIGTERM' : 'SIGHUP' }, encoding: 'utf8', timeout: 15000 });
    assert.equal(result.status, { SIGTERM: 143, SIGINT: 130, SIGHUP: 129 }[signal], result.stderr);
    assert.deepEqual(JSON.parse(fs.readFileSync(holds)), {});
    const returns = resrows().filter((row) => row.cmd === 'return').map((row) => row.id);
    assert.deepEqual(returns, resource === 'heavy-build' ? ['heavy-build'] : ['heavy-lane-1', 'heavy-build']);
  }
  console.log('ok   second signal before wrapper cleanup shield preserves first cancellation and releases holds');
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
    reset();
    const ready = path.join(tmp, `child-${signal}`);
    const child = spawn('/bin/bash', [path.join(scripts, 'heavy-build.sh'), '--needs', 'private-inputs', process.execPath, '-e',
      `require('fs').writeFileSync(${JSON.stringify(ready)},String(process.pid));setInterval(()=>{},1000)`], { env: buildEnv, stdio: 'ignore' });
    const exited = trackWrapper(child);
    await waitForWrapper(() => fs.existsSync(ready), child, 'wrapper payload did not become ready');
    const commandPid = Number(fs.readFileSync(ready, 'utf8'));
    child.kill(signal); const [code] = await exited;
    assert.equal(code, { SIGTERM: 143, SIGINT: 130, SIGHUP: 129 }[signal]);
    assert.deepEqual(JSON.parse(fs.readFileSync(holds)), {});
    assert.throws(() => process.kill(commandPid, 0));
    wrapperChildren.delete(child);
  }
  reset();
  const waiting = spawn('/bin/bash', [path.join(scripts, 'heavy-build.sh'), '--needs', 'private-inputs', '/bin/true'], { env: { ...buildEnv, BLOCK_ID: 'heavy-lane-1' }, stdio: 'ignore' });
  const waitingExit = trackWrapper(waiting);
  await waitForWrapper(() => resrows().some((row) => row.id === 'heavy-lane-1'), waiting, 'wrapper lane wait did not become ready');
  waiting.kill('SIGTERM'); assert.equal((await waitingExit)[0], 143);
  assert.deepEqual(JSON.parse(fs.readFileSync(holds)), {});
  wrapperChildren.delete(waiting);
  console.log('ok   heavy wrapper locks/order/PID/timeout and return on success, failure, lane miss and INT/TERM/HUP');

  const root = path.join(tmp, '.claude/orchestrator'), ledger = path.join(root, 'p/ledger.md');
  fs.mkdirSync(path.dirname(ledger), { recursive: true });
  fs.writeFileSync(ledger, `Orchestrator session: Fixture 主对话\nrules-ack 2026-11-12.1\n`);
  const personal = { t: Date.now() - 1000, name: 'personal', project: 'p', category: 'implement',
    pick: { vendor: 'codex', model: 'gpt-6.1-sol', account: 'main' }, needsOK: ['personal quota: ask first'] };
  append(personal); cli('launch-audit.mjs', ['--name', 'personal', '--vendor', 'codex', '--account', 'main', '--model', 'gpt-6.1-sol']);
  append({ ...personal, t: personal.t + 1, name: 'approved' });
  cli('launch-audit.mjs', ['--name', 'approved', '--vendor', 'codex', '--account', 'main', '--model', 'gpt-6.1-sol', '--user-ok', 'card-123']);
  append({ t: personal.t + 2, name: 'security', project: 'p', category: 'review', security: true,
    pick: { vendor: 'codex', account: 'trae', model: 'deepseek-v4.1-flash' } });
  assert.throws(() => cli('launch-audit.mjs', ['--name', 'security', '--vendor', 'codex', '--account', 'trae', '--model', 'GPT-6.1-Sol']), /ROUTE_LAUNCH_MISMATCH/);
  append({t:Date.now()-10,kind:'route',name:'company-replacement',project:'p',category:'analysis',
    pick:{vendor:'codex',account:'trae',company:true,model:'gpt-6.1-sol',effort:'high',sandbox:'read-only'}});
  const unapproved=spawnSync(process.execPath,[path.join(scripts,'launch-audit.mjs'),'--name','company-replacement','--project','p',
    '--vendor','codex','--account','main','--model','gpt-6.1-sol','--effort','high','--sandbox','read-only'],{env,encoding:'utf8'});
  assert.equal(unapproved.status,2);assert.match(unapproved.stderr,/launch-mismatch/);
  append({t:Date.now()-5,kind:'route',name:'approved-replacement',project:'p',category:'analysis',approvalRef:'owner yes: personal fallback',
    pick:{vendor:'codex',account:'trae',company:true,model:'gpt-6.1-sol',effort:'high',sandbox:'read-only'}});
  assert.throws(() => cli('launch-audit.mjs',['--name','approved-replacement','--project','p','--vendor','claude','--account','claude','--model','opus','--effort','medium','--sandbox','workspace-write']), /ROUTE_LAUNCH_MISMATCH/);
  assert.equal(rows().at(-1).userOK,'owner yes: personal fallback');
  append({t:Date.now()-1,kind:'route',name:'approved-new-tuple',project:'p',category:'analysis',approvalRef:'owner yes: personal fallback',
    pick:{vendor:'claude',account:'claude',model:'opus',effort:'medium',sandbox:'workspace-write'}});
  cli('launch-audit.mjs',['--name','approved-new-tuple','--project','p','--vendor','claude','--account','claude','--model','opus','--effort','medium','--sandbox','workspace-write']);
  append({t:Date.now()-4,kind:'route',name:'same-name',project:'other',category:'analysis',pick:{vendor:'codex',account:'trae',model:'gpt-6.1-sol'}});
  append({t:Date.now()-3,kind:'route',name:'same-name',project:'p',category:'analysis',pick:{vendor:'codex',account:'ttadk',model:'gpt-6.1-sol'}});
  cli('launch-audit.mjs',['--name','same-name','--project','other','--account','trae','--model','gpt-6.1-sol']);assert.equal(rows().at(-1).project,'other');
  const pairedDir = path.join(tmp, 'paired-review'); fs.mkdirSync(pairedDir);
  fs.writeFileSync(path.join(pairedDir, 'brief.md'), fixtureReviewBrief);
  append({t:Date.now()-2,kind:'route',routeId:'route:two-seats',name:'two-seats',project:'p',category:'review-high',
    reviewClass:'B',reviewReason:'fixture classified risk',reviewScope:fixtureScope,artifactRevision:fixtureArtifact,
    pick:{vendor:'codex',account:'trae',model:'gpt-6.1-sol',effort:'high',sandbox:'read-only'},
    second:{vendor:'claude',account:'claude',model:'opus',effort:'high',sandbox:'read-only'}});
  cli('launch-audit.mjs',['--name','two-seats','--project','p','--vendor','codex','--account','trae','--model','gpt-6.1-sol','--effort','high','--sandbox','read-only','--task-dir',pairedDir,'--cwd',tmp]);
  cli('launch-audit.mjs',['--name','two-seats-second','--project','p','--role','second','--vendor','claude','--account','claude','--model','opus','--effort','high','--sandbox','read-only','--task-dir',pairedDir,'--cwd',tmp]);
  assert.equal(rows().at(-1).routed.model,'opus','second reviewer cross-checks its own seat');
  const bin = path.join(tmp, 'bin'); fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'codex'), '#!/bin/sh\nprintf \'{"models":[]}\\n\'\n', { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'claude'), '#!/bin/sh\nprintf \'fixture\\n\'\n', { mode: 0o755 });
  const cache = path.join(tmp, 'quota.json');
  fs.writeFileSync(cache, JSON.stringify({ checkedAt: Date.now(), claude: [{ label: 'week (all models)', used: 10,
    resetsAt: Date.now() + 120 * 3600000, windowMins: 10080 }], codexAccounts: [], errors: {}, history: {} }));
  const before = fs.readFileSync(log, 'utf8');
  const report = JSON.parse(cli('review-data.mjs', ['--json'], { PATH: `${bin}:${process.env.PATH}`, CODEX_ACCOUNTS: profiles,
    QUOTA_CACHE: cache, QUOTA_LOG_FILE: path.join(tmp, 'empty-quota') }));
  assert.equal(fs.readFileSync(log, 'utf8'), before);
  assert.equal(report.globalRules.unrouted.length, 2);
  assert.deepEqual(report.globalRules.personalQuotaWithoutOK.map((row) => row.name), ['personal','company-replacement']);
  assert.deepEqual(report.globalRules.traeGPTOnSecurity.map((row) => row.name), ['security']);
  assert.equal(report.globalRules.acknowledgements[0].current, false);
  assert.ok(report.globalRules.byOrchestrator['Fixture 主对话'].length >= 3);
  assert.ok(report.globalRules.launchMismatches.some(row=>row.name==='company-replacement'&&row.blocked));
  assert.ok(report.globalRules.launchMismatches.some(row=>row.name==='approved-replacement'&&row.modelFamilyChanged&&row.widerSandbox));
  assert.equal(report.globalRules.orchUsage.script, 'scripts/orch-usage.mjs');
  assert.equal(report.routing.decisions, rows().filter((row) => (!row.kind||row.kind==='route') && row.t > Date.now() - 86400000).length);
  console.log('ok   real review-data globalRules: actual launches/OK/security/ack/owner flags without counting events as decisions');
  console.log('\nall pass');
} catch (error) {
  const location = error.stack?.match(/rules-enforcement-scenarios\.mjs:(\d+):\d+/)?.[1];
  // Do not print the entire rules digest when an equality fails: the log
  // masker can then suppress the assertion site along with the payload.
  const safe = value => value === null || ['number', 'boolean'].includes(typeof value) ? ` ${value}` : '';
  console.error(`rules-enforcement fixture failed at line ${location ?? 'unknown'}: ${error.name}${safe(error.actual)}${safe(error.expected)}`);
  process.exitCode = 1;
} finally {
  for (const [child, exited] of wrapperChildren) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    await exited;
  }
  fs.rmSync(tmp, { recursive: true, force: true });
}
