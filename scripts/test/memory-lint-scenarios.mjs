import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkMemoryIndex } from '../memory-lint.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-lint-'));
const index = [
  '# Memory',
  '- [Missing note](missing.md) — no matching file',
  '- [Downloads: no ask](download.md) — use package managers',
  '- [Dependency downloads: never ask](dependency.md) — no card',
  '- [Expired work](expired.md) — tonight-only for 2026-11-11',
  '- [Earlier plan](retired.md) — retired 11-18',
  '- [Future work](future.md) — pending 2026-12-09',
  '- [Old work](pending.md) — pending since 2026-11-22',
  '- [PPE cadence](ppe.md) — PPE every 3 h; prod max one per day',
  '- [SSO policy](date.md) — SSO expires 2026-12-12',
  '- [Unit conversion](queue.md) — queue timeout within 1 hour',
  '- [History](history.md) — PPE every 3 h',
  '- [Poll pending items](noted.md) — check them daily (user 2026-11-08)',
  '- [No symlinks](symlink.md) — never follow an external file',
].join('\n');
const put = (name, text = '') => fs.writeFileSync(path.join(dir, name), text);
try {
  put('MEMORY.md', index);
  for (const name of ['download', 'dependency', 'expired', 'retired', 'future', 'pending', 'unindexed']) put(`${name}.md`);
  put('ppe.md', 'Main PPE: at most one release per hour; prod max one per day.\nPPE every 3 h in the new policy.');
  put('date.md', 'SSO expires on 2026-12-13.\nAn unrelated release starts 2026-12-12.');
  put('queue.md', 'Queue timeout within 60 minutes.\nThe notice is sent after 5 minutes.');
  put('history.md', 'Previously PPE every 1 hour.\nPPE every 180 minutes.');
  put('noted.md', 'Rule text that mentions a superseded filter.\n**Superseded 2026-11-20:** see [the new note](gone.md) and [an old one](queue.md).');
  fs.symlinkSync(path.join(dir, 'date.md'), path.join(dir, 'symlink.md'));
  const now = Date.parse('2026-12-08T12:00:00Z');
  const before = fs.readdirSync(dir).filter(name => name !== 'symlink.md').map(name => [name, fs.readFileSync(path.join(dir, name), 'utf8')]);
  const issues = checkMemoryIndex(dir, { now });
  const names = code => issues.filter(row => row.code === code).map(row => row.file);
  assert.deepEqual(names('missing-file'), ['missing.md', 'symlink.md']);
  assert.deepEqual(names('unindexed-file'), ['unindexed.md']);
  assert.deepEqual(names('stale-description'), ['expired.md', 'retired.md', 'pending.md']);
  assert.deepEqual(names('near-title'), ['dependency.md']);
  assert.deepEqual(names('index-body-drift'), ['ppe.md', 'date.md']);
  assert.match(issues.find(row => row.file === 'ppe.md').message, /index 180; body 60 \/ 180/);
  assert.match(issues.find(row => row.file === 'date.md').message, /index 2026-12-12; body 2026-12-13/);
  assert.deepEqual(names('superseded-entry'), ['noted.md']);
  assert.deepEqual(names('missing-link'), ['noted.md']);
  assert.deepEqual(names('index-truncated'), []);
  assert.deepEqual(fs.readdirSync(dir).filter(name => name !== 'symlink.md'), before.map(([name]) => name));
  for (const [name, text] of before) assert.equal(fs.readFileSync(path.join(dir, name), 'utf8'), text);

  // Entries past the load limit are lost to every session, and two notes with one subject must agree.
  put('MEMORY.md', ['- [Long entry](queue.md) — ' + 'x'.repeat(24_950), '- [Device queue rule](first.md) — a', '- [Device queue rule two](second.md) — b'].join('\n'));
  put('first.md', 'Queue timeout within 15 minutes.'); put('second.md', 'Queue timeout within 20 minutes.');
  const limited = checkMemoryIndex(dir, { now });
  assert.match(limited.find(row => row.code === 'index-truncated').message, /; 2 entries/);
  assert.deepEqual(limited.filter(row => row.code === 'entry-conflict').map(row => [row.file, row.otherFile]), [['second.md', 'first.md']]);

  // Notes behind a linked sub-index are reachable; a note that no index names is not.
  put('MEMORY.md', '- [Builds](index-build.md) — read before a build');
  put('index-build.md', '- [First](first.md) — a\n- [Gone](gone.md) — b'); put('second.md', 'x');
  const nested = checkMemoryIndex(dir, { now }), files = code => nested.filter(row => row.code === code).map(row => row.file);
  assert(!files('unindexed-file').includes('first.md') && files('unindexed-file').includes('second.md'));
  assert.deepEqual(nested.filter(row => row.code === 'missing-link' && row.file === 'index-build.md').length, 1);
} finally { fs.rmSync(dir, { recursive: true, force: true }); }
console.log('ok   memory lint reports broken links, orphaned notes, stale labels, near titles and index/body drift without writing');
