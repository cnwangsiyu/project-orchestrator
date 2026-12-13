import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readCardApproval } from '../board/card-approval.mjs';
import { clockArgs } from './fixtures/fixture-clock.mjs';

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
const answered = { id: cardId, event: 'answered', at: '2025-01-01T10:01:00Z', testArtifactSha256: alpha, approved: true };
const scope = { id: cardId, event: 'scope', project, at: '2025-01-01T10:02:00Z', scopeSource: title, testApkSha256: beta };
const save = (...rows) => fs.writeFile(file, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
const read = (overrides = {}) => readCardApproval(data, { cardId, project, device, bundle, ...overrides });

try {
  await save(asked);
  assert.match((await read()).error, /must be answered/);
  const { approved, ...implicit } = answered;
  for (const row of [implicit, { ...implicit, answer: '不要装，先等等' }, { ...answered, approved: 'true' }, { ...answered, approved: false }]) {
    await save(asked, row, { ...scope, by: rulesOwner });
    assert.match((await read()).error, /approved:true/);
  }
  await save(asked, { ...implicit, answer: 'Use the fixture' }, { ...answered, answer: 'Use the fixture', approved });
  assert.equal((await read()).refusal({ testSha256: alpha }), null);
  await save(asked, answered, { ...implicit, answer: 'Wait' });
  assert.match((await read()).error, /approved:true/);
  await save(answered, asked);
  assert.match((await read()).error, /must be answered/);
  await save(asked, answered, { ...answered, event: 'withdrawn' });
  assert.match((await read()).error, /must be answered/);
  await save(asked, answered);
  let card = await read();
  assert.equal(card.requiresInstalledSha, true);
  assert.equal(card.refusal({ testSha256: alpha, restoreSha256: original }), null);
  assert.match(card.refusal({ testSha256: beta }), /^test artifact SHA-256 is not approved/);
  assert.match(card.refusal({ testSha256: original }), /^test artifact SHA-256 is not approved/);
  assert.match(card.refusal({ restoreSha256: alpha }), /^restore artifact SHA-256 is not approved/);
  assert.match(card.refusal({ installedSha256: original }), /^installed artifact SHA-256 is not approved/);
  assert.equal(card.refusal({ installedSha256: original, allowInstalledRestore: true }), null);
  assert.match(card.refusal({ installedSha256: beta, allowInstalledRestore: true }), /SHA-256 is not approved/);
  assert.match((await read({ project: 'other' })).error, /lease project/);

  const ipa = 'c'.repeat(64);
  const supplement = { event: 'artifact-pin-supplement', card: cardId, ipaSha256: ipa,
    appSha256: alpha, evidence: 'fixture equivalence record' };
  const readIOS = overrides => read({ ios: true, ...overrides });
  const testIPA = { testSha256: ipa };
  const restoreIPA = { restoreSha256: ipa };
  await save(asked, answered, supplement);
  card = await readIOS();
  assert.deepEqual(card.evaluate(testIPA).artifactEquivalence, [{
    field: 'testSha256', ipaSha256: ipa, appSha256: alpha, source: 'card-log', evidence: supplement.evidence,
  }]);
  assert.deepEqual(card.evaluate(testIPA).scope.testShas, [alpha]);
  assert.match(card.evaluate(testIPA, { nonIpaField: 'testSha256' }).error, /SHA-256 is not approved/);
  assert.match(card.refusal(restoreIPA), /SHA-256 is not approved/);
  assert.match(card.refusal({ ...testIPA, uninstall: true }), /deviceUninstall:true/);
  assert.match(card.refusal({ ...testIPA, url: secondUrl }), /URL must match/);
  assert.match(card.refusal({ ...testIPA, transport: 'dora-resign' }), /exact device test transport/);
  assert.match((await read()).refusal(testIPA), /SHA-256 is not approved/);
  assert.match((await readIOS({ device: 'iphone11' })).refusal(testIPA), /exact device and package/);
  assert.match((await readIOS({ bundle: 'com.example.other' })).refusal(testIPA), /exact device and package/);
  assert.match((await card.evaluateIPA(testIPA, 'testSha256', () => beta)).error, /SHA-256 is not approved/);
  assert.equal((await card.evaluateIPA(testIPA, 'testSha256', () => alpha)).artifactEquivalence[0].source, 'verified-ipa');
  assert.equal(card.evaluate({ installedSha256: ipa, installedAppSha256: alpha }).artifactEquivalence[0].source, 'verified-install');
  assert.match(card.refusal({ installedSha256: ipa, installedAppSha256: beta }), /SHA-256 is not approved/);
  await save(asked, answered, { ...supplement, appSha256: original });
  card = await readIOS();
  assert.match(card.refusal(testIPA), /SHA-256 is not approved/);
  assert.equal(card.refusal(restoreIPA), null);
  assert.equal((await card.evaluateIPA(restoreIPA, 'restoreSha256', () => original)).artifactEquivalence[0].field, 'restoreSha256');
  assert.match(card.refusal({ installedSha256: ipa }), /SHA-256 is not approved/);
  assert.equal(card.refusal({ installedSha256: ipa, allowInstalledRestore: true }), null);
  const legacy = { id: cardId, event: supplement.event, project, ipaSha256: ipa, appDigest: alpha, evidence: supplement.evidence };
  await save(asked, answered, legacy);
  assert.equal((await readIOS()).refusal(testIPA), null);
  for (const invalid of [{ ...supplement, project: 'other' }, { ...supplement, evidence: '' },
    { ...supplement, card: 'C-other' }, { ...supplement, appSha256: beta },
    { ...supplement, appDigest: beta }, { ...supplement, at: '2099-01-01T00:00:00Z' }]) {
    await save(asked, answered, invalid);
    assert.match((await readIOS()).refusal(testIPA), /SHA-256 is not approved/);
  }
  await save(asked, answered, supplement, { ...answered, at: '2025-01-01T10:03:00Z' });
  assert.match((await readIOS()).refusal(testIPA), /SHA-256 is not approved/);
  await save(asked, answered, supplement, { ...answered, event: 'withdrawn', at: '2025-01-01T10:03:00Z' });
  assert.match((await readIOS()).error, /must be answered/);
  await save(asked, supplement, answered);
  assert.match((await readIOS()).refusal(testIPA), /SHA-256 is not approved/);
  await save(asked, answered, supplement, { ...supplement, appSha256: original });
  assert.match((await readIOS()).refusal(testIPA), /SHA-256 is not approved/);
  await save(asked, answered, { ...scope, by: rulesOwner, deviceTestReadOnlyUrl: secondUrl },
    { ...supplement, appSha256: beta });
  card = await readIOS();
  assert.match(card.refusal({ ...testIPA, url: firstUrl }), /SHA-256 is not approved/);
  assert.equal(card.refusal({ ...testIPA, url: secondUrl }), null);
  await save(asked, answered, { ...scope, by: 'peer' }, { ...supplement, appSha256: beta });
  assert.match((await readIOS()).refusal(testIPA), /SHA-256 is not approved/);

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

  const { title: omittedTitle, ...titleless } = asked;
  const question = 'Allow fixture fixes until the test passes?';
  for (const [ask, scopeSource] of [[{ ...titleless, question }, question], [titleless, cardId]]) {
    const addition = { ...scope, scopeSource };
    await save(ask, answered, { ...addition, by: rulesOwner });
    card = await read();
    assert.equal(card.refusal({ testSha256: alpha }), null);
    assert.equal(card.refusal({ testSha256: beta }), null);
    assert.equal(card.refusal({ installedSha256: beta }), null);
    await save(ask, answered, { ...addition, by: 'peer-session' });
    assert.equal((await read()).refusal({ testSha256: beta }), scopeChange);
    await save(ask, answered, { ...addition, by: rulesOwner, scopeSource: title });
    assert.match((await read()).refusal({ testSha256: beta }), /SHA-256 is not approved/);
  }
  await save({ ...titleless, question }, answered, { ...scope, by: rulesOwner, scopeSource: cardId });
  assert.match((await read()).refusal({ testSha256: beta }), /SHA-256 is not approved/);
  for (const scopeSource of [question, cardId]) {
    await save({ ...asked, question }, answered, { ...scope, by: rulesOwner, scopeSource });
    assert.match((await read()).refusal({ testSha256: beta }), /test artifact SHA-256 is not approved.*scopeSource does not exactly match the card's first asked title/);
  }

  const resend = { ...asked, title: 'Updated display title', at: '2025-01-01T10:00:30Z' };
  await save(asked, resend, answered, { ...scope, by: rulesOwner, scopeSource: resend.title });
  assert.match((await read()).refusal({ testSha256: beta }), /scopeSource does not exactly match the card's first asked title/);
  await save(asked, resend, answered, { ...scope, by: rulesOwner });
  assert.equal((await read()).refusal({ testSha256: beta }), null);

  const incoming = 'd'.repeat(64), unknown = 'e'.repeat(64), stale = 'f'.repeat(64);
  const swap = installedSha256 => ({ testSha256: incoming, installedSha256 });
  const newBuild = { ...scope, by: rulesOwner, testApkSha256: incoming,
    deviceTestReadOnlyUrl: secondUrl, deviceTestKeys: ['BACK'], deviceTestUiTargets: ['text:Preview'],
    deviceTestScreenRecord: true, deviceTestScreenRecordMaxSeconds: 5 };
  await save(asked, answered, { ...scope, by: rulesOwner }, newBuild,
    { ...scope, by: 'peer-session', testApkSha256: unknown },
    { ...scope, by: rulesOwner, scopeSource: 'Updated display title', testApkSha256: stale });
  card = await readIOS();
  for (const prior of [alpha, beta, original]) assert.equal(card.refusal(swap(prior)), null);
  assert.equal(card.refusal({ ...swap(beta), url: secondUrl, key: 'BACK', selector: 'text:Preview', screenRecordSeconds: 5 }), null);
  assert.match(card.refusal({ ...swap(beta), url: firstUrl }), /^test artifact SHA-256 is not approved/);
  assert.match(card.refusal({ ...swap(beta), key: 'HOME' }), /keyevent requires/);
  assert.match(card.refusal({ ...swap(beta), selector: 'text:Other' }), /UI selector/);
  assert.match(card.refusal({ ...swap(beta), screenRecordSeconds: 6 }), /card cap/);
  assert.match(card.refusal(swap(unknown)), /^installed artifact SHA-256 is not approved/);
  assert.match(card.refusal(swap('0'.repeat(64))), /^installed artifact SHA-256 is not approved/);
  assert.match(card.refusal(swap(stale)), /installed artifact SHA-256 is not approved.*scopeSource/);
  assert.match(card.refusal({ testSha256: incoming, restoreSha256: beta }), /^restore artifact SHA-256 is not approved/);
  const verifiedSwap = await card.evaluateIPA({ testSha256: 'c'.repeat(64), installedSha256: stale, installedAppSha256: beta }, 'testSha256', () => incoming);
  assert.deepEqual(verifiedSwap.artifactEquivalence.map(match => match.field), ['testSha256', 'installedSha256']);

  await save(asked, answered, newBuild, { ...scope, by: rulesOwner, devices: ['iphone11'] },
    { ...scope, by: rulesOwner, deviceTestPackage: 'com.example.other' }, { ...scope, by: rulesOwner, deviceTestTransport: 'dora-resign' });
  assert.match((await read()).refusal(swap(beta)), /^installed artifact SHA-256 is not approved/);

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
  assert.match((await read()).refusal({ testSha256: beta }), /^scope change needs a new user card or the rules owner; ignored 1 scope row/);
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
  await save({ ...asked, deviceTestAlerts: ['legacy annotation'] }, answered);
  assert.equal((await read()).refusal({ testSha256: alpha }), null);
  assert.match((await read()).refusal({ uninstall: true }), /deviceUninstall:true/);
  assert.equal((await read()).evaluate({ testSha256: alpha }).scope.alerts, false);
  const alertGrant = ['camera', 'photos', 'photos-full-access'];
  await save({ ...asked, deviceTestAlerts: alertGrant, deviceUninstall: true }, answered);
  assert.deepEqual((await read()).evaluate({ testSha256: alpha, uninstall: true }).scope.alerts, alertGrant);
  for (const invalid of [['camera', 'legacy annotation'], ['photos-full-access'], 'true', false]) {
    await save({ ...asked, deviceTestAlerts: alertGrant, deviceUninstall: true }, { ...answered, deviceTestAlerts: invalid });
    card = await read();
    assert.equal(card.refusal({ testSha256: alpha, uninstall: true }), null);
    assert.equal(card.evaluate({ testSha256: alpha, uninstall: true }).scope.alerts, false);
  }
  await save({ ...asked, deviceUninstall: true }, { ...answered, deviceUninstall: false });
  assert.match((await read()).refusal({ uninstall: true }), /deviceUninstall:true/);
  await save(asked, { ...answered, deviceUninstall: true });
  assert.equal((await read()).refusal({ uninstall: true }), null);
  await save(asked, { ...answered, deviceUninstall: 'true' });
  assert.match((await read()).error, /invalid device test scope/);

  const recording = { deviceTestScreenRecord: true };
  await save(asked, answered);
  assert.match((await read()).refusal({ screenRecordSeconds: 1 }), /deviceTestScreenRecord:true/);
  await save({ ...asked, ...recording }, answered);
  card = await read();
  assert.equal(card.refusal({ screenRecordSeconds: 180, installedSha256: alpha }), null);
  assert.match(card.refusal({ screenRecordSeconds: 181 }), /hard maximum 180/);
  assert.match(card.refusal({ screenRecordSeconds: 0 }), /card cap/);
  assert.match(card.refusal({ screenRecordSeconds: 1, installedSha256: beta }), /SHA-256/);
  assert.match((await read({ device: 'iphone11' })).refusal({ screenRecordSeconds: 1 }), /exact device and package/);
  await save({ ...asked, ...recording, deviceTestScreenRecordMaxSeconds: 5 }, answered);
  assert.equal((await read()).refusal({ screenRecordSeconds: 5 }), null);
  assert.match((await read()).refusal({ screenRecordSeconds: 6 }), /card cap/);
  for (const invalid of [{ deviceTestScreenRecord: 'true' }, { deviceTestScreenRecordMaxSeconds: 181 },
    { deviceTestScreenRecordMaxSeconds: 0 }, { deviceTestScreenRecordMaxSeconds: 1.5 },
    { deviceTestScreenRecordKeepOnForegroundLost: 'true' }]) {
    await save({ ...asked, ...invalid }, answered);
    assert.match((await read()).error, /invalid device test scope/);
  }
  await save(asked, answered, { ...peer, ...recording });
  assert.equal((await read()).refusal({ screenRecordSeconds: 1 }), scopeChange);
  const board = path.join(data, 'board');
  await fs.mkdir(board);
  const cli = fileURLToPath(new URL('../user-queue.mjs', import.meta.url));
  const run = (...args) => spawnSync(process.execPath, [...clockArgs(), cli, ...args], { encoding: 'utf8', env: { ...process.env, RULES_SHARED: data } });
  const queue = run('add', '--project', project, '--question', 'Install?', '--option', 'Yes', '--option', 'No',
    '--default', 'Wait', '--deadline', '2099-01-01T00:00:00Z');
  assert.equal(queue.status, 0, queue.stderr);
  const queueId = queue.stdout.trim();
  const boardFile = path.join(board, 'cards.ndjson'), denied = 'C-denied';
  const originalLog = [asked, { ...asked, id: denied, queueId }].map(row => JSON.stringify(row)).join('\n');
  await fs.writeFile(boardFile, originalLog);
  const answer = (id, choice, ...opts) => run('answer', id, '--choice', choice, ...opts);
  for (const id of [cardId, queueId]) {
    const missing = answer(id, 'Use the fixture');
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /requires --approved yes\|no/);
  }
  assert.equal(answer(cardId, 'Use the fixture', '--approved', 'true').status, 1);
  assert.equal(await fs.readFile(boardFile, 'utf8'), originalLog);
  for (const [id, choice, decision] of [[cardId, 'Use the fixture', 'yes'], [denied, '不要装，先等等', 'no'], [queueId, '不要装，先等等', 'no']]) {
    const result = answer(id, choice, '--approved', decision);
    assert.equal(result.status, 0, result.stderr);
  }
  const [, , allowRow, denyRow] = (await fs.readFile(boardFile, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual([allowRow.approved, allowRow.answer, denyRow.approved, denyRow.answer], [true, 'Use the fixture', false, '不要装，先等等']);
  const queueRows = (await fs.readFile(path.join(data, 'user-queue.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.equal(queueRows.at(-1).approved, false);
  const readBoardCard = id => readCardApproval(board, { cardId: id, project, device, bundle });
  assert.equal((await readBoardCard(cardId)).refusal({ testSha256: alpha }), null);
  assert.match((await readBoardCard(denied)).error, /approved:true/);
  console.log('card approval scenarios passed');
} finally {
  await fs.rm(data, { recursive: true, force: true });
}
