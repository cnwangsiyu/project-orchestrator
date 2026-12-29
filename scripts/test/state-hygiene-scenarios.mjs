import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'state-hygiene-')));
const root = path.join(home, 'orch'), shared = path.join(root, '_shared');
process.env.RULES_SHARED = shared; process.env.ORCH_ROOT = root; process.env.HOME = home;
const { deliverStateHygiene, hygieneMessage, keepItem, memoryEntryOwner, passedBlockerDate, scanState } = await import('../lib/state-hygiene.mjs');
const { readEvents } = await import('../lib/worker-events.mjs');

const HOUR = 3_600_000, DAY = 24 * HOUR;
// 08:00 in Los Angeles, two days into a new year: undated "12-30" has passed, and is not next December.
const now = Date.parse('2027-01-02T16:00:00Z'), iso = ago => new Date(now - ago).toISOString();
const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); return file; };
const config = {
  limits: { untouchedDays: 3, ledgerSilentDays: 3, ledgerMaxBytes: 1000, itemsPerOwner: 10, repeatDays: 7 },
  fallbackOwner: 'rules',
  owners: {
    rules: { session: 'Rules main', ledgers: ['~/data/rules/ledger.md'] },
    alpha: { session: 'Alpha main', ledgers: ['~/data/alpha/ledger.md'] },
    beta: { session: 'Beta main', ledgers: ['~/data/beta/ledger.md'] },
  },
  memory: [{ dir: '~/mem', shared: { alpha: { file: '^alpha', text: '\\bAlpha' }, beta: { file: '^beta', text: '\\bBeta' } } }],
};
const task = (id, state, ago, extra = {}) => ({ id, title: id, state, next: '', blocker: ['blocked', 'review', 'parked'].includes(state) ? 'external:vendor' : '', deps: [],
  updatedAt: iso(ago), orchestratorUpdatedAt: iso(ago), stateUpdatedAt: iso(ago), auto: { workers: [] }, ...extra });
const board = (project, tasks) => write(path.join(root, project, 'board.json'), JSON.stringify({ schemaVersion: 1, project, tasks }));
const census = { threads: [{ account: 'claude', project: 'alpha', task: 'live' }], unresolved: [{ account: 'x', project: 'alpha', task: 'unsure' }], claudeWorkers: { state: 'ok' } };
const scan = (options = {}) => scanState({ shared, root, home, now, config, census, ...options });
const codes = own => own.items.map(row => `${row.code}:${row.subject}`);
const secret = 'fixture-secret-value';
const snapshot = dir => fs.readdirSync(dir, { recursive: true }).map(String).sort().map(name => path.join(dir, name)).filter(file => fs.statSync(file).isFile())
  .map(file => [file, fs.readFileSync(file, 'utf8'), fs.statSync(file).mtimeMs]);
try {
  write(path.join(home, 'mem/MEMORY.md'), ['- [Gone](alpha-gone.md) — rule', '- [One rule here](alpha-rule.md) — queue timeout within 1 hour',
    '- [One rule here too](beta-rule.md) — see note', '- [Plain](plain.md) — see note'].join('\n'));
  write(path.join(home, 'mem/alpha-rule.md'), '---\ndescription: x\n---\nQueue timeout within 30 minutes.');
  write(path.join(home, 'mem/beta-rule.md'), '---\ndescription: x\n---\nQueue timeout within 45 minutes.');
  write(path.join(home, 'mem/plain.md'), `---\ndescription: x\n---\n**Superseded 2026-12-01:** password=${secret}`);
  write(path.join(home, 'mem/loose.md'), 'Beta one. Beta two. Beta three.');
  board('alpha', [task('live', 'running', 5 * DAY), task('dead', 'running', 2 * HOUR), task('fresh', 'running', 60_000), task('unsure', 'running', HOUR),
    task('window', 'blocked', HOUR, { blocker: 'resource:quiet window 12-30 00:45-04:00 PT' }), task('ended', 'parked', HOUR, { blocker: 'dep:finished' }),
    task('finished', 'done', 9 * DAY), task('late', 'queued', HOUR, { deadline: iso(DAY) }), task('old', 'blocked', 4 * DAY, { next: `token=${secret}` }),
    task('recent', 'blocked', 2 * DAY), task('p1', 'parked', 9 * DAY), task('p2', 'parked', 8 * DAY)]);
  board('beta', [task('b', 'done', HOUR)]);
  board('rules', []);
  const alphaLedger = write(path.join(home, 'data/alpha/ledger.md'), 'x'.repeat(1001)); fs.utimesSync(alphaLedger, new Date(now), new Date(now - 10 * DAY));
  for (const project of ['beta', 'rules']) { const file = write(path.join(home, `data/${project}/ledger.md`), 'x'); fs.utimesSync(file, new Date(now), new Date(now)); }
  write(path.join(home, 'data/alpha/board.json'), '{}');

  const before = snapshot(home), report = await scan();
  assert.deepEqual(snapshot(home), before, 'a scan writes nothing');
  assert.deepEqual(codes(report.owners.alpha), ['missing-file:alpha-gone.md', 'index-body-drift:alpha-rule.md', 'running-no-worker:dead', 'blocker-passed:ended',
    'deadline-passed:late', 'blocker-passed:window', 'untouched:old', 'ledger-silent:ledger.md', 'untouched-parked:parked-tasks', 'ledger-size:ledger.md'], 'ranked by harm and cut at ten');
  assert.equal(report.owners.alpha.waiting, 11, 'the old board copy waits for the next day');
  assert.deepEqual(codes(report.owners.beta), ['unindexed-file:unindexed-files']);
  // The clash is between two owners, and nobody clearly owns the plain note: once, to the rules owner.
  assert.deepEqual(codes(report.owners.rules), ['entry-conflict:beta-rule.md', 'superseded-entry:plain.md', 'near-title:beta-rule.md']);
  assert.deepEqual(report.unverified, ['alpha/unsure'], 'unknown worker state is not called dead');
  assert.deepEqual(codes((await scan({ census: { unresolved: null } })).owners.alpha).filter(code => code.startsWith('running')), []);
  assert.ok(!JSON.stringify(report).includes(secret), 'no text of a note or a task');

  const shareEntry = config.memory[0], mem = path.join(home, 'mem');
  write(path.join(mem, 'both.md'), '---\ndescription: Alpha and Beta\n---\nAlpha Alpha Alpha'); write(path.join(mem, 'passing.md'), 'Alpha once');
  assert.deepEqual(['both.md', 'passing.md', 'loose.md', 'alpha-x.md'].map(file => memoryEntryOwner(shareEntry, file, mem)), [null, null, 'beta', 'alpha']);
  fs.rmSync(path.join(mem, 'both.md')); fs.rmSync(path.join(mem, 'passing.md'));

  const passed = target => passedBlockerDate({ type: 'external', target }, now);
  assert.equal(passed('film window 12-30 09:15-17:15 PT'), '2026-12-30');
  assert.equal(passed('vendor reply 01-05'), null, 'still ahead');
  assert.equal(passed('vendor reply 01-02'), null, 'today has not passed');
  assert.equal(passed('worker blocked: run of 12-20 failed'), null);
  assert.equal(passed('paused since 12-20'), null);
  assert.equal(passed('window 10:05-11:00, build 48.3-10'), null);
  assert.equal(passedBlockerDate({ type: 'user', target: 'decided 12-23' }, now), null);

  // Delivery: nothing at night, one non-waking message per owner by day, and no repeat on later ticks.
  const sessions = [['Alpha main', 'alpha-session'], ['Beta main', 'beta-session'], ['Beta main', 'beta-twin']].map(([title, sessionId]) => ({ title, sessionId }));
  const tick = (at, rows = sessions) => deliverStateHygiene({ sessions: rows, now: at, shared, root, home, config, census });
  assert.deepEqual(await tick(now - 90 * 60_000), [], '06:30 is still night');
  assert.deepEqual(await tick(now), ['alpha'], 'two sessions with one title are not guessed between');
  assert.deepEqual(await tick(now + 5 * 60_000), []);
  const [event, ...others] = readEvents();
  assert.equal(others.length, 0);
  assert.deepEqual([event.owner, event.event, event.wake, event.kind], ['alpha-session', 'message', false, 'info']);
  assert.ok(event.text.includes('10 of 11 items') && event.text.length < 1900);
  assert.deepEqual(await tick(now + HOUR, sessions.slice(0, 2)), ['beta'], 'an owner who comes back later that day still gets the list');
  assert.deepEqual(await tick(now + HOUR, [{ title: 'Rules main', sessionId: 'rules-session' }]), ['rules']);
  assert.equal(readEvents().length, 3);

  // The next day a newly dead task and the item that did not fit are new; a changed item returns at once, the rest after seven days.
  const later = ms => scan({ now: now + ms });
  assert.deepEqual(codes((await later(DAY)).owners.alpha), ['running-no-worker:fresh', 'old-board-copy:old-board-copy']);
  const stored = JSON.parse(fs.readFileSync(path.join(root, 'alpha/board.json'), 'utf8'));
  Object.assign(stored.tasks.find(row => row.id === 'late'), { deadline: iso(-HOUR), updatedAt: iso(-60_000) });
  write(path.join(root, 'alpha/board.json'), JSON.stringify(stored));
  assert.ok(codes((await later(DAY)).owners.alpha).includes('deadline-passed:late'));
  assert.ok(!codes((await later(6 * DAY)).owners.alpha).includes('missing-file:alpha-gone.md'));
  assert.ok(codes((await later(8 * DAY)).owners.alpha).includes('missing-file:alpha-gone.md'));

  // Keep: quiet until the date, for a whole item or for one member of a group.
  const keep = fields => keepItem({ project: 'alpha', item: 'alpha-gone.md', until: '2027-01-12', reason: 'waiting for review', ...fields }, { shared, now, config });
  for (const bad of [{ reason: ' ' }, { until: '2026-12-01' }, { until: 'soon' }, { project: 'nobody' }, { item: '' }, { item: '3' }]) assert.throws(() => keep(bad));
  keep(); keep({ item: 'p1' });
  const quiet = (await scan({ now: now + 8 * DAY, config: { ...config, limits: { ...config.limits, itemsPerOwner: 50 } } })).owners.alpha;
  assert.ok(!codes(quiet).includes('missing-file:alpha-gone.md'));
  assert.match(quiet.items.find(row => row.code === 'untouched-parked').reason, /^\d+ parked tasks .*oldest: p2/);
  assert.ok(codes((await later(11 * DAY)).owners.alpha).includes('missing-file:alpha-gone.md'), 'back on the date');

  // Nothing wrong: no message at all.
  const calm = { ...config, owners: { beta: config.owners.beta }, fallbackOwner: 'beta', memory: [] };
  assert.deepEqual(await deliverStateHygiene({ sessions: [{ title: 'Beta main', sessionId: 'calm' }], now: now + 2 * DAY, shared, root, home, config: calm, census }), []);
  assert.equal(readEvents().filter(row => row.owner === 'calm').length, 0);
  // One unreadable source is named and does not hide the others.
  fs.rmSync(path.join(home, 'mem/MEMORY.md'));
  const partial = await scan({ now: now + 8 * DAY });
  assert.equal(partial.failed.length, 1);
  assert.ok(partial.owners.alpha.items.length > 5);
  assert.ok(hygieneMessage('alpha', partial.owners.alpha, { day: '2027-01-10', home }).startsWith('State check 2027-01-10, alpha: '));
} finally { fs.rmSync(home, { recursive: true, force: true }); }
console.log('ok   state hygiene ranks, caps, assigns, silences and delivers one non-waking list per owner without editing state');
