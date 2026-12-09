import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isNightMode } from '../lib/night-mode.mjs';
import { evaluate, defaults } from '../lib/tool-guard-rules.mjs';
import { sharedCliEnv, kitSuitePreamble } from '../lib/worker-launch.mjs';
import { suiteRegistry } from '../lib/suite-registry.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url)).replace(/\/$/, '');
const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kit-guard-'))), home = path.join(temp, 'home'), shared = path.join(home, '_shared');
const cli = path.join(root, 'scripts/hooks/tool-guard.mjs'), shims = path.join(root, 'scripts/hooks/shims');
const fakeClock = path.join(temp, 'day-clock.mjs');
fs.writeFileSync(fakeClock, `const real = Date.now; const offset = Date.parse('2026-12-09T17:00:00Z') - real(); Date.now = () => real() + offset;`);
const env = { NODE_OPTIONS: `--import=${fakeClock}`, PATH: process.env.PATH, TMPDIR: temp, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', HOME: home, RULES_SHARED: shared, ORCHESTRATOR_PROJECT: 'vak', CODEX_WORKER_THREAD: '' };
const config = { ...defaults, H2: true };
const input = { tool: 'Bash', host: 'Bytedances-Mac-mini-main.local', cwd: root, background: false };
const bash = (cmd, action, rule, extra = {}, cfg = config) => {
  const r = evaluate({ ...input, command: cmd, ...extra }, cfg);
  assert.equal(r.action, action, cmd); assert.equal(r.rule, rule, cmd);
  if (action === 'block') { assert.equal(r.message.split('\n').length, 3); assert.match(r.message, /tell the rules owner\)$/); }
};
const call = (args, body, extra = {}) => spawnSync(process.execPath, [cli, ...args], { input: typeof body === 'string' ? body : JSON.stringify(body), env, encoding: 'utf8', ...extra });
const event = (command, changes) => ({ session_id: 'test-orch', hook_event_name: 'PreToolUse', cwd: root, tool_name: 'Bash', tool_input: { command }, ...changes });
const git = (cwd, ...args) => { const r = spawnSync('git', ['-C', cwd, ...args], { env, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
try {
  assert.equal(defaults.H2, false, 'H2 stays off until owner enables it');
  const registered = suiteRegistry(root).find(suite => suite.name === 'tool-guard-scenarios.mjs');
  assert.ok(registered, 'tool guard scenarios are in the shared suite registry');
  assert.ok(registered.args.includes('--import'), 'shared direct-suite hint preload is retained');
  assert.match(kitSuitePreamble, /KIT_LOCAL_SUITE=1.*at most two concurrently per worker.*shared suite admission/);
  fs.mkdirSync(shared, { recursive: true });
  const suites = 'node scripts/test/a.mjs && node scripts/test/b.mjs';
  bash(suites, 'block', 'H1'); bash('node --test scripts/test/*.mjs', 'block', 'H1');
  bash('node --test scripts/test', 'block', 'H1'); bash('find scripts/test -name "*.mjs" -exec node {} \\;', 'block', 'H1');
  bash('for f in scripts/test/*.mjs; do node "$f"; done', 'block', 'H1');
  bash('for n in a b; do node "scripts/test/$n.mjs"; done', 'block', 'H1');
  bash('for n in a b; do echo "scripts/test/$n.mjs"; done', 'allow');
  bash('for n in 1 2; do node scripts/res/test/run.mjs; done', 'block', 'H1');
  bash('node scripts/test/a.mjs', 'hint', 'H1'); bash('node scripts/res/test/run.mjs', 'hint', 'H1');
  bash('node scripts/test/run-all.mjs --files a.mjs,b.mjs', 'allow');
  bash('KIT_LOCAL_SUITE=1 ' + suites, 'allow'); bash('KIT_LOCAL_SUITE=1 ' + suites + ' && ' + suites, 'block', 'H1');
  bash('KIT_LOCAL_SUITE=1 node --test scripts/test/*.mjs', 'block', 'H1');
  const other = path.join(temp, 'project-orchestrator'); fs.mkdirSync(path.join(other, 'scripts/test'), { recursive: true }); git(other, 'init', '-q');
  bash(suites, 'allow', undefined, { cwd: other }); bash(suites, 'allow', undefined, { host: 'mini2' });
  bash(`cd '${root}' && ${suites}`, 'block', 'H1', { cwd: other });
  bash('git push origin main', 'block', 'H2'); bash('git push -u origin HEAD:refs/heads/master', 'block', 'H2');
  bash(`git -C '${root}' push origin main`, 'block', 'H2', { cwd: other });
  for (const c of ['git push origin topic','git push upstream main','git push origin main:topic','git push -n origin main','git push origin refs/tags/main','git push origin tag main']) bash(c, 'allow');
  bash('git push origin main', 'allow', undefined, { cwd: other }); bash('git push origin main', 'allow', undefined, { env: { KIT_LAND: '1' } });
  for (const c of ['pkill -f sample','/usr/bin/killall worker','false || pkill sample','kill -9 "$(pgrep worker)"','pgrep test | xargs -n 1 kill -TERM', 'kill -9 -1','(pkill target)', 'printf "%s" "$(pkill test)"','bash -c "pkill worker"']) bash(c, 'block', 'H3');
  for (const c of ['echo "never pkill"', 'rg "killall|pkill" f','pgrep -fl worker','kill 123','kill -9 11',"echo '$(pkill x)'",'pgrep foo | xargs echo kill',"cat <<'EOF'\nkill $(pgrep x)\npkill worker\nEOF\ntrue",'cat x # pkill worker','git status >pkill']) bash(c, 'allow');
  bash('cat <<EOF\npkill example\nEOF\nkillall worker', 'block', 'H3');
  bash('node /kit/scripts/codex-worker.mjs --account trae watch', 'block', 'H5');
  for (const c of ['nohup codex-worker watch','(codex-worker watch) &','codex-worker watch & wait','{ codex-worker watch; } &','codex-worker watch && true &']) bash(c, 'block', 'H5', { background: true });
  bash('codex-worker watch', 'allow', undefined, { background: true }); bash('codex-worker note "watch"', 'allow');
  for (const c of ['claude --bg','claude --bg --permission-mode bypassPermissions','claude --bg --remote-control', `node scripts/launch-claude-worker.mjs '{}' claude --bg prompt`]) bash(c, 'block', 'H5');
  for (const c of ['claude','claude --help','claude mcp add --bg','claude plugin list','claude --bg --remote-control --permission-mode=bypassPermissions prompt','node scripts/launch-claude-worker.mjs --stop session']) bash(c, 'allow');
  for (const [rule, cmd] of Object.entries({ H1: suites, H2: 'git push origin main', H3: 'pkill example', H5: 'claude --bg' })) bash(cmd, 'allow', undefined, {}, { ...config, [rule]: false });
  assert.equal(call([], '{broken').status, 0); assert.ok(fs.existsSync(path.join(shared, 'hook-errors.log')));
  const pre = call([], event('killall fixture')); assert.equal(pre.status, 2); assert.equal(pre.stdout, ''); assert.match(pre.stderr, /pgrep -f <pattern>.*ps -o pid,comm -p <pid>.*kill <pid>/); assert.doesNotMatch(pre.stderr, /pgrep -fl/);
  assert.equal(call(['--dry-run'], event('killall fixture')).status, 0);
  assert.equal(JSON.parse(fs.readFileSync(path.join(shared, 'tool-guard-stats.json'))).H3.blocks, 1);
  const questions = [{ question: 'If no response?', options: [{ label: 'One' }, { label: 'Two' }] }];
  const card = event('', { tool_name: 'AskUserQuestion', session_title: 'Video Agent Kit 主对话', tool_input: { questions }, tool_use_id: 'u-1' });
  const bun = path.join(path.dirname(process.execPath), 'bun');
  if (fs.existsSync(bun)) {
    const run = obj => spawnSync(bun, [cli], { input: JSON.stringify(obj), env, encoding: 'utf8' });
    assert.equal(run(event('pkill fixture')).status, 2);
    const bunCard = run(card);
    assert.ok(/additionalContext/.test(bunCard.stdout) || isNightMode() && bunCard.status === 2 && /Night mode/.test(bunCard.stderr));
  }
  const lint = call([], card); assert.equal(lint.status, 0); const out = JSON.parse(lint.stdout).hookSpecificOutput;
  assert.match(out.additionalContext, /中文.*推荐.*时间/); assert.equal(out.permissionDecision, undefined);
  assert.equal(call([], { ...card, agent_id: 'sub' }).stdout, '');
  bash('pgrep worker | xargs -I {} kill {}', 'block', 'H3');
  const hold = evaluate({ tool: 'AskUserQuestion', sessionKind: 'orchestrator', questions: [{ question: '是否允许？不回复的话，我就一直等你，不动手机。', options: [{ label: '保持（推荐）' }] }] });
  assert.equal(hold.action, 'allow');
  questions[0] = { question: '不回复则 12:30 开始运行，可以吗？', options: [{ label: '进行（推荐）' }, { label: '暂缓' }] };
  assert.equal(call([], card).stdout, '');
  fs.writeFileSync(path.join(shared, 'project-aliases.json'), JSON.stringify({ 'vesdk-mainline': 'webview-followup' }));
  const post = { ...card, hook_event_name: 'PostToolUse', tool_response: { answers: { [questions[0].question]: '暂缓' } } };
  const record = (id, project) => { const child = execFile(process.execPath, [cli], { env: { ...env, ORCHESTRATOR_PROJECT: project } }); child.stdin.end(JSON.stringify({ ...post, tool_use_id: id })); return new Promise((resolve, reject) => child.on('exit', code => code === 0 ? resolve() : reject(Error('card hook failed')))); };
  await Promise.all(['vak','vak','lynx','webview'].map((p,i) => record('u-' + Math.max(1,i), p)));
  const rows = fs.readFileSync(path.join(shared, 'board/cards.ndjson'), 'utf8').trim().split('\n').map(JSON.parse);
  // Same tool use has one pair even when two processes race.
  assert.equal(new Set(rows.map(r => r.toolUseId)).size, 3); assert.equal(rows.length, 6);
  assert.ok(rows.some(r => r.project === 'webview-followup')); assert.ok(rows.every(r => r.id.startsWith('C-')));
  await record('vak-only', 'vak'); await record('lynx-only', 'lynx');
  assert.match(fs.readFileSync(path.join(shared, 'board/cards.ndjson'), 'utf8'), /"project":"video-agent"/);
  assert.match(fs.readFileSync(path.join(shared, 'board/cards.ndjson'), 'utf8'), /"project":"lynx-view"/);
  assert.equal(call(['--native'], event('pkill fixture')).stdout, '');
  const cfgFile = path.join(shared, 'tool-guard.json'); fs.writeFileSync(cfgFile, JSON.stringify({ H2: true, nativeHooks: true }));
  assert.equal(JSON.parse(call(['--native'], event('pkill fixture')).stdout).hookSpecificOutput.permissionDecision, 'deny');
  assert.equal(call(['--pre-push','origin'], 'HEAD 00 refs/heads/master 11\n').status, 2);
  assert.equal(call(['--pre-push','origin'], 'HEAD 00 refs/heads/topic 11\n').status, 0);
  const stub = path.join(temp, 'bin'); fs.mkdirSync(stub);
  for (const name of ['pkill','killall']) {
    fs.writeFileSync(path.join(stub, name), '#!/bin/sh\nexit 42\n', { mode: 0o755 });
    const shimEnv = { ...env, PATH: [shims, stub, process.env.PATH].join(':') };
    assert.equal(spawnSync(name, ['fixture'], { env: shimEnv }).status, 126);
    assert.equal(spawnSync(name, ['fixture'], { env: { ...shimEnv, KIT_ALLOW_PATTERN_KILL: 'fixture-child-cleanup' } }).status, 42);
  }
  assert.ok(sharedCliEnv.PATH.startsWith(shims + ':'));
  for (const shell of ['/bin/bash','/bin/zsh'].filter(f => fs.existsSync(f))) {
    const child = spawnSync(shell, ['-c','command -v pkill'], { env: { ...env, ...sharedCliEnv }, encoding: 'utf8' });
    assert.equal(child.stdout.trim(), path.join(shims,'pkill'));
  }
  assert.ok(JSON.parse(fs.readFileSync(path.join(shared, 'tool-guard-stats.json'))).H3.exceptions.every(e => e.reason === 'fixture-child-cleanup'));
  fs.writeFileSync(cfgFile, '{bad'); assert.equal(call([], event('killall fixture')).status, 0);
  // Installer runs against a scratch repo/home only, never our checkout's hooks.
  for (const f of ['scripts/hooks/install-tool-guard.mjs','scripts/lib/shared-file.mjs','scripts/lib/process-identity.mjs','templates/tool-guard-hooks.json']) {
    fs.mkdirSync(path.dirname(path.join(other, f)), { recursive: true }); fs.copyFileSync(path.join(root, f), path.join(other, f));
  }
  const install = (...args) => spawnSync(process.execPath, [path.join(other, 'scripts/hooks/install-tool-guard.mjs'), ...args], { env, encoding: 'utf8' });
  const sf = path.join(home, '.claude/settings.json'); fs.mkdirSync(path.dirname(sf), { recursive: true });
  const existing = { permissions: { allow: ['Read'] }, hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'other' }] }] } };
  fs.writeFileSync(sf, JSON.stringify(existing));
  git(other, 'config', '--local', 'core.hooksPath', path.join(temp, 'unrelated-hooks'));
  assert.equal(install().status, 1); assert.deepEqual(JSON.parse(fs.readFileSync(sf)), existing);
  git(other, 'config', '--local', '--unset', 'core.hooksPath');
  const hook = path.join(other,'.git/hooks/pre-push'); fs.writeFileSync(hook, 'existing');
  assert.equal(install().status, 1); assert.deepEqual(JSON.parse(fs.readFileSync(sf)), existing); fs.unlinkSync(hook);
  const installed = install(); assert.equal(installed.status, 0, installed.stderr); const once = fs.readFileSync(sf,'utf8'); assert.equal(install().status, 0); assert.equal(fs.readFileSync(sf,'utf8'), once);
  assert.ok(fs.existsSync(hook)); assert.equal(fs.readdirSync(path.dirname(sf)).filter(n => n.includes('before-tool-guard')).length, 1);
  assert.equal(install('--uninstall').status, 0); assert.deepEqual(JSON.parse(fs.readFileSync(sf)), existing); assert.equal(fs.existsSync(hook), false);
  assert.equal(install('--uninstall').status, 0);
  console.log('PASS H1–H5, no-op replay, native/shim/git adapters, concurrent cards and reversible scratch install');
} finally { fs.rmSync(temp, { recursive: true, force: true }); }
