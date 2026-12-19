#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, spawn } from 'node:child_process';
import { setTimeout as pause } from 'node:timers/promises';
import { strict as baseAssert } from 'node:assert';
let assertionCount = 0;
const assert = new Proxy(baseAssert, { get(target, name) {
  const value = Reflect.get(target, name);
  return typeof value === 'function' ? (...args) => { assertionCount++; return value.apply(target, args); } : value;
} });
import { fileURLToPath } from 'node:url';
import { migrate } from '../../devbox-host-migrate.mjs';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dynamic-devbox-'));
const children = new Set();
const start = (...args) => {
  const child = spawn(...args); children.add(child); child.once('close', () => children.delete(child)); return child;
};
const source = fileURLToPath(new URL('../res', import.meta.url));
// Like pool-surplus, keep live waiters on the production expiry while the
// fixture's parallel controllers publish and contend under load.
const env = { ...process.env, RES_DIR: root, RULES_SHARED: root, RES_TEST_POOL_FAST_POLL: '1',
  RES_WAITER_STALE_SECONDS: '300' };
const host = '192.0.2.1', lease = n => `devbox-cn-fixture-${n}`;
fs.mkdirSync(path.join(root, 'devbox-metrics'));
fs.writeFileSync(path.join(root, 'resources.tsv'), `devbox-host-fixture\tremote\topen\t-\trunner@${host} caps=node root=/tmp/runner\n`);
fs.writeFileSync(path.join(root, 'machine.conf'), 'DEVBOX_MAX_BYPASS=3\n');
const sample = (changes = {}) => fs.writeFileSync(path.join(root, 'devbox-metrics', host + '.json'), JSON.stringify({ at: Date.now()/1000, cores:64, load5:0, memAvailableGiB:256, freeGiB:2000, io_some_avg60:0, io_full_avg10:0, ...changes }));
const run = (...args) => {
  const result = spawnSync(source, args, { env, encoding:'utf8', timeout:30_000 });
  if (result.error) throw result.error;
  return result;
};
const until = async (ready, message) => {
  const deadline = performance.now() + 30_000;
  while (!ready()) {
    if (performance.now() >= deadline) throw Error(message);
    await pause(20);
  }
};
const args = by => ['--by', by, '--project', 'fixture', '--task', 'dynamic', '--for', 'test', '--pid', String(process.pid)];
const wait = (by, pool='devbox-cn-light', extra=[]) => run('wait-pool', pool, ...args(by), '--timeout', '0', ...extra);
const slot = r => /^slot=(\S+)$/m.exec(r.stdout)?.[1];
const release = (id, by) => { const r=run('return',id,'--by',by); assert.equal(r.status,0,r.stderr); };
try {
  sample();
  const capacity=run('pool-capacity','devbox-cn-light');assert.equal(capacity.status,0,capacity.stderr);assert.equal(JSON.parse(capacity.stdout)[host].claims,64);
  sample({cores:4});
  const fractionalCapacity=run('pool-capacity','devbox-cn-light','--cores','0.25','--mem-gib','1','--disk-gib','0');
  assert.equal(fractionalCapacity.status,0,fractionalCapacity.stderr);
  assert.equal(JSON.parse(fractionalCapacity.stdout)[host].claims,16,'no implicit default-core claim count cap');
  const fractional=[];
  for(let i=0;i<6;i++) {
    const result=wait('fractional-'+i,'devbox-cn-light',['--cores','0.25','--mem-gib','1','--disk-gib','0']);
    assert.equal(result.status,0,result.stderr);fractional.push(slot(result));
  }
  fractional.forEach((id,i)=>release(id,'fractional-'+i));sample();
  const concurrent = Array.from({length:12}, (_,i)=>new Promise(resolve=> {
    const child=start(source,['wait-pool','devbox-cn-light',...args('small-'+i),'--timeout','1'],{env});
    let stdout='',stderr='';child.stdout.on('data',x=>stdout+=x);child.stderr.on('data',x=>stderr+=x);
    child.on('close',status=>resolve({status,stdout,stderr,by:'small-'+i}));
  }));
  const results = await Promise.all(concurrent);
  for (const r of results) assert.equal(r.status,0,r.stderr);
  assert.equal(new Set(results.map(slot)).size,12);
  const snapshot=run('holder',slot(results[0]),'--by',results[0].by);assert.equal(snapshot.status,0,snapshot.stderr);assert.equal(JSON.parse(snapshot.stdout).mine,'yes');
  const status=run('status','devbox-cn-light'); assert.equal(status.status,0,status.stderr);assert.match(status.stdout,/reserved_cores=12/);
  for(const r of results)release(slot(r),r.by);
  // Workspace inventory costs are exact-ID facts. A cold ordinal cannot
  // borrow a warm ordinal's zero cost, and explicit job estimates take priority.
  const costs=path.join(root,'disk-costs.json');fs.writeFileSync(costs,JSON.stringify({[lease(1)]:0}));
  sample({freeGiB:54});
  const cold=run('take',lease(30),...args('cold-ordinal'),'--disk-gib-file',costs);
  assert.equal(cold.status,2,cold.stderr);
  const declared=run('take',lease(30),...args('declared-cold'),'--disk-gib-file',costs,'--disk-gib','50');
  assert.equal(declared.status,2,declared.stderr);
  const exactWarm=run('take',lease(1),...args('warm-exact'),'--disk-gib-file',costs);
  assert.equal(exactWarm.status,0,exactWarm.stderr);release(lease(1),'warm-exact');
  const explicitWarm=run('take',lease(1),...args('declared-warm'),'--disk-gib-file',costs,'--disk-gib','50');
  assert.equal(explicitWarm.status,2,explicitWarm.stderr);
  sample({freeGiB:103});
  const exactBoundary=run('take',lease(30),...args('declared-boundary'),'--disk-gib-file',costs,'--disk-gib','50');
  assert.equal(exactBoundary.status,0,exactBoundary.stderr);
  assert.match(fs.readFileSync(path.join(root,'locks',lease(30)+'.d','info'),'utf8'),/claim_disk\t50/);
  release(lease(30),'declared-boundary');

  // Concurrent heavy/light reservations share all three admission boundaries.
  const batch=specs=>Promise.all(specs.map(({by,pool,extra=[]})=>new Promise(resolve=>{
    const child=start(source,['wait-pool',pool,...args(by),'--timeout','0',...extra],{env});
    let stdout='',stderr='';child.stdout.on('data',x=>stdout+=x);child.stderr.on('data',x=>stderr+=x);
    child.once('close',status=>resolve({by,status,stdout,stderr}));
  })));
  for(const boundary of ['cpu','memory','maximum']) {
    fs.writeFileSync(path.join(root,'machine.conf'),boundary==='maximum'?'DEVBOX_MAX_BYPASS=3\nDEVBOX_MAX_CLAIMS=1\n':'DEVBOX_MAX_BYPASS=3\n');
    sample(boundary==='cpu'?{cores:3}:boundary==='memory'?{memAvailableGiB:8}:{});
    const competing=await batch([{by:boundary+'-heavy',pool:'devbox-cn'},{by:boundary+'-light',pool:'devbox-cn-light'}]);
    assert.equal(competing.filter(r=>r.status===0).length,1,JSON.stringify(competing));
    assert.equal(competing.filter(r=>r.status===2).length,1,JSON.stringify(competing));
    const entries=JSON.parse(fs.readFileSync(path.join(root,'devbox-reservations',host+'.json'),'utf8'));
    assert.equal(entries.length,1);
    if(boundary==='cpu')assert.ok(entries.reduce((sum,e)=>sum+e[1],0)<=3);
    if(boundary==='memory')assert.ok(entries.reduce((sum,e)=>sum+e[2],0)<=4);
    for(const r of competing)if(r.status===0)release(slot(r),r.by);
  }
  // Both categories fit at the exact combined CPU and memory boundaries.
  fs.writeFileSync(path.join(root,'machine.conf'),'DEVBOX_MAX_BYPASS=3\nDEVBOX_MAX_CLAIMS=2\n');
  sample({cores:4,memAvailableGiB:10});
  const fitting=await batch([{by:'fit-heavy',pool:'devbox-cn'},{by:'fit-light',pool:'devbox-cn-light'}]);
  for(const r of fitting)assert.equal(r.status,0,r.stderr);
  assert.equal(new Set(fitting.map(slot)).size,2);
  const full=JSON.parse(fs.readFileSync(path.join(root,'devbox-reservations',host+'.json'),'utf8'));
  assert.equal(full.reduce((sum,e)=>sum+e[1],0),4);assert.equal(full.reduce((sum,e)=>sum+e[2],0),6);
  assert.equal(wait('fit-overflow').status,2);
  for(const r of fitting)release(slot(r),r.by);
  fs.writeFileSync(path.join(root,'machine.conf'),'DEVBOX_MAX_BYPASS=3\n');sample();

  // Every real host gate blocks admission for either default category.
  for(const [field,value,reason] of [['load5',64,'load'],['memAvailableGiB',5,'memory'],['freeGiB',54,'disk'],['io_some_avg60',26,'io-pressure']]){
    sample({[field]:value});const r=wait('gate-'+field);assert.equal(r.status,2,r.stderr);
    assert.match(fs.readFileSync(path.join(root,'log.tsv'),'utf8'),new RegExp('reason='+reason));
  }
  sample();const recovered=wait('io-recover');assert.equal(recovered.status,0,recovered.stderr);release(slot(recovered),'io-recover');
  const probeAt = new Date(Date.now() - 40 * 60_000).toISOString();
  fs.writeFileSync(path.join(root, 'devbox-hosts.json'), JSON.stringify({ [host]: { cores: 64, probedAt: probeAt } }));
  for (const value of [{ at: Date.now()/1000 - 301 }, null]) {
    if (value) sample(value); else fs.unlinkSync(path.join(root, 'devbox-metrics', host + '.json'));
    const stale = run('status', 'devbox-cn'); assert.equal(stale.status, 0, stale.stderr);
    assert.match(stale.stdout, /cores_source=probe .*facts=fresh metrics=STALE-OR-MISSING/);
    for (const kind of ['heavy', 'light']) {
      assert.match(stale.stdout, new RegExp(`${kind} .*gate=CLOSED reason=closed-stale-or-missing-metrics`));
    }
    assert.equal(wait('stale').status, 2);
  }
  const audit = run('audit', '--json'); assert.equal(audit.status, 0, audit.stderr);
  assert.deepEqual(JSON.parse(audit.stdout).hosts[host].warnings, ['stale or missing admission metrics; host admission closed']);
  sample({cores:8});
  const q=path.join(root,'pool-waiters','devbox-cn','waiter.older');fs.mkdirSync(q,{recursive:true});
  const waiter={holder:'large',pid:String(process.pid),host:os.hostname(),order:'00000000000000000001',heartbeat:String(Math.floor(Date.now()/1000)),claim_kind:'HEAVY',claim_cores:'9',claim_mem:'8',claim_disk:'2',need:'node'};
  const publish=()=>fs.writeFileSync(path.join(q,'info'),Object.entries(waiter).map(([k,v])=>k+'\t'+v+'\n').join(''));
  publish();
  const bypass=[];for(let i=0;i<3;i++){const r=wait('bypass-'+i);assert.equal(r.status,0,r.stderr);bypass.push(slot(r));}
  assert.equal(wait('bounded').status,2,'fourth small request must wait for large FIFO head');
  assert.match(fs.readFileSync(path.join(q,'info'),'utf8'),/bypasses\t3/);
  for(let i=0;i<3;i++)release(bypass[i],'bypass-'+i);
  // Placement binds input eligibility to an ID but reserves capacity on its
  // host. Exhausted heads protect that host across other free ordinals.
  waiter.input_allowed_slots=lease(1);waiter.bypasses='3';publish();
  assert.equal(run('wait-pool','devbox-cn-light',...args('placement-exhausted'),'--timeout','0','--hard-exclude-slot',lease(1)).status,2);
  waiter.input_allowed_slots='';waiter.input_eligible_slots=lease(1);publish();
  assert.equal(run('wait-pool','devbox-cn-light',...args('placement-capacity-closed'),'--timeout','0','--hard-exclude-slot',lease(1)).status,2);
  delete waiter.input_eligible_slots;waiter.input_allowed_slots=lease(1);publish();
  const counterDir=path.join(root,'pool-bypasses');
  for(const name of fs.readdirSync(counterDir))fs.unlinkSync(path.join(counterDir,name));
  waiter.bypasses='0';publish();
  const placed=[];
  for(let i=0;i<3;i++) {
    const r=run('wait-pool','devbox-cn-light',...args('placed-'+i),'--timeout','0','--hard-exclude-slot',lease(1));
    assert.equal(r.status,0,r.stderr);assert.notEqual(slot(r),lease(1));placed.push(r);
  }
  assert.equal(run('wait-pool','devbox-cn-light',...args('placed-drain'),'--timeout','0','--hard-exclude-slot',lease(1)).status,2);
  for(let i=0;i<placed.length;i++)release(slot(placed[i]),'placed-'+i);
  delete waiter.input_allowed_slots;
  // A fitting older heavy waiter blocks the other category immediately.
  waiter.claim_cores='3';publish();assert.equal(wait('fitting-head').status,2);
  fs.rmSync(q,{recursive:true});
  // Exercise real queue drainage: a large live waiter acquires after bounded
  // small bypasses return their reservations, without surrendering FIFO order.
  sample({cores:8});
  const blockers=[wait('blocker-0'),wait('blocker-1')];for(const r of blockers)assert.equal(r.status,0,r.stderr);
  const headPaused = path.join(root, 'large-live-waiting');
  const headRefreshed = path.join(root, 'large-live-refreshed');
  const large=new Promise(resolve=>{
    const child=start(source,['wait-pool','devbox-cn',...args('large-live'),'--cores','7','--disk-gib','2','--timeout','2'],
      {env:{...env,PAUSE_MARK:headPaused,SECOND_MARK:headRefreshed}});
    let stdout='',stderr='';child.stdout.on('data',x=>stdout+=x);child.stderr.on('data',x=>stderr+=x);child.on('close',status=>resolve({status,stdout,stderr}));
  });
  // Wait for publication, commit three bypasses, then fence on the next
  // heartbeat. The drain check must see the count survive a head refresh.
  try {
    await until(() => fs.existsSync(headPaused), 'large live waiter did not block and publish');
    const smallLive=[];for(let i=0;i<3;i++){const r=wait('small-live-'+i);assert.equal(r.status,0,r.stderr);smallLive.push(r);}
    fs.writeFileSync(headPaused + '.release', '');
    await until(() => fs.existsSync(headRefreshed), 'large live waiter did not refresh after three bypasses');
    const drain = wait('drain-head'); assert.equal(drain.status, 2, drain.stderr);
    for(let i=0;i<blockers.length;i++)release(slot(blockers[i]),'blocker-'+i);
    for(let i=0;i<smallLive.length;i++)release(slot(smallLive[i]),'small-live-'+i);
  } finally {
    fs.writeFileSync(headPaused + '.release', '');
    fs.writeFileSync(headRefreshed + '.release', '');
  }
  const admittedLarge=await large;assert.equal(admittedLarge.status,0,admittedLarge.stderr);release(slot(admittedLarge),'large-live');
  sample();
  const barrier=path.join(root,'claim-barrier');fs.mkdirSync(barrier);
  const tentative=new Promise(resolve=>{
    const child=start(source,['wait-pool','devbox-cn',...args('provisional'),'--timeout','1'],{env:{...env,RES_TEST_POOL_CLAIM_BARRIER:barrier}});
    let stdout='',stderr='';child.stdout.on('data',x=>stdout+=x);child.stderr.on('data',x=>stderr+=x);child.on('close',status=>resolve({status,stdout,stderr}));
  });
  await until(() => fs.readdirSync(barrier).length, 'older provisional claim did not reach commit barrier');
  try {
    const provisionalFollower=wait('provisional-follower');
    assert.equal(provisionalFollower.status,2,`younger preserves older provisional host reservation: ${provisionalFollower.stderr}`);
  } finally {
    fs.writeFileSync(path.join(barrier,'release'),'');
  }
  const committedTentative=await tentative;assert.equal(committedTentative.status,0,committedTentative.stderr);release(slot(committedTentative),'provisional');
  sample();const weighted=wait('weighted','devbox-cn',['--cores','7','--mem-gib','9','--disk-gib','4']);assert.equal(weighted.status,0,weighted.stderr);
  const infoFile=path.join(root,'locks',slot(weighted)+'.d','info');assert.match(fs.readFileSync(infoFile,'utf8'),/claim_cores\t7/);
  const reserveFile=path.join(root,'devbox-reservations',host+'.json');const records=JSON.parse(fs.readFileSync(reserveFile,'utf8'));records[0][0]-=1000;fs.writeFileSync(reserveFile,JSON.stringify(records));
  sample({cores:8});const persisted=wait('persisted','devbox-cn',['--cores','2']);assert.equal(persisted.status,2,persisted.stderr);release(slot(weighted),'weighted');
  // Low live usage must not erase two existing 3-core declarations on an
  // 8-core host, even when an old per-core setting allows more than 8.
  const configFile=path.join(root,'machine.conf');const originalConfig=fs.readFileSync(configFile,'utf8');
  fs.appendFileSync(configFile,'DEVBOX_LOAD_PER_CORE=1.5\nDEVBOX_MAX_CLAIMS=4\n');
  const held=[wait('low-live-0','devbox-cn'),wait('low-live-1','devbox-cn')];
  held.forEach(result=>assert.equal(result.status,0,result.stderr));
  const liveDir=path.join(root,'devbox-live-usage');fs.mkdirSync(liveDir);
  const observed=Date.now()/1000;
  for(const [start, , , , owner] of JSON.parse(fs.readFileSync(reserveFile,'utf8'))) {
    fs.writeFileSync(path.join(liveDir,owner.slot+'.json'),JSON.stringify({owner,at:observed,firstObservedAt:start,cores:0.25,rssBytes:1048576}));
  }
  sample({cores:8,load5:0.5});
  assert.deepEqual(JSON.parse(run('pool-capacity','devbox-cn').stdout)[host],{claims:0,gate:'load'});
  assert.deepEqual(JSON.parse(run('pool-capacity','devbox-cn-light').stdout)[host],{claims:2,gate:'headroom'});
  const third=wait('third-heavy','devbox-cn');assert.equal(third.status,2,third.stderr);
  assert.equal(run('take',lease(3),...args('named-heavy')).status,2);
  release(slot(held[0]),'low-live-0');
  const fits=wait('fits-after-return','devbox-cn');assert.equal(fits.status,0,fits.stderr);
  release(slot(fits),'fits-after-return');release(slot(held[1]),'low-live-1');
  fs.rmSync(liveDir,{recursive:true});fs.writeFileSync(configFile,originalConfig);
  assert.notEqual(wait('invalid','devbox-cn',['--cores','0']).status,0);
  // Pending receipts keep their ordinal unavailable; known IDs remain resolvable.
  fs.mkdirSync(path.join(root,'devbox-cleanup-pending'));fs.writeFileSync(path.join(root,'devbox-cleanup-pending',lease(1)+'.json'),'{}');
  const catalog=run('devbox-registry');assert.equal(catalog.status,0,catalog.stderr);assert.ok(JSON.parse(catalog.stdout).some(r=>r.slot===lease(1)));
  assert.equal(JSON.parse(run('slot-host',lease(22)).stdout).host,host);
  fs.rmSync(path.join(root,'devbox-cleanup-pending'),{recursive:true});
  // Dead local small holders reclaim after 15 minutes; the prior owner weight is removed.
  const d=path.join(root,'locks',lease(1)+'.d');fs.mkdirSync(d);
  fs.writeFileSync(path.join(d,'info'),`by\tdead\npid\t2147483647\nhost\t${os.hostname()}\nstart\t${Math.floor(Date.now()/1000)-1000}\nclaim_kind\tLIGHT\nclaim_cores\t1\nclaim_mem\t2\nclaim_disk\t2\n`);
  fs.appendFileSync(path.join(root,'machine.conf'),'DEVBOX_LIGHT_STALE_RECLAIM=1\n');sample();
  const reclaimed=wait('reclaim','devbox-cn-light',['--prefer-slot',lease(1)]);assert.equal(reclaimed.status,0,reclaimed.stderr);assert.equal(slot(reclaimed),lease(1));release(slot(reclaimed),'reclaim');
  // Explicit safety valve is shared across categories.
  fs.appendFileSync(path.join(root,'machine.conf'),'DEVBOX_MAX_CLAIMS=1\n');const limited=wait('first');assert.equal(limited.status,0,limited.stderr);assert.equal(wait('second','devbox-cn').status,2);release(slot(limited),'first');
  const old=`# fixture\ndevbox-cn-1\tremote\topen\t-\trunner@${host} caps=node prefer=node\ndevbox-cn-light\tremote\topen\t-\trunner@${host} caps=node\nheavy-build\tslot\topen\t-\tlocal\n`;
  const converted=migrate(old).text;assert.equal((converted.match(/^devbox-host-/gm)||[]).length,1);assert.match(converted,/aliases=devbox-cn-1,devbox-cn-light/);assert.match(converted,/heavy-build\tslot/);
  assert.throws(()=>migrate(old.replace('remote\topen','remote\tnever')),/conflicting/);
  fs.writeFileSync(path.join(root,'resources.tsv'),converted);
  const legacy=run('slot-host','devbox-cn-light');assert.equal(legacy.status,0,legacy.stderr);assert.equal(JSON.parse(legacy.stdout).host,host);
  const legacyDir=path.join(root,'locks','devbox-cn-light.d');fs.mkdirSync(legacyDir);
  fs.writeFileSync(path.join(legacyDir,'info'),`by\tlegacy-live\npid\t${process.pid}\nhost\t${os.hostname()}\nstart\t${Math.floor(Date.now()/1000)}\n`);
  release('devbox-cn-light','legacy-live');
  assert.equal(run('take','devbox-host-fixture',...args('host-row')).status,1);
  fs.writeFileSync(path.join(root,'resources.tsv'),`devbox-host-fixture\tremote\topen\t-\trunner@${host} caps=node\n`);
  const excluded=wait('exclude-first','devbox-cn-light',['--exclude-slot',lease(1),'--exclude-reason','fixture']);
  assert.equal(excluded.status,0,excluded.stderr);assert.notEqual(slot(excluded),lease(1));release(slot(excluded),'exclude-first');
  // The migration operates only on explicit fixture files, with default dry-run.
  const registry=path.join(root,'migration.tsv');fs.writeFileSync(registry,old);
  const migration=fileURLToPath(new URL('../../devbox-host-migrate.mjs',import.meta.url));
  const cli=(...extra)=>spawnSync(process.execPath,[migration,'--registry',registry,...extra],{encoding:'utf8'});
  assert.equal(cli().status,0);assert.equal(fs.readFileSync(registry,'utf8'),old);
  assert.equal(cli('--apply').status,0);assert.equal(fs.readFileSync(registry+'.pre-dynamic','utf8'),old);
  assert.equal(cli('--rollback').status,0);assert.ok(fs.readFileSync(registry,'utf8').startsWith(old.trimEnd()));assert.match(fs.readFileSync(registry,'utf8'),/leases-only/);
  fs.copyFileSync(registry, path.join(root, 'resources.tsv'));
  sample({ at: Date.now()/1000 - 301 });
  const legacyStatus = run('status', 'devbox-cn-1'); assert.equal(legacyStatus.status, 0, legacyStatus.stderr);
  assert.match(legacyStatus.stdout, /heavy admitted=0\/1 gate=OPEN reason=static-stale-or-missing-metrics/);
  console.log('PASS dynamic leases: concurrent weights, gates, combined bounded FIFO, persistent reservations, aliases, pending cleanup, stale reclaim, migration/rollback');
  console.log(`ALL ${assertionCount} ASSERTIONS PASSED`);
} finally {
  for (const child of children) child.kill('SIGTERM');
  fs.rmSync(root,{recursive:true});
}
