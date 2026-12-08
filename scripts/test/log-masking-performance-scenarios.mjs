#!/usr/bin/env node
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { fixedMarkerStream, maskPrivateKeyBlocks } from '../lib/private-key-blocks.mjs';
import { maskLogText } from '../lib/nightly-audit.mjs';

const begin = ['-----', 'BEGIN DEMO PRIVATE KEY', '-----'].join('');
const end = ['-----', 'END DEMO PRIVATE KEY', '-----'].join('');
const markerSample = `left ${begin}\nsynthetic-body\n${end} right é😀`;
let rewritten = '';
const stream = fixedMarkerStream(part => { rewritten += part; });
for (const byte of Buffer.from(markerSample)) stream.push(Buffer.from([byte]));
stream.end();
assert.equal(rewritten, maskPrivateKeyBlocks(markerSample).text);
assert.equal(stream.masked, 1);
assert.equal(maskLogText('tosutil -i fixture-ion -k fixture-kappa\nother -k ordinary-value').text,
  'tosutil -i [MASKED] -k [MASKED]\nother -k ordinary-value');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'log-mask-bounds-'));
const mask = fileURLToPath(new URL('../mask-logs.mjs', import.meta.url));
const run = (...args) => spawnSync(process.execPath, [mask, ...args], { encoding: 'utf8', timeout: 20_000 });
const field = ['pass', 'word'].join('');
try {
  const log = path.join(tmp, 'long-line.log');
  fs.writeFileSync(log, `${field}=fixture-before-42\n${'x'.repeat(70_000)}${begin}<fixture-body>${end}\n${field}=fixture-after-73\n`);
  const checked = run('--dry-run', log);
  assert.equal(checked.status, 0, checked.stderr);
  assert.match(checked.stderr, /fixed-string pass only on 1 overlong line/);
  assert.match(checked.stdout, /\t3\n/);
  const replaced = run('--force', log);
  assert.equal(replaced.status, 0, replaced.stderr);
  assert.match(replaced.stderr, /not fully masked/);
  for (const sample of ['fixture-before-42', 'fixture-body', 'fixture-after-73']) {
    assert.equal(fs.readFileSync(log, 'utf8').includes(sample), false);
  }
  const large = path.join(tmp, 'above-cap.log');
  const fd = fs.openSync(large, 'wx');
  try {
    fs.writeFileSync(fd, `${field}=fixture-outside-full-pass\n${markerSample}\n`);
    const chunk = Buffer.alloc(2 ** 20, 'A');
    for (let i = 0; i < 65; i++) fs.writeFileSync(fd, chunk);
  } finally { fs.closeSync(fd); }
  const fixed = run('--force', large);
  assert.equal(fixed.status, 0, fixed.stderr);
  assert.match(fixed.stderr, /fixed-string pass only \(over 64 MiB\); not fully masked/);
  const prefix = Buffer.alloc(256), read = fs.openSync(large, 'r');
  try { fs.readSync(read, prefix); } finally { fs.closeSync(read); }
  assert.equal(prefix.toString().includes('synthetic-body'), false);
  assert.equal(prefix.toString().includes('fixture-outside-full-pass'), true);
} finally { fs.rmSync(tmp, { recursive: true, force: true }); }
console.log('PASS bounded log masking, legacy flag output, streamed marker boundary and reduced-coverage diagnostics');
