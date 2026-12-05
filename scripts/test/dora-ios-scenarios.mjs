import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { runDoraIosLease, doraIosCli, privateBdc, checkBdc } from '../res/dora-ios.mjs';
import { leaseProfiles, profiles } from '../res/device-host.mjs';

const profile = leaseProfiles['dora-ios'];
const serial = 'FAKE-IPHONE-0001', model = 'iPhone 17', osVersion = '26.6.1';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aZ1cAAAAASUVORK5CYII=', 'base64');

async function scenario(options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fixture-dora-ios-'));
  const screenshot = path.join(root, 'screen.png');
  let time = 1_800_000_000_000, occupied = false, generation = 'fake-generation', owner = 'fixture-owner', infoReads = 0;
  const expires = time + 600_000, calls = [];
  const device = () => ({ device_info: { device: { serial, model, version: osVersion, os: 2, device_type: 1, country: 'CN' },
    device_state: { state: 2 }, device_usage_session: { usage: occupied ? 2 : 1,
      session_id: occupied && options.missingGeneration ? undefined : occupied ? generation : '', occupier: occupied ? owner : '',
      to_release_at: Math.floor((options.nearExpiry ? time + 10_000 : expires) / 1000) } } });
  const call = async (verb, ...args) => {
    assert(['get', 'list', 'occupy', 'bdc', 'release'].includes(verb));
    if (args.includes('--serial')) assert.equal(args[args.indexOf('--serial') + 1], serial);
    if (verb === 'get') {
      if (occupied && options.readbackFails) throw Error('private provider response');
      return device();
    }
    if (verb === 'list') {
      if (args.includes('occupied')) {
        const devices = occupied ? [{ serial, sessionUsage: 2, sessionOccupier: owner }] : [];
        if (options.incompleteList) return { devices, total: 25, page: 1, page_size: 24 };
        return { devices, total: devices.length, page: 1, page_size: 24 };
      }
      calls.push('idle');
      assert(args.includes('ios') && args.includes('physical') && args.includes('public') && args.includes('idle') && args.includes('17'));
      return { devices: [{ serial, model, version: osVersion, type: 1, os: options.wrongPlatform ? 1 : 2,
        country: 'CN', sessionUsage: options.busy ? 2 : 1 }] };
    }
    calls.push(verb);
    if (verb === 'occupy') {
      assert.equal(args[args.indexOf('--time-sec') + 1], '600');
      occupied = true;
      if (options.occupyLostReply) throw Error('private occupy response');
      return options.ambiguous ? {} : { session_id: generation };
    }
    if (verb === 'bdc') {
      if (options.endpointExpiry) time += 601_000;
      return { address: options.invalidAddress ? '127.0.0.1:9999' : 'fixture.example.test:9999' };
    }
    if (verb === 'release') {
      if (!options.releaseFails) occupied = false;
      if (options.releaseLostReply) throw Error('private release response');
      return {};
    }
    throw Error('unexpected verb');
  };
  const bdc = {
    async connect(target, selected) {
      assert.equal(target, 'fixture.example.test:9999'); assert.equal(selected, serial);
      calls.push('connect'); if (options.connectFails) throw Error('private transport detail');
    },
    async devices(timeout) {
      assert(timeout > 0 && timeout <= 8000); calls.push('devices');
      if (options.mismatch) throw Error('private serial mismatch');
    },
    async info(name, timeout) {
      assert(timeout > 0 && timeout <= 8000); calls.push(name); infoReads++;
      if (options.metadataFails) throw Error('private metadata detail');
      if (infoReads === 1) {
        if (options.stolen) owner = 'other-fixture-owner';
        if (options.replaced) generation = 'next-fixture-generation';
        if (options.expired) time += 601_000;
        if (options.interrupted) options.cancelled = true;
        if (options.cleanupMissingGeneration) options.missingGeneration = true;
      }
      return name === 'ProductType' ? (options.notIphone ? 'iPad13,1' : 'iPhone18,3') : (options.osMismatch ? '18.5' : osVersion);
    },
    async screenshot() {
      calls.push('screenshot');
      if (options.screenFails) throw Error('private screenshot detail');
      return options.badPng ? Buffer.from('invalid PNG') : png;
    },
    async disconnect() { calls.push('disconnect'); return !options.disconnectFails; },
    async close() { calls.push('close'); return !options.closeFails; },
  };
  try {
    const result = await runDoraIosLease({ profile: options.noScreenPath ? { ...profile, screenshot: null } : profile,
      serial, model, osVersion, seconds: 600, screenshot }, { call, startBdc: () => bdc,
      now: () => time, pause: async () => {}, assertRunning: () => { if (options.cancelled) throw Error('private interruption detail'); } });
    const saved = JSON.stringify(result);
    assert(!saved.includes('fixture.example.test') && !saved.includes('fake-generation') && !saved.includes('fixture-owner') && !saved.includes('private '));
    if (calls.includes('release') && calls.includes('connect')) assert(calls.indexOf('release') > calls.indexOf('close'));
    if (calls.includes('close')) assert(calls.indexOf('close') > calls.indexOf('disconnect'));
    return { result, calls, image: fs.existsSync(screenshot) };
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

const ok = await scenario();
assert.equal(ok.result.status, 'PASS'); assert(ok.image);
assert.deepEqual(ok.result.observed, { hardwareModel: 'iPhone18,3', os: osVersion });
assert.deepEqual(ok.result.cleanup, { disconnect: 'disconnected', client: 'removed', release: 'generation absent', registration: 'deregistered' });
assert.equal(ok.result.outcomes.screenshot, 'VERIFIED');
for (const [option, status, skipped] of [
  ['busy', 'FAILED', ['occupy', 'release']], ['wrongPlatform', 'FAILED', ['occupy', 'release']],
  ['incompleteList', 'FAILED', ['occupy', 'connect', 'release']],
  ['ambiguous', 'UNVERIFIED', ['bdc', 'connect', 'release']], ['occupyLostReply', 'UNVERIFIED', ['bdc', 'connect', 'release']],
  ['readbackFails', 'UNVERIFIED', ['bdc', 'connect', 'release']], ['nearExpiry', 'UNVERIFIED', ['bdc', 'connect', 'release']],
  ['invalidAddress', 'FAILED', ['connect']], ['connectFails', 'FAILED', ['ProductType', 'screenshot']],
  ['endpointExpiry', 'UNVERIFIED', ['connect', 'ProductType', 'screenshot', 'release']],
  ['mismatch', 'FAILED', ['ProductType', 'screenshot']], ['metadataFails', 'FAILED', ['ProductVersion', 'screenshot']],
  ['notIphone', 'FAILED', ['ProductVersion', 'screenshot']], ['osMismatch', 'FAILED', ['screenshot']],
  ['stolen', 'UNVERIFIED', ['ProductVersion', 'screenshot', 'release']], ['replaced', 'FAILED', ['ProductVersion', 'screenshot', 'release']],
  ['cleanupMissingGeneration', 'UNVERIFIED', ['ProductVersion', 'screenshot', 'release']],
  ['expired', 'UNVERIFIED', ['ProductVersion', 'screenshot', 'release']], ['interrupted', 'FAILED', ['ProductVersion', 'screenshot']],
  ['screenFails', 'FAILED', []], ['badPng', 'FAILED', []], ['noScreenPath', 'UNVERIFIED', ['screenshot']],
  ['disconnectFails', 'UNVERIFIED', []], ['closeFails', 'UNVERIFIED', []], ['releaseFails', 'UNVERIFIED', []],
  ['releaseLostReply', 'PASS', []],
]) {
  const { result, calls, image } = await scenario({ [option]: true });
  assert.equal(result.status, status, option);
  assert(skipped.every(step => !calls.includes(step)), `${option}: unexpected ${calls}`);
  if (skipped.includes('screenshot') || ['screenFails', 'badPng', 'noScreenPath'].includes(option)) assert(!image, option);
  assert(calls.filter(step => step === 'release').length <= 1);
}

// Exercise the real client wrapper with a fake executable; no companion is contacted.
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fixture-private-bdc-')));
try {
  const executable = path.join(tmp, 'bdc'), trace = path.join(tmp, 'trace.json'), fail = path.join(tmp, 'fail');
  const script = `#!${process.execPath}
import fs from 'node:fs'; import path from 'node:path';
const args=process.argv.slice(2), verb=args[0], home=process.env.HOME;
if(verb==='list-devices'&&fs.existsSync(${JSON.stringify(fail)})){process.stdout.write(JSON.stringify({code:201,message:'private failure detail'}));process.exit(0);}
const t=fs.existsSync(${JSON.stringify(trace)})?JSON.parse(fs.readFileSync(${JSON.stringify(trace)},'utf8')):[];
t.push({verb,args,home,overrides:Object.keys(process.env).filter(k=>k.startsWith('BDC_'))});fs.writeFileSync(${JSON.stringify(trace)},JSON.stringify(t));
const route=path.join(home,'bdc_config',${JSON.stringify(serial + '-server-remote')});
if(verb==='connect'){fs.mkdirSync(path.dirname(route),{recursive:true});fs.writeFileSync(route,'fixture route');}
if(verb==='disconnect')fs.rmSync(route,{force:true});
if(verb==='screenshot')fs.writeFileSync(args[1],Buffer.from(${JSON.stringify(png.toString('base64'))},'base64'));
const value=verb==='list-devices'?${JSON.stringify(serial)}:verb==='get-deviceinfo'?{[args[args.indexOf('--argument')+1]]:'iPhone18,3'}:null;
process.stdout.write(JSON.stringify({code:0,data:value}));
`;
  fs.writeFileSync(executable, script, { mode: 0o700 });
  const pinned = { ...profile, bdc: { ...profile.bdc, path: executable, sha256: createHash('sha256').update(script).digest('hex') } };
  checkBdc(pinned);
  const client = privateBdc(pinned);
  await client.connect('fixture.example.test:9999', serial, 4000);
  await client.devices(4000); assert.equal(await client.info('ProductType', 4000), 'iPhone18,3');
  fs.writeFileSync(fail,'fixture'); await assert.rejects(client.devices(4000),/confirm success/); fs.unlinkSync(fail);
  assert((await client.screenshot(4000)).equals(png));
  await assert.rejects(client.info('LoginFixture', 4000), /unsupported/);
  assert(await client.disconnect()); assert(await client.close());
  const calls = JSON.parse(fs.readFileSync(trace));
  assert(calls.every(row => !row.overrides.length && row.home !== os.homedir() && !fs.existsSync(row.home)));
  assert(calls.filter(row => ['list-devices', 'get-deviceinfo', 'screenshot'].includes(row.verb))
    .every(row => row.args.includes('--udid') && row.args.includes('--companion')));
  fs.appendFileSync(executable, '// changed'); assert.throws(() => checkBdc(pinned), /pinned hash/);

  const root = path.join(tmp, 'res'), output = path.join(tmp, 'output');
  fs.mkdirSync(path.join(root, 'locks'), { recursive: true }); fs.mkdirSync(output);
  fs.writeFileSync(path.join(root, 'resources.tsv'), 'iphone11\tdevice\topen\tFAKE-LOCAL-0001\tfixture\n');
  const args = ['--by','fixture','--project','fixture','--task','fixture','--serial',serial,'--model',model,'--os',osVersion,
    '--seconds','600','--screenshot',path.join(output,'screen.png'),'--receipt',path.join(output,'receipt.json')];
  let leases = 0;
  const invoke = (input = args, opts = {}) => doraIosCli(input, { profile: { ...profile, host: os.hostname() }, root,
    checkClient: () => {}, lock: async (kind, check, action) => { assert.equal(kind, 'dora-ios'); check(); return action(); },
    runLease: async () => { leases++; return opts.result ?? { status: 'PASS', cleanup: { release: 'generation absent' } }; } });
  const replace = (name, value) => args.map((v,i) => i === args.indexOf(name) + 1 ? value : v);
  for (const input of [replace('--serial','FAKE-LOCAL-0001'),replace('--model','iPhone 15 Pro Max'),replace('--model','iPad Air'),
    replace('--os','16.7.10'),replace('--seconds','1801'),replace('--seconds','89'),replace('--serial','bad;serial'),
    [...args,'--artifact','/fixture.ipa'],[...args,'--seconds','600']]) await assert.rejects(invoke(input));
  assert.equal(leases,0);
  assert.equal((await invoke()).status,'PASS');
  assert.equal(JSON.parse(fs.readFileSync(path.join(output,'receipt.json'))).client.version,profile.bdc.version);
  await assert.rejects(invoke()); // Existing receipts are not overwritten.
  const next = replace('--receipt',path.join(output,'uncertain.json'));
  assert.equal((await invoke(next,{ result: { status: 'UNVERIFIED', cleanup: { release: 'UNVERIFIED' } } })).status,'UNVERIFIED');
  const quarantine = fs.readFileSync(path.join(root,'locks','.device-kit-dora-ios-quarantine.json'),'utf8');
  assert(!quarantine.includes(serial));
  await assert.rejects(invoke(replace('--receipt',path.join(output,'blocked.json'))),/owner verification/);
  assert.equal(leases,2);
} finally { fs.rmSync(tmp,{recursive:true,force:true}); }

assert(!Object.hasOwn(profiles,'dora-ios'));
const deviceCli = fileURLToPath(new URL('../device.mjs',import.meta.url));
const help = spawnSync(process.execPath,[deviceCli,'--help'],{encoding:'utf8'});
assert.equal(help.status,0); assert.match(help.stdout,/res device dora-run dora-ios/);
for (const action of ['info','install','uninstall','launch']) {
  const result = spawnSync(process.execPath,[deviceCli,action,'dora-ios','--by','fixture','--project','fixture','--task','fixture'],{encoding:'utf8'});
  assert.notEqual(result.status,0);
}
console.log('Dora iOS read-only lifecycle, exact selection, expiry, isolation and cleanup scenarios passed');
