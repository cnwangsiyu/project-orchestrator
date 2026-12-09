#!/usr/bin/env node
import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
// VAK W1152: masking a log that a process still writes must refuse, not rename over the writer's inode.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { claimOutputDirectory } from '../lib/masking-scope.mjs';
import { redactLogFile, openForWriting } from '../lib/log-redaction.mjs';

const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'live-log-redaction-')));
try {
  const logs = path.join(temp, 'logs'); fs.mkdirSync(logs);
  const scope = claimOutputDirectory(logs);
  const file = path.join(scope.directory, 'phase.log');
  fs.writeFileSync(file, 'TOKEN=FAKE_LIVE_VALUE_123\n');
  const writer = spawn('/bin/sh', ['-c', 'exec 3>>"$1"; echo ready; while :; do sleep 1; done', 'sh', file], { stdio: ['ignore', 'pipe', 'ignore'], detached: true });
  await new Promise(resolve => writer.stdout.once('data', resolve));
  try {
    assert.equal(openForWriting(file), true);
    assert.throws(() => redactLogFile(file, { force: true, scope }), /still open for writing/);
    assert.ok(fs.readFileSync(file, 'utf8').includes('FAKE_LIVE_VALUE_123'));
  } finally { process.kill(-writer.pid, 'SIGKILL'); await new Promise(resolve => writer.once('exit', resolve)); }
  for (let i = 0; i < 50 && openForWriting(file); i++) await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(openForWriting(file), false);
  const ino = fs.statSync(file).ino;
  assert.equal(redactLogFile(file, { force: true, scope }).masked > 0, true);
  assert.ok(!fs.readFileSync(file, 'utf8').includes('FAKE_LIVE_VALUE_123'));
  assert.notEqual(fs.statSync(file).ino, ino);
  // A reader alone does not block masking.
  fs.writeFileSync(file, 'TOKEN=FAKE_LIVE_VALUE_456\n');
  const reader = spawn('/bin/sh', ['-c', 'exec 3<"$1"; echo ready; while :; do sleep 1; done', 'sh', file], { stdio: ['ignore', 'pipe', 'ignore'], detached: true });
  await new Promise(resolve => reader.stdout.once('data', resolve));
  try { assert.equal(redactLogFile(file, { force: true, scope }).masked > 0, true); }
  finally { process.kill(-reader.pid, 'SIGKILL'); await new Promise(resolve => reader.once('exit', resolve)); }
  console.log('PASS live log masking refuses while a writer holds the log; readers and closed logs mask');
} finally { fs.rmSync(temp, { recursive: true, force: true }); }
