import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
// SessionStart is the only hook that can export ORCHESTRATOR_OWNER. Force each slow order that used to lose it.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { publicKitPath } from '../lib/is-main.mjs';
import { rgThreadLimitLine } from '../lib/hook-search-limit.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owner-bridge-'));
const hook = fileURLToPath(new URL('../worker-inbox-hook.mjs', import.meta.url));
const owner = '9850afbb-abcd-4aaa-8bbb-000000000001', version = '2030-01-01.1';

// Each case replaces fs/promises calls in the hook process only; `shared` is that case's state directory.
async function sessionStart(name, { preload = '', deadlineMs = 10_000, orchestrator = true, prepare = () => {}, cwd, env = {} } = {}) {
  const shared = path.join(root, name), bridge = path.join(shared, 'session-env.sh'), shim = path.join(shared, 'shim.mjs');
  fs.mkdirSync(shared);
  const history = JSON.stringify({ [owner]: { title: orchestrator ? 'Fixture 主对话' : 'Fixture', orchestrator, version }, __versions: { [version]: ['- Rule.'] } });
  fs.writeFileSync(path.join(shared, 'rules-seen.json'), history);
  fs.writeFileSync(path.join(shared, 'digest.md'), `# Global Rules\nversion: ${version}\n\n## Orchestrator Rules\n- Rule.\n\n## Worker Rules\n- Rule.\n`);
  fs.writeFileSync(path.join(shared, 'worker-events.jsonl'), '');
  fs.writeFileSync(shim, `import fs from 'node:fs/promises'; import path from 'node:path';
const shared = ${JSON.stringify(shared)}, history = path.join(shared, 'rules-seen.json'), events = path.join(shared, 'worker-events.jsonl');
const open = fs.open, wait = ms => new Promise(resolve => setTimeout(resolve, ms)), never = () => new Promise(() => {});
${preload}`);
  prepare(shared);
  const child = spawn(process.execPath, ['--import', shim, hook], { stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, HOME: shared, RULES_SHARED: shared, RULES_DIGEST: path.join(shared, 'digest.md'), CLAUDE_ENV_FILE: bridge,
      CLAUDE_CONFIG_DIR: path.join(shared, '.claude'), CLAUDE_JOB_DIR: '', CODEX_WORKER_THREAD: '', ORCHESTRATOR_OWNER: '', HOOK_DEADLINE_MS: String(deadlineMs), KIT_WORKER_CLAUDE: '', ...env } });
  child.stdout.resume(); child.stderr.resume();
  const closed = once(child, 'close');
  child.stdin.end(JSON.stringify({ session_id: owner, hook_event_name: 'SessionStart', source: 'resume', cwd }));
  assert.deepEqual(await closed, [0, null], name);
  return fs.existsSync(bridge) ? fs.readFileSync(bridge, 'utf8') : null;
}
const config = publicKitPath(fileURLToPath(new URL('../hooks/ripgreprc', import.meta.url)));
const limited = rgThreadLimitLine(config), exported = `\nexport ORCHESTRATOR_OWNER='${owner}'\n${limited}`;
// 250 ms is past the 80 ms Stop limit and far inside the budget of SessionStart.
const slowHistory = 'fs.open = async (file, ...args) => { if (file === history) await wait(250); return open(file, ...args); };';
const stalledHistory = 'fs.open = (file, ...args) => file === history ? never() : open(file, ...args);';

try {
  const results = await Promise.allSettled([
    sessionStart('slow-history', { preload: slowHistory })
      .then(text => assert.equal(text, exported, 'an identity check slower than 80 ms still exports the owner')),
    // Every read of the first history generation sees it replaced, as when the parallel rules hook commits.
    sessionStart('replaced-history', { preload: `let replaced = false;
fs.open = async (file, ...args) => {
  const fd = await open(file, ...args);
  if (file === history && !replaced) { replaced = true; await fs.writeFile(history + '.new', await fs.readFile(history)); await fs.rename(history + '.new', history); }
  return fd;
};` }).then(text => assert.equal(text, exported, 'a history replaced during the read is read again')),
    // The deadline ends this hook; the owner must be exported before the inbox is touched.
    sessionStart('stalled-inbox', { deadlineMs: 1500, preload: 'fs.open = (file, ...args) => file === events ? never() : open(file, ...args);' })
      .then(text => assert.equal(text, exported, 'a stalled inbox scan cannot cost the session its owner')),
    sessionStart('failed-inbox', { preload: "const stat = fs.stat; fs.stat = async (file, ...args) => { if (file === events) throw Object.assign(Error('fixture'), { code: 'EIO' }); return stat(file, ...args); };" })
      .then(text => assert.equal(text, exported, 'a failed inbox scan cannot cost the session its owner')),
    sessionStart('known-job', { deadlineMs: 1500, preload: stalledHistory, prepare: shared => {
      const job = path.join(shared, '.claude/jobs', owner.slice(0, 8), 'state.json');
      fs.mkdirSync(path.dirname(job), { recursive: true });
      fs.writeFileSync(job, JSON.stringify({ sessionId: owner, title: 'Fixture 主对话', state: 'working' }));
    } }).then(text => assert.equal(text, exported, 'a session proven by its exact job state gets its owner without the history')),
    // More time must not turn into weaker proof.
    sessionStart('unproven', { deadlineMs: 1500, preload: stalledHistory })
      .then(text => assert.equal(text, null, 'an unproven session never gets an owner')),
    sessionStart('not-orchestrator', { preload: slowHistory, orchestrator: false })
      .then(text => assert.equal(text, null, 'an ordinary session never gets an owner')),
    sessionStart('worker', { preload: slowHistory, prepare: shared => {
      const file = path.join(shared, 'worker-context/fixture', `${owner}.json`);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify({ thread: owner, account: 'fixture', owner: '11111111-abcd-4aaa-8bbb-000000000001' }));
    } }).then(text => assert.equal(text, null, 'a worker keeps the owner that launched it')),
    // A worker's real session ID is not the registered one: its folder or its launcher's marker must be enough.
    sessionStart('worker-folder', { orchestrator: false, cwd: '/Users/x/code/.claude-data/orchestrator/lynx-view/tasks/T513' })
      .then(text => assert.equal(text, limited, 'a worker in a task folder gets the rg limit and no owner')),
    sessionStart('worker-marker', { orchestrator: false, cwd: '/Users/x/code/repo', env: { KIT_WORKER_CLAUDE: '1' } })
      .then(text => assert.equal(text, limited, 'a launched worker gets the rg limit in any folder')),
    sessionStart('ordinary-folder', { orchestrator: false, cwd: '/Users/x/code/orchestrator/tasks/T1' })
      .then(text => assert.equal(text, null, 'an ordinary session keeps its own rg settings')),
  ]);
  const failures = results.filter(result => result.status === 'rejected').map(result => result.reason.message);
  assert.deepEqual(failures, [], failures.join('\n'));
  assert.equal(fs.readFileSync(fileURLToPath(new URL('../hooks/ripgreprc', import.meta.url)), 'utf8'), '--threads=4\n');
  const value = (line, existing) => {
    const env = { PATH: process.env.PATH, ...(existing !== undefined && { RIPGREP_CONFIG_PATH: existing }) };
    const shell = spawnSync('bash', ['-c', `set -eu\n${line}\nprintf %s "$RIPGREP_CONFIG_PATH"`], { env, encoding: 'utf8' });
    assert.equal(shell.status, 0, shell.stderr); return shell.stdout;
  };
  assert.equal(value(limited), config);
  assert.equal(value(rgThreadLimitLine("/it's a/path")), "/it's a/path");
  assert.equal(value(limited, '/user/rc'), '/user/rc', "the user's own config wins");
  assert.equal(value(limited, ''), '', 'an explicitly empty value wins too');
  console.log('PASS SessionStart limits rg to 4 threads for orchestrators and workers, and an existing config wins');
  console.log('PASS SessionStart exports a proven owner before slow, replaced, stalled or failed state, and never an unproven one');
} finally { fs.rmSync(root, { recursive: true, force: true }); }
