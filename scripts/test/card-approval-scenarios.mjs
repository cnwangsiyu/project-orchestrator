import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { readCardApproval } from '../board/card-approval.mjs';

const data = await fs.mkdtemp(path.join(os.tmpdir(), 'card-approval-'));
const file = path.join(data, 'cards.ndjson');
const cardId = 'C-fixture', project = 'fixture', title = 'Test approved artifact';
const device = 's21', bundle = 'com.example.fixture';
const target = { devices: [device], deviceTestPackage: bundle };
const rulesOwner = '9850afbb-edd7-492b-b885-913ccbf40020';
const scopeChange = 'scope change needs a new user card or the rules owner';
const alpha = 'a'.repeat(64), beta = 'b'.repeat(64), original = '1'.repeat(64);
const firstUrl = 'fixture://view/first', secondUrl = 'fixture://view/second';
const asked = { id: cardId, event: 'asked', project, title, at: '2025-01-01T10:00:00Z',
  ...target, testApkSha256: [alpha, beta], restoreApkSha256: original, deviceTestReadOnlyUrl: firstUrl };
const answered = { id: cardId, event: 'answered', at: '2025-01-01T10:01:00Z', testArtifactSha256: alpha };
const scope = { id: cardId, event: 'scope', project, at: '2025-01-01T10:02:00Z', scopeSource: title, testApkSha256: beta };
const save = (...rows) => fs.writeFile(file, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
const read = (overrides = {}) => readCardApproval(data, { cardId, project, device, bundle, ...overrides });

try {
  await save(asked);
  assert.match((await read()).error, /must be answered/);
  await save(asked, { ...answered, approved: false }, { ...scope, by: rulesOwner });
  assert.match((await read()).error, /must be answered/);
  await save(answered, asked);
  assert.match((await read()).error, /must be answered/);
  await save(asked, answered, { ...answered, event: 'withdrawn' });
  assert.match((await read()).error, /must be answered/);
  await save(asked, answered);
  let card = await read();
  assert.equal(card.requiresInstalledSha, true);
  assert.equal(card.refusal({ testSha256: alpha, restoreSha256: original }), null);
  assert.match(card.refusal({ testSha256: beta }), /SHA-256 is not approved/);
  assert.match(card.refusal({ testSha256: original }), /SHA-256 is not approved/);
  assert.match(card.refusal({ restoreSha256: alpha }), /SHA-256 is not approved/);
  assert.match(card.refusal({ installedSha256: original }), /SHA-256 is not approved/);
  assert.equal(card.refusal({ installedSha256: original, allowInstalledRestore: true }), null);
  assert.match(card.refusal({ installedSha256: beta, allowInstalledRestore: true }), /SHA-256 is not approved/);
  assert.match((await read({ project: 'other' })).error, /lease project/);

  const back = { deviceTestKeys: ['BACK'] };
  assert.match(card.refusal({ key: 'BACK' }), /explicitly listed/);
  await save({ ...asked, ...back }, answered);
  assert.equal((await read()).refusal({ key: 'BACK', installedSha256: alpha }), null);
  await save(asked, { ...answered, ...back });
  assert.equal((await read()).refusal({ key: 'BACK', installedSha256: alpha }), null);
  await save(asked, answered, { ...scope, ...back, by: 'peer-session' });
  assert.equal((await read()).refusal({ key: 'BACK', installedSha256: beta }), scopeChange);
  await save(asked, answered, { ...scope, ...back, by: rulesOwner });
  assert.equal((await read()).refusal({ key: 'BACK', installedSha256: beta }), null);
  assert.match((await read()).refusal({ key: 'ENTER' }), /explicitly listed/);
  await save({ ...asked, deviceTestKeys: ['ENTER'] }, answered);
  assert.match((await read()).error, /invalid device test scope/);

  const peer = { ...scope, by: 'peer-session' };
  await save(asked, answered, peer, { ...scope, by: rulesOwner, event: 'scope-confirmed' });
  card = await read();
  assert.equal(card.refusal({ testSha256: alpha }), null);
  assert.equal(card.refusal({ testSha256: beta }), scopeChange);
  assert.equal(card.refusal({ url: firstUrl, installedSha256: beta }), scopeChange);

  const owner = { ...scope, by: rulesOwner, deviceTestReadOnlyUrl: secondUrl };
  await save(asked, answered, peer, owner);
  card = await read();
  assert.equal(card.refusal({ testSha256: beta }), null);
  assert.equal(card.refusal({ url: secondUrl, installedSha256: beta }), null);
  assert.match(card.refusal({ url: secondUrl, installedSha256: alpha }), /SHA-256 is not approved/);
  assert.equal(card.refusal({ url: firstUrl, installedSha256: alpha }), null);

  const moves = { ...scope, devices: ['iphone11'], deviceTestPackage: 'com.example.other' };
  const newTarget = { device: 'iphone11', bundle: 'com.example.other' };
  await save(asked, answered, { ...moves, by: 'peer-session' });
  assert.equal((await read(newTarget)).refusal({ testSha256: beta }), scopeChange);
  await save(asked, answered, { ...moves, by: rulesOwner });
  card = await read(newTarget);
  assert.equal(card.refusal({ testSha256: beta }), null);
  assert.match(card.refusal({ restoreSha256: original }), /SHA-256 is not approved/);
  assert.match(card.refusal({ url: firstUrl, installedSha256: beta }), /URL must match/);
  await save(asked, { ...answered, devices: moves.devices, deviceTestPackage: moves.deviceTestPackage });
  assert.equal((await read(newTarget)).refusal({ testSha256: alpha }), null);
  assert.match((await read()).refusal({ testSha256: alpha }), /exact device and package/);

  await save(asked, owner, answered, { ...owner, project: 'other' }, { ...owner, scopeSource: 'other' },
    { ...owner, at: '2025-01-01T10:00:30Z' }, { ...owner, at: '2099-01-01T10:00:00Z' },
    { ...owner, by: `${rulesOwner}-other` });
  assert.equal((await read()).refusal({ testSha256: beta }), scopeChange);
  await save(asked, { ...answered, testArtifactSha256: 'not-a-sha' });
  assert.match((await read()).error, /invalid device test scope/);
  const selector = 'text:Feliz Navidad@row:José Feliciano', text = 'Feliz Navidad';
  const field = 'id:com.example.fixture:id/search_field@row:Search';
  const ui = { deviceTestUiTargets: [selector], deviceTestText: [text], deviceTestTextField: field };
  await save({ ...asked, deviceTestText: [text] }, answered);
  assert.match((await read()).refusal({ text }), /field selector explicitly listed/);
  await save({ ...asked, ...ui }, answered);
  card = await read();
  assert.equal(card.refusal({ selector, installedSha256: alpha }), null);
  assert.equal(card.refusal({ text, installedSha256: alpha }), null);
  assert.equal(card.evaluate({ text, installedSha256: alpha }).scope.textField, field);
  assert.match(card.refusal({ text, submit: true }), /submit must be explicitly enabled/);
  await save({ ...asked, ...ui }, { ...answered, deviceTestSubmit: true });
  assert.equal((await read()).refusal({ text, submit: true, installedSha256: alpha }), null);
  assert.match(card.refusal({ selector: 'text:Feliz Navidad' }), /selector must be explicitly listed/);
  assert.match(card.refusal({ text: text + ' ' }), /text value must be explicitly listed/);
  assert.match(card.refusal({ selector, installedSha256: original }), /SHA-256 is not approved/);
  assert.match(card.refusal({ text, installedSha256: original }), /SHA-256 is not approved/);
  await save(asked, { ...answered, ...ui });
  assert.equal((await read()).refusal({ selector, text }), null);
  await save(asked, answered, { ...peer, ...ui });
  assert.equal((await read()).refusal({ selector, text }), scopeChange);
  await save(asked, answered, { ...owner, ...ui });
  assert.equal((await read()).refusal({ selector, text, installedSha256: beta }), null);
  assert.match((await read()).refusal({ selector, installedSha256: alpha }), /SHA-256 is not approved/);
  for (const invalid of [{ deviceTestUiTargets: ['index:1'] }, { deviceTestUiTargets: ['text:a@row:'] },
    { deviceTestUiTargets: ['text:a@row:b@row:c'] }, { deviceTestTextField: ['text:a'] },
    { deviceTestTextField: 'text:Feliz Navidad' }, { deviceTestTextField: 'desc:Search' },
    { deviceTestTextField: 'id:' }, { deviceTestTextField: 'id:search@row:' },
    { deviceTestSubmit: 'true' }, { deviceTestText: ['a\nb'] }, { deviceTestText: ['x'.repeat(65)] }]) {
    await save({ ...asked, ...invalid }, answered);
    assert.match((await read()).error, /invalid device test scope/);
  }
  console.log('card approval scenarios passed');
} finally {
  await fs.rm(data, { recursive: true, force: true });
}
