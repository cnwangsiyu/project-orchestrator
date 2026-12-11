#!/usr/bin/env node
import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { compareCodexCatalog, saveCodexCatalog } from '../lib/model-catalog.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'model-catalog-'));
const model = slug => ({ slug, ctx: 272000, efforts: ['high', 'xhigh', 'max'] });
try {
  const old = { codex: ['gpt-5.6-sol', 'gpt-5.6-terra'].map(model) };
  const current = { codex: ['gpt-6.2-sol', 'gpt-6.2-astra'].map(model) };
  assert.deepEqual(compareCodexCatalog(current, old).codexRemoved, ['gpt-5.6-sol', 'gpt-5.6-terra']);
  assert.deepEqual(compareCodexCatalog(current, old).codexAdded, ['gpt-6.2-sol', 'gpt-6.2-astra']);
  const file = path.join(tmp, 'model-catalog.json');
  fs.writeFileSync(file, JSON.stringify(old));
  const before = fs.readFileSync(file);
  for (const invalid of [{ codex: [] }, { ...current, codexError: 'unavailable' },
    { codex: [model('gpt-6.2-sol'), model('gpt-6.2-sol')] }, { codex: [{ slug: 'gpt-6.2-sol' }] }]) {
    assert.equal(compareCodexCatalog(invalid, old).status, 'UNKNOWN');
    assert.deepEqual(compareCodexCatalog(invalid, old).codexRemoved, []);
    assert.throws(() => saveCodexCatalog(file, invalid), /baseline retained/);
    assert.deepEqual(fs.readFileSync(file), before);
  }
  const saved = saveCodexCatalog(file, current, { now: 1234 });
  assert.equal(saved.account, 'main'); assert.equal(saved.validatedAt, 1234);
  assert.deepEqual(compareCodexCatalog(current, saved).codexAdded, []);
  assert.deepEqual(compareCodexCatalog(current, saved).codexRemoved, []);
  console.log('PASS catalog drift, failed refresh preservation, validated acknowledgement');
} finally { fs.rmSync(tmp, { recursive: true, force: true }); }
