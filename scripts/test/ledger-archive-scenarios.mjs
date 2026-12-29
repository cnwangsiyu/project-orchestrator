import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { archiveLedger } from '../ledger-archive.mjs';

const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-archive-')));
const ledger = path.join(dir, 'ledger.md'), now = Date.parse('2027-01-05T12:00:00Z'), before = Date.parse('2026-12-20');
const sha = 'a'.repeat(40);
const text = ['# Project ledger', '', '## Resources', '- iPhone 10-12 units in the lab', '- shared branch main', '', '## Log',
  '- 2026-12-01 10:00 first', '  detail of first', '- 12-02 09:30 second', '- B-7 | 12-03 08:00 | third', `- 2026-12-04T01:00:00Z landed ${sha} (task) — text`,
  '- 12-21 09:00 kept', '- 01-04 09:00 newest', '', 'Closing remark', ''].join('\n');
const read = file => fs.readFileSync(file, 'utf8');
try {
  fs.writeFileSync(ledger, text, { mode: 0o644 });
  const plan = archiveLedger(ledger, { before, now });
  assert.deepEqual([plan.applied, plan.entries, plan.from, plan.to], [false, 3, '2026-12-01', '2026-12-03']);
  assert.equal(read(ledger), text);
  assert.deepEqual(fs.readdirSync(dir), ['ledger.md'], 'the default writes nothing');

  // An entry appended while the archive is written survives; a rewritten ledger stops the run.
  assert.throws(() => archiveLedger(ledger, { before, now, apply: true, beforeReplace: () => fs.writeFileSync(ledger, text.replace('second', 'edited')) }), /changed during the run/);
  assert.ok(read(ledger).includes('edited'));
  fs.writeFileSync(ledger, text);
  const done = archiveLedger(ledger, { before, now, apply: true, beforeReplace: () => fs.appendFileSync(ledger, '- 01-05 12:00 appended\n') });
  const moved = '- 2026-12-01 10:00 first\n  detail of first\n- 12-02 09:30 second\n- B-7 | 12-03 08:00 | third\n';
  assert.equal(read(done.archive), moved);
  assert.equal(done.sha256, createHash('sha256').update(moved).digest('hex'));
  const index = read(ledger).split('\n').find(line => line.startsWith('- Older entries: '));
  assert.ok(index.includes(path.relative(dir, done.archive)) && index.includes(done.sha256));
  assert.equal(read(ledger).replace(`${index}\n`, moved), `${text}- 01-05 12:00 appended\n`, 'ledger and archive together are the original');
  assert.equal(fs.statSync(ledger).mode & 0o777, 0o644);
  assert.ok(!fs.existsSync(`${ledger}.lock`));
  assert.equal(archiveLedger(ledger, { before, now, apply: true }).entries, 0, 'a second run finds nothing, not even the index line');

  const cli = (...args) => spawnSync(process.execPath, [fileURLToPath(new URL('../ledger-archive.mjs', import.meta.url)), ...args], { encoding: 'utf8' });
  for (const args of [[], ['--ledger', ledger], ['--ledger', ledger, '--before', 'soon'], ['--ledger', ledger, '--before', '2026-12-20', '--keep-days', '3'], ['--keep-days', '3']])
    assert.equal(cli(...args).status, 2);
  const current = read(ledger), dry = cli('--ledger', ledger, '--before', '2027-01-01');
  assert.equal(dry.status, 0); assert.match(dry.stdout, /Dry run/); assert.ok(!dry.stdout.includes('kept')); assert.equal(read(ledger), current);
} finally { fs.rmSync(dir, { recursive: true, force: true }); }
console.log('ok   ledger archive moves old entries verbatim, verifies them by hash, leaves an index line and defaults to a dry run');
