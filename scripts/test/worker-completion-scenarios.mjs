#!/usr/bin/env node
import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isIncoherentFinal } from '../lib/worker-final-quality.mjs';
import { retirementHint, recordRetirementEvidence, saveLaunch } from '../lib/worker-launch.mjs';
import { classifyCompletion, completionEvidence, completionLeases, TRUNCATED_EXIT } from '../lib/worker-completion.mjs';
import { resolveTurnState } from '../lib/worker-turn.mjs';
import { terminalWorker, trackedWorkers } from '../lib/worker-running.mjs';
import { readEventHistory, eventLine, hookEventLine } from '../lib/worker-events.mjs';
import { clockArgs, DAYTIME } from './fixtures/fixture-clock.mjs';

const scripts = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-completion-'));
const owner = '053283ad-1bc8-5a31-ad44-d68e6b199eb6';
const final = 'DONE synthetic work.';
const workerWatchdogMs = 20_000;
const item = (text = final, phase = 'final_answer') => ({ id: 'final-item', type: 'agentMessage', phase, text });
const completed = { id: 'guard-turn', status: 'completed', items: [item()] };
const messages = [{ method: 'item/completed', params: { threadId: 'guard-thread', turnId: 'guard-turn', item: item() } }];
const records = file => fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
let serial = 0;
function run(config = {}, options = {}) {
  const dir = path.join(tmp, String(++serial)), home = path.join(dir, 'account'); fs.mkdirSync(home, { recursive: true });
  const profiles = path.join(dir, 'accounts.json'), out = path.join(dir, 'last.md'), rpc = path.join(dir, 'rpc.log');
  const reportFile = options.report === 'final' ? out : path.join(dir, 'report.md');
  if (options.staleReport) {
    fs.writeFileSync(reportFile, options.staleReport);
    const stale = DAYTIME / 1000 - 60;
    fs.utimesSync(reportFile, stale, stale);
  }
  fs.writeFileSync(profiles, JSON.stringify({ fixture: { kind: 'trae', home, hub: 'ws://127.0.0.1:1', modelIds: { 'gpt-6.1-sol': 'GPT-6.1-Sol' } } }));
  if (options.previousFinal) fs.writeFileSync(out, options.previousFinal);
  if (options.quarantineCollision) fs.mkdirSync(path.join(dir, 'last.incoherent.md'));
  if (options.queued) fs.writeFileSync(path.join(home, 'queue-status.json'), JSON.stringify({
    'guard-thread': { state: 'queued', turnId: 'guard-turn' },
  }));
  if (options.lease) {
    fs.mkdirSync(path.join(dir, 'locks', 'devbox-cn-light-1.d'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'resources.tsv'), 'devbox-cn-light-1\tdevbox\topen\t-\tfixture\n');
    fs.writeFileSync(path.join(dir, 'locks', 'devbox-cn-light-1.d', 'info'), `by\t${options.lease}\nproject\tfixture\ntask\tfixture\npid\t12345\n`);
  }
  fs.writeFileSync(path.join(dir, 'fallback.json'), '{"enabled":false}');
  const env = { ...process.env, HOME: dir, RULES_SHARED: dir, RES_DIR: dir, QUOTA_CACHE: path.join(dir, 'quota.json'),
    CODEX_HOME: home, CODEX_ACCOUNTS: profiles, ROUTE_LOG_FILE: path.join(dir, 'route.log'),
    PERSONAL_FALLBACK_FILE: path.join(dir, 'fallback.json'), NODE_OPTIONS: '', ORCHESTRATOR_OWNER: '',
    CLAUDE_JOB_DIR: '', CLAUDECODE: '', CODEX_WORKER_PERIODIC_MS: '30',
    WORKER_GUARDS_FIXTURE: JSON.stringify({ thread: 'guard-thread', rpc, final, messages, ...config }) };
  // Keep the attempt start away from the kernel's report mtime boundary.
  const args = [...(options.report ? clockArgs() : []),
    '--import', path.join(scripts, 'test/fixtures/worker-completion-transport.mjs'), path.join(scripts, 'codex-worker.mjs'),
    '--account', 'fixture', options.wait ? 'wait' : 'start', '--thread', 'guard-thread',
    ...(options.wait ? [] : ['--cwd', dir, '--sandbox', 'read-only', '--model', 'gpt-6.1-sol', '--effort', 'high']),
    '--owner', owner, '--name', 'fixture', ...(options.noOut ? [] : ['--out', out]), '--by', 'worker-holder',
    ...(options.report ? ['--report-file', reportFile] : []),
    ...(options.wait ? [] : ['Complete the synthetic brief.'])];
  const result = spawnSync(process.execPath, args, { env, encoding: 'utf8', timeout: workerWatchdogMs });
  assert.ok(!result.error, `worker fixture ${serial}: ${result.error?.message ?? ''}\n${result.stderr}${result.stdout}`);
  return { ...result, dir, env, out, events: records(path.join(dir, 'worker-events.jsonl')), rpc: records(rpc) };
}
const truncated = result => {
  assert.equal(result.status, TRUNCATED_EXIT, result.stderr + result.stdout);
  const event = result.events.find(event => event.event === 'truncated'); assert.ok(event);
  assert.equal(event.status, 'TRUNCATED'); assert.equal(event.exit, TRUNCATED_EXIT);
  const note = result.events.find(event => event.kind === 'risk'); assert.ok(note?.wake);
  assert.ok(note.text.includes('Reply tail: ')); assert.doesNotMatch(note.text, /\[object Object\]/);
  assert.match(note.text, /Continue: .*turn.*--thread.*guard-thread/);
  assert.equal(result.rpc.filter(rpc => rpc.method === 'turn/start').length, 1, 'no automatic continuation');
  return event;
};
try {
  for (const field of ['finish_reason', 'stopReason']) {
    const result = run({ terminal: { [field]: 'max_tokens' } });
    assert.match(truncated(result).reason, /output limit/);
    assert.equal(fs.readFileSync(result.out, 'utf8').trim(), final);
  }
  console.log('PASS transport stop reasons produce TRUNCATED exit 11, preserve output, wake owner, and never auto-continue');

  const missing = run({ omitCompletion: true, disconnect: true,
    // A dropped stream does not make the still-running turn idle for redaction.
    listData: [{ id: 'guard-thread', status: { type: 'active' } }], messages: [{ method: 'item/agentMessage/delta',
    params: { threadId: 'guard-thread', turnId: 'guard-turn', itemId: 'final-item', delta: 'The controller is' } }] });
  const missingEvent = truncated(missing); assert.match(missingEvent.reason, /without turn-completed/);
  assert.equal(missingEvent.mayRun, true); assert.equal(fs.readFileSync(missing.out, 'utf8').trim(), 'The controller is');
  assert.equal(resolveTurnState({ account: 'fixture', thread: 'guard-thread', rows: missing.events,
    result: { thread: { turns: [{ id: missingEvent.turn, status: 'inProgress' }] } }, alive: () => false }).turn.status, 'inProgress');
  console.log('PASS disconnected stream without final item or completion event preserves partial text and uncertain live state');

  const earlyComplete = run({ terminal: { items: [] }, messages: [{ method: 'item/agentMessage/delta',
    params: { threadId: 'guard-thread', turnId: 'guard-turn', itemId: 'final-item', delta: 'The controller is' } }] });
  assert.match(truncated(earlyComplete).reason, /no completed final agent item/);
  assert.equal(fs.readFileSync(earlyComplete.out, 'utf8').trim(), 'The controller is');
  console.log('PASS completed frame with an unfinished final item preserves the streamed fragment');

  const lostEvent = run({ omitCompletion: true, status: 'completed' });
  assert.equal(lostEvent.status, 0, lostEvent.stderr + lostEvent.stdout);
  assert.equal(lostEvent.events.some(event => event.event === 'truncated'), false);
  assert.equal(lostEvent.rpc.filter(rpc => rpc.method === 'turn/start').length, 1);
  console.log('PASS confirmed complete final from periodic read succeeds when the completion event was omitted');
  const limitedItem = { ...item(), finish_reason: 'length' };
  const historicalLimit = run({ status: 'completed', historyItems: [[limitedItem]] }, { wait: true });
  assert.equal(historicalLimit.status, TRUNCATED_EXIT, historicalLimit.stderr + historicalLimit.stdout);
  assert.match(historicalLimit.events.find(event => event.event === 'truncated').reason, /output limit/);
  assert.equal(historicalLimit.rpc.some(rpc => rpc.method === 'turn/start'), false);
  const periodicLimit = run({ omitCompletion: true, status: 'completed', messages: [], historyItems: [[limitedItem]] });
  assert.match(truncated(periodicLimit).reason, /output limit/);
  const seededLimit = completionEvidence([limitedItem]);
  assert.equal(seededLimit.snapshot().limit, true);
  assert.equal(classifyCompletion({ turn: { ...completed, items: [] }, evidence: seededLimit.snapshot(),
    final, live: true, completedEvent: false }).status, 'TRUNCATED');
  assert.equal(classifyCompletion({ turn: { ...completed, status: 'failed', items: [limitedItem] }, final }).status, 'TRUNCATED',
    'recorded item limits must pass the failed-turn status filter');
  assert.equal(classifyCompletion({ turn: { ...completed, status: 'interrupted', items: [limitedItem] }, final }), null);
  for (const result of [historicalLimit, periodicLimit]) assert.equal(fs.readFileSync(result.out, 'utf8').trim(), final);
  console.log('PASS historical, confirmed periodic, seeded-evidence and failed-turn reads retain recorded item output limits');

  const commentary = run({ messages: [{ method: 'item/completed', params: { threadId: 'guard-thread', turnId: 'guard-turn', item: item('The controller is', 'commentary') } }],
    terminal: { items: [item('The controller is', 'commentary')] } });
  assert.equal(commentary.status, 0, commentary.stderr + commentary.stdout);
  assert.equal(commentary.events.find(event => event.event === 'observed').status, 'uncertain');
  assert.ok(commentary.events.some(event => event.kind === 'info' && !event.wake && /completion uncertain/.test(event.text)));
  assert.equal(commentary.events.some(event => event.event === 'truncated'), false);
  assert.equal(resolveTurnState({ account: 'fixture', thread: 'guard-thread', rows: commentary.events,
    result: { thread: { turns: [completed] } }, alive: () => false }).turn.status, 'uncertain');
  const summaryCommentary = run({ messages: [{ method: 'item/completed', params: {
    threadId: 'guard-thread', turnId: 'guard-turn', item: item('Complete reply.', 'commentary') } }], terminal: { items: [] } });
  assert.equal(summaryCommentary.status, 0, summaryCommentary.stderr + summaryCommentary.stdout);
  assert.equal(summaryCommentary.events.find(event => event.event === 'observed').status, 'uncertain');
  const uncertainWait = run({ status: 'uncertain', historyItems: [[item('Complete commentary reply.', 'commentary')]] }, { wait: true });
  assert.equal(uncertainWait.status, 0, uncertainWait.stderr + uncertainWait.stdout);
  assert.equal(uncertainWait.events.find(event => event.event === 'observed').status, 'uncertain');
  assert.equal(uncertainWait.rpc.some(rpc => rpc.method === 'turn/start'), false);
  console.log('PASS commentary phase alone reports uncertain with an info note and normal exit');

  for (const holder of ['worker-holder', 'codex:guard-thread']) {
    const result = run({}, { lease: holder });
    assert.deepEqual(truncated(result).leases.map(lease => lease.id), ['devbox-cn-light-1']);
    assert.equal(fs.existsSync(path.join(result.dir, 'locks/devbox-cn-light-1.d/info')), true);
  }
  const unrelated = run({}, { lease: 'another-task' });
  // Task labels are also bound in this fixture; verify unrelated holder through the pure lease reader.
  assert.equal(completionLeases({ shared: unrelated.dir, by: 'worker-holder', thread: 'other-thread' }).held.length, 0);
  console.log('PASS worker --by and thread identities detect held leases without returning or modifying resources');

  const normal = run(); assert.equal(normal.status, 0, normal.stderr + normal.stdout);
  assert.equal(normal.events.at(-1).event, 'finished'); assert.equal(normal.events.some(event => event.kind === 'risk'), false);
  const missingArtifact = run({}, { report: 'separate' });
  assert.equal(missingArtifact.events.at(-1).event, 'incomplete-report');
  assert.equal(missingArtifact.events.at(-1).reportStatus, 'INCOMPLETE-REPORT');
  assert.match(missingArtifact.stderr, /INCOMPLETE-REPORT: report artifact missing/);
  assert.ok(missingArtifact.events.at(-1).dispositionId);
  const malformed = run({}, { report: 'final' });
  assert.equal(malformed.events.at(-1).event, 'incomplete-report');
  assert.match(malformed.events.at(-1).reason, /expected DONE or BLOCKED/);
  const staleReport = run({}, { report: 'separate', staleReport: 'DONE\n\n## Summary\n\nValid report from a prior attempt.' });
  assert.equal(staleReport.events.at(-1).event, 'incomplete-report');
  assert.match(staleReport.stderr, /report predates this attempt/);
  for (const [status, event] of [['DONE', 'finished'], ['BLOCKED', 'needs-user']]) {
    const summary = `${status}\n\n## Summary\n\nConfirmed synthetic report schema.`;
    const result = run({ final: summary, messages: [], terminal: { items: [item(summary)] } }, { report: 'final' });
    assert.equal(result.events.at(-1).event, event, result.stderr + result.stdout);
    assert.equal(result.events.at(-1).reportStatus, status);
    assert.equal(result.events.at(-1).reportSince, DAYTIME);
  }
  const blocked = 'BLOCKED\n\nWORKER-RESULT: blocked-environment';
  const blockedWithoutArtifact = run({ final: blocked, messages: [], terminal: { items: [item(blocked)] } }, { report: 'separate' });
  assert.equal(blockedWithoutArtifact.events.at(-1).event, 'needs-user', 'an environment blocker is not a report quality failure');
  assert.equal(blockedWithoutArtifact.events.at(-1).reportProblem, 'report artifact missing');
  console.log('PASS completion verifies artifact schema and freshness, and read-only reports use the final output schema');
  const legacy = run({ messages: [], terminal: { items: [{ type: 'agentMessage', text: final }] } });
  assert.equal(legacy.status, 0, legacy.stderr + legacy.stdout);
  const reattach = run({ status: 'completed' }, { wait: true }); assert.equal(reattach.status, 0, reattach.stderr + reattach.stdout);
  const emptyHistory = run({ status: 'completed', historyItems: [[]] }, { wait: true });
  assert.equal(emptyHistory.status, 0, emptyHistory.stderr + emptyHistory.stdout);
  const recoveredCommentary = run({ status: 'completed', historyItems: [[], [item('The controller is', 'commentary')]] }, { wait: true });
  assert.equal(recoveredCommentary.status, 0, recoveredCommentary.stderr + recoveredCommentary.stdout);
  assert.equal(recoveredCommentary.events.find(event => event.event === 'observed').status, 'uncertain');
  const failed = run({ failure: 'synthetic provider failure', messages: [] }); assert.equal(failed.status, 1);
  assert.equal(failed.events.some(event => event.event === 'truncated'), false);
  const reportingProbe = path.join(tmp, 'reporting-probe.json');
  const reportingWindow = run({ status: 'completed', historyItems: [[], [item()]], reportingProbe }, { wait: true });
  assert.equal(reportingWindow.status, 0, reportingWindow.stderr + reportingWindow.stdout);
  const probe = JSON.parse(fs.readFileSync(reportingProbe, 'utf8'));
  assert.equal(probe.row.reporting, true); assert.equal(probe.row.status, 'completed');
  assert.equal(probe.result.status, 'idle'); assert.equal(probe.refreshes, 0);
  assert.equal(reportingWindow.events.some(event => event.alertId?.startsWith('quota-refresh-failure:')), false);
  console.log('PASS report publishes lifecycle state before historical readback awaits; reporting window emits no quota notice');
  console.log('PASS normal completion, legacy final items, completed wait reattachment, and provider failures retain existing paths');

  const salad = Array.from({ length: 12 }, () =>
    'zblЖ响qtr skл仿nк tвq夕pж zbд罫n uvчk闰w rжa眷ф xнp祺v').join('\n');
  const goodReports = [
    'Updated the sampler. It now preserves a list of processes when the probe times out.\n'
      + '- Run the resource scenarios with `node scripts/test/resource-scenarios.mjs`.\n',
    '已修复资源采样。进程探测超时后仍会记录 CPU 占用最高的进程，相关场景测试全部通过。\n',
    '已更新Devbox回收规则，保留包含本地改动的工作树。回归测试覆盖了PMC和Git操作。\n'
      + '运行命令：`node scripts/devbox-run.mjs`，详情见 [报告](/tmp/report.md)。\n',
  ];
  const terseLines = ['已修复devbox9的GC问题 原因是symlink检查过严', '新增GC回执 每行显示slot和12位treeId'];
  const numbered = Array.from({ length: 24 }, (_, index) => `${index + 1}. ${terseLines[index % 2]}`).join('\n');
  const bullets = Array.from({ length: 15 }, (_, index) => `- ${terseLines[index % 2]}`).join('\n');
  for (const prose of [numbered, bullets, `## 结果：\n${salad}`]) {
    assert.ok(prose.length >= 400);
    assert.equal(isIncoherentFinal(prose), false);
  }
  const mixed = run({ status: 'completed', historyItems: [[item(numbered)]] }, { wait: true });
  assert.equal(mixed.status, 0, mixed.stderr);
  assert.equal(fs.readFileSync(mixed.out, 'utf8'), numbered + '\n');
  assert.equal(isIncoherentFinal(salad), true);
  for (const prose of goodReports) assert.equal(isIncoherentFinal(prose.repeat(10)), false);
  assert.equal(isIncoherentFinal('Fixed this report.\n```text\n' + salad + '\n```'), false);
  const brokenConfig = { status: 'completed', historyItems: [[item(salad)]] };
  const broken = run(brokenConfig, { wait: true, previousFinal: 'DONE previous turn', queued: true, lease: 'worker-holder' });
  assert.equal(broken.status, 1, broken.stdout + broken.stderr);
  const badEvent = broken.events.at(-1);
  assert.deepEqual([badEvent.event, badEvent.status, badEvent.reason, badEvent.mayRun], ['failed', 'failed', 'incoherent-final', false]);
  assert.equal(badEvent.outFile, path.join(fs.realpathSync(broken.dir), 'last.incoherent.md'));
  assert.equal(fs.readFileSync(badEvent.outFile, 'utf8'), salad + '\n');
  assert.equal(fs.statSync(badEvent.outFile).mode & 0o777, 0o600);
  assert.equal(fs.readFileSync(broken.out, 'utf8'), `incoherent-final. Quarantined final: ${badEvent.outFile}\n`);
  assert.deepEqual(badEvent.leases.map(lease => lease.id), ['devbox-cn-light-1']);
  assert.match(badEvent.finalLine, /Held leases: devbox-cn-light-1/);
  const queue = JSON.parse(fs.readFileSync(path.join(broken.dir, 'account/queue-status.json'), 'utf8'));
  assert.equal(queue['guard-thread'].state, 'ready');
  assert.doesNotMatch(broken.stdout, /zblЖ/);
  assert.match(eventLine(badEvent), /incoherent-final/);
  assert.match(hookEventLine(badEvent), /incoherent-final/);
  const readback = resolveTurnState({ account: 'fixture', thread: 'guard-thread', rows: broken.events,
    result: { thread: { turns: [completed] } }, alive: () => false }).turn;
  assert.equal(readback.reason, 'incoherent-final');
  assert.equal(readback.quarantinePath, badEvent.outFile);
  for (const options of [{ noOut: true }, { quarantineCollision: true, previousFinal: 'DONE previous turn' }]) {
    const result = run(brokenConfig, { wait: true, ...options });
    assert.equal(result.status, 1, result.stderr);
    const { outFile } = result.events.at(-1);
    assert.ok(outFile.startsWith(path.join(fs.realpathSync(result.dir), 'account/incoherent-final-')));
    assert.equal(fs.readFileSync(outFile, 'utf8'), salad + '\n');
    assert.equal(fs.statSync(outFile).mode & 0o777, 0o600);
    if (!options.noOut) assert.match(fs.readFileSync(result.out, 'utf8'), /incoherent-final/);
  }
  console.log('PASS incoherent completed output is quarantined and surfaced through inbox, hook and turn status');

  const sixHours = 6 * 3600000;
  const stats = { thread: 'aged', turn: 'current', t: 100 };
  assert.equal(retirementHint(stats, 100 + sixHours - 1), null);
  assert.match(retirementHint(stats, 100 + sixHours), /6.0h.*consider retiring this thread/);
  const rules = process.env.RULES_SHARED;
  process.env.RULES_SHARED = tmp;
  try {
    saveLaunch('fixture', 'aged', {}, undefined, { turn: 'first' });
    const t = Date.now();
    for (let i = 0; i < 14; i++) assert.equal(recordRetirementEvidence('fixture', 'aged', 'first', 'steer', t), null);
    assert.match(recordRetirementEvidence('fixture', 'aged', 'first', 'steer', t), /15 steers.*consider retiring this thread/);
    recordRetirementEvidence('fixture', 'aged', 'first', 'ended', t + sixHours / 2);
    assert.match(recordRetirementEvidence('fixture', 'aged', 'first', 'ended', t + sixHours * 2), /3.0h/);
    saveLaunch('fixture', 'aged', {}, undefined, { turn: 'second', t: t + sixHours });
    assert.match(recordRetirementEvidence('fixture', 'aged', 'second', 'ended', t + sixHours * 1.5), /6.0h.*15 steers/);
  } finally {
    if (rules === undefined) delete process.env.RULES_SHARED;
    else process.env.RULES_SHARED = rules;
  }
  console.log('PASS soft retirement hint tracks six hours and fifteen accepted steers across turns');

  const evidence = completionEvidence(); evidence.observe(messages[0]);
  assert.equal(classifyCompletion({ turn: completed, evidence: evidence.snapshot(), final }), null);
  assert.equal(classifyCompletion({ turn: completed, evidence: evidence.snapshot(), final, live: true, completedEvent: false }), null);
  assert.ok(classifyCompletion({ turn: completed, evidence: evidence.snapshot(), final, live: true, completedEvent: false, unconfirmed: true }));
  const recovered = run({ messages: [{ method: 'error', params: { threadId: 'guard-thread', turnId: 'guard-turn',
    error: { message: 'retriable stream disconnect', willRetry: true } } }, ...messages] });
  assert.equal(recovered.status, 0, recovered.stderr + recovered.stdout);
  const limited = completionEvidence();
  limited.observe({ method: 'response/metadata', params: { finish_reason: 'length' } });
  limited.observe(messages[0]);
  assert.ok(classifyCompletion({ turn: completed, evidence: limited.snapshot(), final }),
    'later item completion cannot erase an observed output-limit stop');
  assert.equal(classifyCompletion({ turn: { ...completed, items: [] } }), null,
    'an empty historical completed view supplies no truncation evidence');
  assert.ok(classifyCompletion({ turn: { ...completed, items: [] }, live: true }),
    'a live completed turn must supply a completed final item');
  assert.ok(classifyCompletion({ turn: { ...completed, items: [] }, leases: [{ id: 'held' }] }));
  assert.ok(classifyCompletion({ turn: { ...completed, status: 'failed', stop_reason: 'length' }, final }));
  assert.equal(classifyCompletion({ turn: { ...completed, items: [item(), item('Complete reply.', 'commentary')] }, final }).status, 'uncertain');
  assert.equal(classifyCompletion({ turn: { ...completed, items: [item('Done.\nWORKER-END', 'commentary')] },
    final: 'Done.\nWORKER-END', requiredMarker: 'WORKER-END' }), null);
  evidence.observe({ method: 'item/agentMessage/delta', params: { itemId: 'next-final', delta: 'cut off' } });
  assert.ok(classifyCompletion({ turn: completed, evidence: evidence.snapshot(), final }));
  assert.match(classifyCompletion({ turn: completed, final, requiredMarker: 'WORKER-END' }).reasons.join(';'), /marker/);
  assert.equal(classifyCompletion({ turn: completed, final: final + '\nWORKER-END', requiredMarker: 'WORKER-END' }), null);
  const event = earlyComplete.events.find(event => event.event === 'truncated');
  const printed = eventLine({ ...earlyComplete.events.find(event => event.alertId?.startsWith('truncated:')),
    text: 'delivery skipped finished' });
  assert.match(printed, /^\[truncated\]/); assert.ok(printed.includes('delivery skipped finished'));
  assert.match(eventLine(event), /^\[truncated\]/);
  assert.match(hookEventLine(event), /^\[truncated\]/);
  const continuationText = 'Continue: node /tmp/delivery/codex-worker.mjs --out /tmp/finished-review.out --log /tmp/delivery-review.log turn --thread unfinished-worker';
  assert.ok(eventLine({ ...earlyComplete.events.find(event => event.alertId?.startsWith('truncated:')), text: continuationText }).includes(continuationText));
  assert.equal(terminalWorker(event), true);
  assert.equal(classifyCompletion({ turn: { ...completed, status: 'TRUNCATED', reason: event.reason }, final }).status, 'TRUNCATED');
  assert.equal(resolveTurnState({ account: 'fixture', thread: 'guard-thread', rows: earlyComplete.events,
    result: { thread: { turns: [{ ...completed, id: event.turn }] } }, alive: () => false }).turn.status, 'TRUNCATED');
  const display = spawnSync(process.execPath, [path.join(scripts, 'quota.mjs'), '--running', '--json'], {
    env: earlyComplete.env, encoding: 'utf8', timeout: 5000 });
  assert.equal(display.status, 0, display.stderr);
  assert.equal(JSON.parse(display.stdout).truncated[0].status, 'TRUNCATED');
  const priorShared = process.env.RULES_SHARED; process.env.RULES_SHARED = earlyComplete.dir;
  assert.ok(readEventHistory().some(row => row.status === 'TRUNCATED'));
  if (priorShared === undefined) delete process.env.RULES_SHARED; else process.env.RULES_SHARED = priorShared;
  console.log('PASS marker checking stays opt-in; local TRUNCATED overrides hub completed and appears in quota/history');
  {
    // VAK W1090: a refused later turn (new runId) must not shadow the older run's newer finish, or retire never matches.
    const base = { owner, account: 'ttadk', thread: 'w1090-thread', name: 'W1090', settled: true, mayRun: false };
    const rows = [
      { ...base, id: 'a1', seq: 1, runId: 'run-old', event: 'running', turn: 't1', mayRun: true, settled: false },
      { ...base, id: 'b1', seq: 2, runId: 'run-refused', event: 'running' },
      { ...base, id: 'b2', seq: 3, runId: 'run-refused', event: 'needs-user', reason: 'large-thread guard' },
      { ...base, id: 'a2', seq: 4, runId: 'run-old', event: 'finished', turn: 't1', status: 'completed' },
    ];
    const [row] = trackedWorkers(rows, owner);
    assert.equal(row.id, 'a2');
    console.log('PASS retire tracks the newest row when a refused turn opened a later run');
  }
  console.log('all pass');
} finally { fs.rmSync(tmp, { recursive: true, force: true }); }
