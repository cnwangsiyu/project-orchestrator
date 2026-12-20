import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { commandOutcome, remoteScripts, withStateLock } from '../devbox-run.mjs';
import { fingerprint, duration, manifest, inputKey, readIndex, indexFile, inputSettings, placement, observedCost, warmCost, warmInput, seedProgress, uniqueInputs, uploadSeconds, watchSeedUpload, preparationBudget } from '../lib/devbox-inputs.mjs';
const root = fs.mkdtempSync(path.join(os.tmpdir(),'input-scenarios-'));
try {
  const absentMount = path.join(root, 'not-a-mount');
  const layout = Buffer.from(JSON.stringify({ root, inputsMount: absentMount, inputs: [] })).toString('base64');
  const guarded = spawnSync('python3', ['-c', remoteScripts.inputs, layout], { encoding: 'utf8' });
  assert.equal(guarded.status, 72, guarded.stderr);
  assert.match(guarded.stderr, /DEVBOX_INPUTS_MOUNT_UNAVAILABLE/);
  assert.equal(fs.existsSync(path.join(root, 'inputs')), false, 'an absent mount must not create cache state on the runner disk');
  const progress={phase:'verify',bytesReceived:10240,readSec:0.1,extractSec:0.2,verifySec:0,publishSec:0};
  assert.deepEqual(seedProgress('DEVBOX_INPUT_SEED='+JSON.stringify({...progress,unexpected:'fixture'})),progress);
  for(const value of ['unrelated','DEVBOX_INPUT_SEED={bad}', 'DEVBOX_INPUT_SEED='+JSON.stringify({...progress,phase:'unknown'}),
    'DEVBOX_INPUT_SEED='+JSON.stringify({...progress,readSec:-1}), 'DEVBOX_INPUT_SEED='+JSON.stringify({...progress,bytesReceived:null})])
    assert.equal(seedProgress(value),null,'invalid seed telemetry is ignored');
  const hash = 'a'.repeat(64);
  const archive=manifest([`name=gate,hash=${'b'.repeat(64)},archiveHash=${hash},rebuildable=yes,cost=60s,size=2,seed=archive.tar`])[0];
  assert.equal(archive.archiveHash,hash);assert.ok(inputKey(archive).endsWith('+'+hash));
  assert.equal(uniqueInputs([archive,{...archive,name:'other',hash:'c'.repeat(64)}]).length,1);
  for(const value of ['none','bad']) assert.throws(()=>manifest([`name=x,hash=${hash},archiveHash=${value},rebuildable=yes,cost=1s,size=1`]));
  assert.throws(()=>manifest([`name=x,hash=none,archiveHash=${hash},rebuildable=yes,cost=1s,size=1`]));
  assert.throws(()=>manifest([`name=x,hash=${hash},archiveHash=${hash},rebuildable=yes,cost=1s,size=1`]),/requires a seed/);
  const coldArchive={...archive,archiveBytes:1000*1e6};
  const rateOptions={now:1001,uploadRates:{one:{at:1000,MBps:0.4},two:{at:1000,MBps:10}},deadlineSec:500};
  const transferRows=[{slot:'slow',host:'one'},{slot:'fast',host:'two'}];
  const transferPlan=placement(transferRows,[coldArchive],{}, {},rateOptions);
  assert.equal(transferPlan[0].eligible,false);assert.match(transferPlan[0].hardReasons[0],/exceeds remaining/);
  assert.equal(transferPlan[1].eligible,true);assert.equal(transferPlan[1].transferSec,140);
  const cached=placement(transferRows,[coldArchive],{one:{inputs:{[inputKey(coldArchive)]:{verifiedAt:1000}}}}, {},rateOptions);
  assert.equal(cached[0].eligible,true);assert.equal(cached[0].rebuildSec,0);assert.equal(cached[0].cachedSeed,true);
  assert.equal(uploadSeconds(coldArchive,{at:1,MBps:10},1001),null,'stale rates must be remeasured');
  assert.equal(uploadSeconds({ ...coldArchive, seedBytes: 40e6 },{at:1000,MBps:2},1001),40,'estimate uses the wire archive, not the inner file size');
  assert.equal(placement([{slot:'cold',host:'one'}],[{...coldArchive,seedBytes:40e6}],{},{},{now:1001,uploadRates:{one:{at:1,MBps:10}}})[0].unmeasuredUpload,true);
  const packageProbe = { ...archive, seedBytes: Math.ceil(1.05 * 1024 ** 3) };
  const slowRate = { one: { at: 1000, MBps: 2 } };
  const budget = preparationBudget([packageProbe], slowRate, { now: 1001 });
  assert.equal(budget.queueTimeoutMin, 23);
  assert.equal(budget.rateSource, 'measured');
  assert.equal(placement([transferRows[0]], [packageProbe], {}, {}, {
    now: 1001, uploadRates: slowRate, deadlineSec: budget.queueTimeoutMin * 60 - 300,
  })[0].eligible, true, '1.05 GiB at 2 MB/s admits with preparation headroom');
  assert.equal(placement([transferRows[0]], [packageProbe], {}, {}, {
    now: 1001, uploadRates: slowRate, deadlineSec: 300,
  })[0].eligible, false, 'the former five-minute budget refuses the same package');
  assert.equal(preparationBudget([{ ...packageProbe, seedBytes: 1024 }], slowRate, { now: 1001 }).queueTimeoutMin, 20);
  assert.equal(preparationBudget([packageProbe], { one: { at: 1, MBps: 100 } }, { now: 1001 }).queueTimeoutMin, 23);
  for (const rate of [undefined, { at: 1000, MBps: 0 }, { at: 1000, MBps: NaN }, { at: 1002, MBps: 100 }])
    assert.equal(preparationBudget([packageProbe], { one: rate }, { now: 1001 }).MBps, 2);
  assert.equal(preparationBudget([packageProbe], {}, { now: 1001 }).queueTimeoutMin, 23);
  assert.equal(preparationBudget([packageProbe], {
    ...slowRate, two: { at: 1000, MBps: 20 },
  }, { now: 1001 }).MBps, 2, 'budget covers the slowest compatible fresh rate');
  assert.ok(preparationBudget([{ ...packageProbe, seedBytes: packageProbe.seedBytes * 2 }], slowRate,
    { now: 1001 }).queueTimeoutMin > budget.queueTimeoutMin, 'larger archives receive more time');
  assert.equal(preparationBudget([packageProbe, { ...packageProbe, name: 'alias' }], slowRate,
    { now: 1001 }).archiveBytes, packageProbe.seedBytes, 'unchanged archive aliases consume one transfer');
  assert.throws(() => preparationBudget([{ ...packageProbe, seedBytes: 100e9 }], slowRate,
    { now: 1001 }), /exceeds.*120.*prewarm/);
  assert.throws(() => preparationBudget([{ ...packageProbe, seedBytes: NaN }], slowRate,
    { now: 1001 }), /invalid preparation/);
  // Receiver reports every 5 seconds; the watch checks every second.
  const steady = mbps => [[Infinity, mbps]];
  const traces = [
    { name:'noisy first window', mb:900, budget:240, rates:[[10,3], ...steady(5)], finish:184 },
    { name:'steady 4.6 MB/s', mb:900, budget:240, rates:steady(4.6), finish:196 },
    { name:'steady 4.8 MB/s', mb:900, budget:240, rates:steady(4.8), finish:188 },
    { name:'30s slow start then 8 MB/s', mb:900, budget:240, rates:[[30,1], ...steady(8)], finish:139 },
    { name:'30s slow start then 10 MB/s', mb:1000, budget:300, rates:[[30,1], ...steady(10)], finish:127 },
    { name:'60s slow start then 20 MB/s', mb:1000, budget:300, rates:[[60,1], ...steady(20)], finish:107 },
    { name:'15s quiet with slack', mb:1000, budget:3600, rates:[[40,5], [15,0], ...steady(5)], finish:215 },
    { name:'120s quiet with slack', mb:1000, budget:3600, rates:[[40,5], [120,0], ...steady(5)], finish:320 },
    { name:'hopeless 1 GB', mb:1000, budget:240, rates:steady(1), abort:[105,110] },
    { name:'hopeless 10 GB', mb:10000, budget:600, rates:steady(2), abort:[505,510] },
    { name:'full stall after 50 MB', mb:1000, budget:240, rates:[[10,5], ...steady(0)], abort:[68,80] },
  ];
  assert.equal(uploadSeconds({ ...coldArchive, archiveBytes:900e6 },{at:1000,MBps:5},1001),240,
    'the review trace uses the exact guarded preflight estimate at 5 MB/s');
  for (const { name, mb, budget, rates, finish, abort } of traces) {
    let second = 0, bytesReceived = 0, segment = 0, elapsed = 0, refusal;
    const watch = watchSeedUpload(mb*1e6, () => (budget-second)*1000, { now:() => second*1000, plannedMBps:5 });
    watch.observe({ phase:'receive-extract', bytesReceived });
    while (second < budget && bytesReceived < mb*1e6) {
      const [duration, mbps] = rates[segment];
      bytesReceived = Math.min(mb*1e6, bytesReceived + mbps*1e6);
      if (++elapsed === duration) { segment++; elapsed = 0; }
      second++;
      if (bytesReceived === mb*1e6) watch.observe({ phase:'verify', bytesReceived });
      else if (second % 5 === 0) watch.observe({ phase:'receive-extract', bytesReceived });
      refusal = watch.check();
      if (refusal) break;
    }
    if (abort) {
      assert.ok(refusal, `${name} must abort before the deadline`);
      assert.ok(second >= abort[0] && second <= abort[1], `${name} abort at ${second}s outside ${abort.join('–')}s`);
      assert.equal(refusal.estimateSec, refusal.remainingBytes / (refusal.MBps * 1e6), `${name} must project at the raw rate`);
    } else {
      assert.equal(refusal,null,`${name} must not abort at ${second}s`);
      assert.equal(bytesReceived,mb*1e6,name);
      assert.equal(second,finish,name);
    }
  }
  let time = 0;
  const watch = watchSeedUpload(1e9, () => 60000-time, { now:() => time });
  watch.observe({ phase:'receive-extract', bytesReceived:0 });
  time = 10000; watch.observe({ phase:'receive-extract', bytesReceived:120e6 });
  assert.equal(watch.check(),null);
  time = 15000; watch.observe({ phase:'receive-extract', bytesReceived:150e6 });
  assert.equal(watch.check(),null,'even enough bytes and two overruns need a minimum observation time');
  time = 20000; watch.observe({ phase:'verify', bytesReceived:930e6 });
  time = 59000; assert.equal(watch.check(),null,'receiver verification is not a transfer stall');
  const [input] = manifest([`name=sdk,hash=${hash},rebuildable=yes,cost=27m,size=20`]);
  assert.throws(()=>manifest([`name=sdk,name=other,hash=${hash},rebuildable=yes,cost=1s,size=1`]));
  assert.equal(input.costSec,1620); assert.equal(duration('43s'),43);
  for (const value of ['bad','-1s','25h']) assert.throws(() => duration(value));
  for (const extra of [',surprise=yes',',path=relative',',seed=cmd:prepare']) {
    const base = extra.includes('seed') ? 'name=state,hash=none,rebuildable=no,cost=0s,size=0' : `name=sdk,hash=${hash},rebuildable=yes,cost=27m,size=20`;
    assert.throws(() => manifest([base+extra]));
  }
  assert.throws(() => manifest([`name=sdk,hash=${hash},rebuildable=yes,cost=1s,size=0`,`name=sdk,hash=${hash},rebuildable=yes,cost=2s,size=0`]));
  const rows = [{slot:'warm',host:'one'},{slot:'cold',host:'two'}];
  const indices = {one:{inputs:{[inputKey(input)]:{verifiedAt:1000}}}};
  const options = {now:1001,holds:{warm:{start:900}},durations:{warm:700}};
  const score = cost => placement(rows,[{...input,costSec:cost}],indices,{},options).toSorted((a,b) => a.totalSec-b.totalSec)[0].slot;
  assert.equal(score(1620),'warm','600s wait beats 27m rebuild');
  assert.equal(score(45),'cold','free cold slot beats 600s wait for cheap rebuild');
  const pinned = placement(rows,[{...input,rebuildable:false}],indices,{},options);
  assert.equal(pinned[0].eligible,true); assert.equal(pinned[1].eligible,false); assert.match(pinned[1].hardReasons[0],/sdk/);
  const live = { ...options, holds: { warm: { start: 900, expected_sec: '120' } } };
  assert.equal(placement(rows,[input],indices,{},live)[0].waitSec,19,'live holder estimate overrides slot history');
  assert.equal(placement(rows,[input],indices,{}, {...live,now:1030})[0].waitSec,120,'overdue holder keeps its estimate');
  assert.equal(placement(rows,[input],indices,{}, {...options,now:1300})[0].rebuildSec,1620,'expired verification does not pin');
  assert.equal(placement(rows,[],{}, {}, {now:1001})[0].rebuildSec,0);
  assert.equal(observedCost(input,{inputs:{[inputKey(input)]:[45,50]}}),1620);
  assert.equal(observedCost(input,{inputs:{[inputKey(input)]:[45,500,50]}}),50);
  assert.equal(warmCost({cold:[1620],warm:[43]},undefined),1577);
  assert.equal(warmCost({},1620),1620);
  assert.equal(warmInput('p','repo','branch',100).name,warmInput('p','repo','branch',100).name);
  assert.notEqual(warmInput('p','repo','other',100).name,warmInput('p','repo','branch',100).name);
  assert.deepEqual(readIndex(root,'one'),{version:1,inputs:{}});
  fs.mkdirSync(path.dirname(indexFile(root,'one')),{recursive:true});
  fs.writeFileSync(indexFile(root,'one'),JSON.stringify({version:1,inputs:indices.one.inputs}));
  assert.deepEqual(readIndex(root,'one'),{version:1,inputs:indices.one.inputs});
  assert.equal(inputSettings(root).enabled,true);
  fs.writeFileSync(path.join(root,'machine.conf'),'DEVBOX_REBUILD_PLACEMENT=0\nDEVBOX_INPUT_TTL_SECONDS=60\n');
  assert.deepEqual(inputSettings(root),{enabled:false,ttlSec:60,maxWaitSec:2700,seedMaxSec:300});
  fs.writeFileSync(path.join(root,'machine.conf'),'DEVBOX_INPUT_TTL_SECONDS=0\n');assert.throws(() => inputSettings(root));
  const file=path.join(root,'archive.tar');fs.writeFileSync(file,'named test input\n');
  const directory=path.join(root,'directory');fs.mkdirSync(directory);fs.writeFileSync(path.join(directory,'z.txt'),'last');fs.writeFileSync(path.join(directory,'a.txt'),'first');
  const script=fileURLToPath(new URL('../devbox-run.mjs',import.meta.url));
  for (const [target,kind] of [[file,'file'],[directory,'directory']]) {
    const result=spawnSync(process.execPath,[script,'input-hash',target],{encoding:'utf8'});
    assert.equal(result.status,0,result.stderr);const actual=JSON.parse(result.stdout);
    assert.deepEqual(actual,{...await fingerprint(target),kind});
    if(kind==='file') assert.equal(actual.hash,createHash('sha256').update(fs.readFileSync(file)).digest('hex'));
    const data={root,inputs:[{path:target,hash:actual.hash,key:'fixture',sizeGiB:0.01}]};
    const remote=spawnSync('python3',['-c',remoteScripts.inputs,Buffer.from(JSON.stringify(data)).toString('base64')],{encoding:'utf8'});
    assert.equal(remote.status,0,remote.stderr);const [verified]=JSON.parse(remote.stdout);
    assert.equal(verified.present,true);assert.equal(verified.bytes,actual.bytes);
  }

  const lockFile=path.join(root,'crashed-state'), lock=lockFile+'.lock';
  fs.mkdirSync(lock);fs.writeFileSync(path.join(lock,'owner'),'2147483647');
  let merged=false;
  await withStateLock(lockFile,()=>{merged=true;fs.writeFileSync(lockFile,'merged');},10,{cancel:0});
  assert.equal(merged,true);assert.equal(fs.existsSync(lock),false,'crashed holder lock is recovered');
  fs.mkdirSync(lock);fs.writeFileSync(path.join(lock,'owner'),String(process.pid));
  await assert.rejects(withStateLock(lockFile,()=>assert.fail('expired lock entered'),1500,undefined,Date.now()), error => {
    assert.match(error.message,/state lock deadline expired/);
    assert.equal(commandOutcome(error.code,undefined,undefined,false).outcome,'preparation-failed');
    assert.equal(commandOutcome(error.code).outcome,'command-timeout','a recorded command exit 124 still means timeout');
    return true;
  });
  const state={cancel:0}, started=Date.now();let ran=false;
  const cancel=setTimeout(()=>{state.cancel=143;},100);
  await assert.rejects(withStateLock(lockFile,()=>{ran=true;},1500,state),error=>error.code===143 && /cancelled while waiting/.test(error.message));
  clearTimeout(cancel);assert.equal(ran,false);assert.ok(Date.now()-started<1500);assert.equal(fs.existsSync(lock),true,'cancel leaves the live holder intact');
  fs.rmSync(lock,{recursive:true});

  const receiverRoot=path.join(root,'receiver'), cache=path.join(receiverRoot,'inputs/.archive-cache');
  fs.mkdirSync(cache,{recursive:true});
  const seedDir=path.join(root,'seed-source');fs.mkdirSync(seedDir);fs.writeFileSync(path.join(seedDir,'content'),'fixture payload'.repeat(1000));
  const seed=await fingerprint(path.join(seedDir,'content')), archiveFile=path.join(root,'seed.tar');
  assert.equal(spawnSync('tar',['-cf',archiveFile,'-C',seedDir,'content'],{env:{...process.env,COPYFILE_DISABLE:'1'}}).status,0);
  const data={root:receiverRoot,path:path.join(cache,seed.hash),hash:seed.hash,archiveHash:seed.hash,sizeGiB:0.01};
  const encoded=Buffer.from(JSON.stringify(data)).toString('base64');
  const child=spawn('python3',['-c',remoteScripts.seed,encoded],{stdio:['pipe','ignore','ignore']});
  child.stdin.on('error',()=>{});child.stdin.write(fs.readFileSync(archiveFile).subarray(0,1024));
  const interrupted=new Promise(resolve=>child.once('close',resolve));
  let tmp;const until=Date.now()+5000;
  while(!tmp && Date.now()<until){tmp=fs.readdirSync(cache).find(name=>name.startsWith('tmp') && fs.existsSync(path.join(cache,name,'.upload-owner.json')));await new Promise(resolve=>setTimeout(resolve,25));}
  child.kill('SIGKILL');await interrupted;child.stdin.destroy();
  assert.ok(tmp,'interrupted receiver created owned staging');assert.equal(fs.existsSync(data.path),false);
  const old=new Date(Date.now()-8*86400*1000);fs.utimesSync(path.join(cache,tmp),old,old);
  const liveTmp=path.join(cache,'tmp-live');fs.mkdirSync(liveTmp);
  fs.writeFileSync(path.join(liveTmp,'.upload-owner.json'),JSON.stringify({pid:process.pid,uid:process.getuid(),start:null}));fs.utimesSync(liveTmp,old,old);
  const youngTmp=path.join(cache,'tmp-young');fs.mkdirSync(youngTmp);
  const foreignTmp=path.join(cache,'tmp-foreign');fs.mkdirSync(foreignTmp);fs.writeFileSync(path.join(foreignTmp,'.upload-owner.json'),JSON.stringify({pid:2147483647,uid:process.getuid()+1,start:null}));fs.utimesSync(foreignTmp,old,old);
  const linked=path.join(cache,'tmp-linked');fs.symlinkSync(seedDir,linked);
  const activeHash='b'.repeat(64), activeSeed=path.join(cache,activeHash);fs.writeFileSync(activeSeed,'live seed');fs.utimesSync(activeSeed,old,old);
  const active=path.join(receiverRoot,'runs','active');fs.mkdirSync(active,{recursive:true});fs.writeFileSync(path.join(active,'inputs.json'),JSON.stringify({package:activeSeed}));
  fs.writeFileSync(path.join(active,'done.json'),JSON.stringify({run:'active',gone:false}));
  const unused=[];
  for(let i=0;i<20;i++){const target=path.join(cache,i.toString(16).padStart(64,'0'));fs.writeFileSync(target,'old seed');fs.utimesSync(target,old,old);unused.push(target);}
  const retry=spawnSync('python3',['-c',remoteScripts.seed,encoded],{input:fs.readFileSync(archiveFile),encoding:'utf8'});
  assert.equal(retry.status,0,retry.stderr);assert.equal(fs.readFileSync(data.path,'utf8'),fs.readFileSync(path.join(seedDir,'content'),'utf8'));
  assert.equal(fs.statSync(data.path).mode&0o777,0o444);assert.equal(fs.existsSync(path.join(cache,tmp)),false,'retry cleans dead stale staging');
  assert.ok([liveTmp,youngTmp,foreignTmp,linked,activeSeed].every(p=>fs.existsSync(p)),'live, young, foreign and referenced entries survive');
  assert.equal(unused.filter(p=>!fs.existsSync(p)).length,15,'staging plus file eviction is bounded to sixteen removals');
  // Unknown live maps fail closed. Completed runs release references only with matching gone receipts.
  fs.writeFileSync(path.join(active,'inputs.json'),'{broken');
  const again=spawnSync('python3',['-c',remoteScripts.seed,encoded],{input:fs.readFileSync(archiveFile),encoding:'utf8'});assert.equal(again.status,0,again.stderr);
  assert.equal(unused.filter(p=>!fs.existsSync(p)).length,15);
  fs.writeFileSync(path.join(active,'inputs.json'),JSON.stringify({package:activeSeed}));fs.writeFileSync(path.join(active,'done.json'),JSON.stringify({run:'active',gone:true}));
  const completed=spawnSync('python3',['-c',remoteScripts.seed,encoded],{input:fs.readFileSync(archiveFile),encoding:'utf8'});assert.equal(completed.status,0,completed.stderr);
  assert.equal(fs.existsSync(activeSeed),false,'completed receipt releases old seed reference');
  fs.utimesSync(data.path,old,old);
  const aliasData={root:receiverRoot,inputs:[{path:data.path,hash:seed.hash,key:'legacy-alias',sizeGiB:0.01}]};
  const aliasVerified=spawnSync('python3',['-c',remoteScripts.inputs,Buffer.from(JSON.stringify(aliasData)).toString('base64')],{encoding:'utf8'});
  assert.equal(aliasVerified.status,0,aliasVerified.stderr);assert.equal(JSON.parse(aliasVerified.stdout)[0].present,true);
  assert.ok(Date.now()-fs.statSync(data.path).mtimeMs<5000,'an index alias without archiveHash refreshes cache age before publishing its path');
  const maintenance=remoteScripts.seed.slice(0,remoteScripts.seed.indexOf('seed_progress='))+"with archive_lock() as cache:\n    archive_maintain(cache,pathlib.Path(d['path']))\n";
  const maintain=()=>{const result=spawnSync('python3',['-c',maintenance,encoded],{encoding:'utf8'});assert.equal(result.status,0,result.stderr);};
  const aged=new Date(Date.now()-2*86400*1000), oversized=path.join(cache,'c'.repeat(64));
  fs.closeSync(fs.openSync(oversized,'w'));fs.truncateSync(oversized,21*1073741824);fs.utimesSync(oversized,aged,aged);maintain();
  assert.equal(fs.existsSync(oversized),false,'byte bound evicts old unreferenced sparse file before seven-day expiry');
  const countFiles=[];
  for(let i=100;i<228;i++){const entry=path.join(cache,i.toString(16).padStart(64,'0'));fs.writeFileSync(entry,'count fixture');fs.utimesSync(entry,aged,aged);countFiles.push(entry);}
  maintain();assert.equal(countFiles.filter(p=>!fs.existsSync(p)).length,1,'file-count target keeps 128 entries including the protected current seed');
  console.log('PASS crashed lock recovery, cancellation during lock wait, interrupted receiver retry, owner/age guards, live references and bounded eviction');

  console.log('PASS manifest validation, warm/cold placement, hard pins, TTL, observed medians, index and kill switch');
} finally { fs.rmSync(root,{recursive:true,force:true}); }
