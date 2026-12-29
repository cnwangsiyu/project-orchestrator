#!/usr/bin/env node
import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
// PATH shims exercise the real Git bundle/worktree/overlay code without network.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';


const script = fileURLToPath(new URL('../devbox-run.mjs', import.meta.url));
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'devbox-scenarios-'));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
// Keep only explicit suite controls and the installed tool PATH. Shared fixture
// helpers also spawn Git directly, so isolate the test process before importing
// runner modules that capture their environment at module initialization.
const controls = Object.fromEntries(['DEVBOX_TEST_CASE', 'DEVBOX_TEST_TIMEOUT_MIN', 'DEVBOX_TEST_WATCHDOG_MS']
  .filter(name => process.env[name] !== undefined).map(name => [name, process.env[name]]));
const fixtureEnv = Object.fromEntries(['PATH', 'SystemRoot', 'WINDIR', 'COMSPEC', 'PATHEXT']
  .filter(name => process.env[name] !== undefined).map(name => [name, process.env[name]]));
Object.assign(fixtureEnv, { HOME: path.join(temp, 'home'), TMPDIR: temp, TMP: temp, TEMP: temp,
  LANG: 'C', LC_ALL: 'C', TZ: 'UTC', PYTHONDONTWRITEBYTECODE: '1',
  GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: os.devNull,
  GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
  GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' });
fs.mkdirSync(fixtureEnv.HOME);
// Apple's git shim repeatedly resolves Xcode under a synthetic HOME. Resolve
// the installed binary once, retaining fixture shims ahead of it in each PATH.
const gitBin = path.resolve(execFileSync('git', ['--exec-path'], { env: fixtureEnv, encoding: 'utf8' }).trim(), '../../bin/git');
if (fs.existsSync(gitBin)) fixtureEnv.PATH = `${path.dirname(gitBin)}:${fixtureEnv.PATH}`;
process.env = { ...fixtureEnv, ...controls };
const { parseArgs, readRegistry, remoteScripts, storeIdentity, submoduleOrigin, makeBundle, cpuBudget, cpuEnvironment, parseUnits, discoverUnits, assignUnits, planShards, runBudgets, commandOutcome, runDataCleanupPython } = await import('../devbox-run.mjs');
const { makeSubmoduleFixture } = await import('./devbox-submodule-fixture.mjs');
const { fingerprint, inputKey, indexFile } = await import('../lib/devbox-inputs.mjs');
const { transferFindings } = await import('../lib/devbox-transfer-check.mjs');
const { retentionPython } = await import('../lib/devbox-retention.mjs');
const { runTmpdirPython } = await import('../lib/devbox-tmpdir.mjs');
const { muxFailure, muxRetrySafe } = await import('../lib/devbox-ssh.mjs');

const git = (repo, ...args) => execFileSync('git', ['-C', repo, ...args], { env: fixtureEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
let count = 0;
function fixture(options = {}) {
  const dir = path.join(options.canonical ? fs.realpathSync(temp) : temp, `case-${++count}`), bin = path.join(dir, 'bin'), shared = path.join(dir, 'shared'), repo = path.join(dir, 'source');
  const home = path.join(dir, 'home');
  for (const p of [bin, shared, repo, home, path.join(shared, 'locks')]) fs.mkdirSync(p, { recursive: true });
  const cleanupPython = 'import os,sys,json,pathlib,time\n' + retentionPython + runDataCleanupPython + '\nd=json.loads(sys.stdin.read())\nproc_root=pathlib.Path(d["control"])/"fixture-proc"\nproc_root.mkdir(parents=True,exist_ok=True)\ndocker_workspace_live=lambda workspace: False\nprint(json.dumps(cleanup_run_data(d,proc_root)))\n';
  const cleanupOutputPython = 'import json,sys,pathlib\n' + runDataCleanupPython + '\nprint_data_cleanup(json.loads(sys.stdin.read()))\n';
  const tmpdirPython = 'import os,json,pathlib,sys\n' + runTmpdirPython + '\nctl=pathlib.Path(sys.argv[2])\nif sys.argv[1]=="create": print(create_run_tmpdir(ctl))\nelse: cleanup_run_tmpdir(ctl)\n';
  const config = { realRes: fileURLToPath(new URL('../res/res', import.meta.url)), dir, shared, cleanupPython, cleanupOutputPython, tmpdirPython, hosts: ['192.0.2.1', '192.0.2.2'], ...options };
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(config));
  const rows = [
    'devbox-cn-1\tremote\topen\t-\tfirst alice@192.0.2.1 caps=node',
    'devbox-cn-2\tremote\topen\t-\tsecond bob@192.0.2.2 caps=node,vesdk-android',
    'devbox-cn-light\tremote\topen\t-\tfirst alice@192.0.2.1 caps=node',
    'devbox-cn-light-2\tremote\topen\t-\tsecond bob@192.0.2.2 caps=node,vesdk-android',
    'devbox-cn-3\tremote\tnever\t-\tretired nobody@192.0.2.3 caps=node',
    'devbox-cn-4\tremote\task-user\t-\tpending nobody@192.0.2.4 caps=node',
  ];
  fs.writeFileSync(path.join(shared, 'resources.tsv'), options.dynamic ? 'devbox-host-first\tremote\topen\t-\talice@192.0.2.1 caps=node\n' : rows.join('\n') + '\n');
  git(repo, 'init', '-q'); git(repo, 'config', 'user.name', 'Fixture'); git(repo, 'config', 'user.email', 'fixture@example.invalid');
  fs.writeFileSync(path.join(repo, 'source.txt'), 'first\n'); fs.writeFileSync(path.join(repo, '.gitignore'), 'build/\nnode_modules/\n');
  git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'first');
  fs.writeFileSync(path.join(bin, 'res'), `#!${process.execPath}\n${fakeRes}`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'ssh'), `#!${process.execPath}\n${fakeSsh}`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'docker'), `#!${process.execPath}\n${shimHeader}\nif(process.argv.slice(2).join(' ')!=='image prune --force')process.exit(9);event('docker-prune');`, { mode: 0o755 });
  const env = { ...fixtureEnv, HOME: home, TMPDIR: dir, TMP: dir, TEMP: dir,
    PATH: `${bin}:${path.dirname(process.execPath)}:${fixtureEnv.PATH}`, RES_DIR: shared, RULES_SHARED: shared, DEVBOX_CACHE_DIR: shared, RES_COMMAND: 'res', DEVBOX_FIXTURE: path.join(dir, 'config.json') };
  return { dir, repo, shared, env, config, events: () => fs.existsSync(path.join(dir, 'events.jsonl')) ? fs.readFileSync(path.join(dir, 'events.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [] };
}

const shimHeader = String.raw`
const fs=require('node:fs'),path=require('node:path'),cp=require('node:child_process');
const c=JSON.parse(fs.readFileSync(process.env.DEVBOX_FIXTURE,'utf8'));
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const event=(op,extra={})=>fs.appendFileSync(path.join(c.dir,'events.jsonl'),JSON.stringify({op,...extra})+'\n');
const flag=(args,name)=>args[args.indexOf(name)+1];
`;
const fakeRes = shimHeader + String.raw`
(async()=>{
const a=process.argv.slice(2), op=a[0], by=flag(a,'--by');
if(c.dynamic||c.realPlacement) {
 if(c.retirementRace&&op==='wait-pool'&&a.includes('retire-artifacts')) {
  const rival=cp.spawnSync(c.realRes,['take','devbox-cn-first-1','--by','fixture-retirement-rival','--project','fixture','--for','race','--pid',String(process.ppid),'--disk-gib','0','--cores','1','--mem-gib','1'],{env:process.env,encoding:'utf8'});
  if(rival.status)throw Error(rival.stderr);event('retirement-race',{slot:'devbox-cn-first-1'});
 }
 const result=cp.spawnSync(c.realRes,a,{env:process.env,encoding:'utf8'});
 process.stdout.write(result.stdout||'');process.stderr.write(result.stderr||'');
 if(result.status===0 && ['take','wait-pool','return'].includes(op)) {
  const batch=/^batch=(.*)$/m.exec(result.stdout);
  const slots=batch ? JSON.parse(batch[1]).leases.map(lease=>lease.slot) : [/^slot=(\S+)$/m.exec(result.stdout)?.[1] || a[1]];
  for(const slot of slots)event(op==='return'?'return':'take',{slot,by,pid:Number(flag(a,'--pid'))});
 }
 process.exit(c.retirementAcquireFailure&&op==='wait-pool'&&a.includes('retire-artifacts') ? 70 : (result.status??1));
}
if(c.noHelp&&(op==='help'||a.includes('--help'))){console.error('res: broken');process.exit(1);}
if(c.liveHelp&&a.includes('--help')){console.error('res: wait-pool needs a resource prefix');process.exit(1);}
if(c.liveHelp&&op==='help'){console.log('res wait-pool <prefix> --by S [--need <cap,cap>] [--prefer-host <ip>] [--prefer-slot <id>] [--exclude-slot <id,...>] [--exclude-host <ip,...>]');return;}
if(a.includes('--help')) {console.log('res wait-pool'+(c.legacy?'':' --prefer-host IP --need CAP --exclude-slot IDS --exclude-host IPS'+(c.preferSlot?' --prefer-slot SLOT':'')+(c.diskCosts?' --disk-gib-file JSON':'')+(c.warmFamily?' --warm-family REF':'')+(c.inputPlacement?' --placement-file JSON':'')));return;}
const rows=fs.readFileSync(path.join(c.shared,'resources.tsv'),'utf8').trim().split('\n').map(l=>{const [slot,kind,policy,,desc]=l.split('\t');return {slot,kind,policy,host:desc.match(/@(\d+\.\d+\.\d+\.\d+)/)?.[1],caps:desc.match(/caps=([\w,-]+)/)?.[1].split(',')||[]};});
if(op==='return'||op==='release-dead'){
 if(c.returnFailure){console.error('fixture lease return failure');process.exit(70);}
 const lock=path.join(c.shared,'locks',a[1]+'.d');
 if(fs.existsSync(lock)){const info=fs.readFileSync(path.join(lock,'info'),'utf8');if(!info.includes('by\t'+by+'\n'))process.exit(9);fs.rmSync(lock,{recursive:true});}
 event('return',{slot:a[1],by});console.log('return '+a[1]);console.log('ack returned');return;
}
if(!['take','wait','wait-pool'].includes(op))process.exit(9);
if(op==='take'&&a.includes('--placement-file'))throw Error('--placement-file requires wait-pool');
event('acquire-call',{args:a,pid:flag(a,'--pid'),warmMarkers:fs.existsSync(path.join(c.shared,'devbox-affinity.json'))?Object.values(JSON.parse(fs.readFileSync(path.join(c.shared,'devbox-affinity.json')))).map(value=>value.verifiedWorkspace):[]});
if(c.acquireProgress&&op==='wait-pool'){
 console.log('waiter-start pool='+a[1]);console.log('ack waiting');
 await sleep(c.progressStderrDelay||0);console.error('rollback/return previous attempt');
 console.log('res: pass 1 started');console.error('res: pass 1 waiting');
 console.error("res: syntax error near unexpected token ')'");
 console.error('res: api_key=fixture-res-value');
 const until=Date.now()+120000;while(!fs.existsSync(path.join(c.dir,'progress-observed'))){if(Date.now()>until)process.exit(9);await sleep(50);}
}
let ids=rows.filter(r=>r.policy==='open'&&(op==='wait-pool'?(a[1].endsWith('light')?/^devbox-cn-light(?:-\d+)?$/.test(r.slot):/^devbox-cn-\d+$/.test(r.slot)):r.slot===a[1]));
for (const [opt,field] of [['--exclude-slot','slot'],['--exclude-host','host']]) if(a.includes(opt))ids=ids.filter(r=>!flag(a,opt).split(',').includes(r[field]));
if(a.includes('--need'))ids=ids.filter(r=>flag(a,'--need').split(',').every(cap=>r.caps.includes(cap)));
if(a.includes('--prefer-host')) ids.sort((x,y)=>Number(y.host===flag(a,'--prefer-host'))-Number(x.host===flag(a,'--prefer-host')));
if(a.includes('--prefer-slot')) ids.sort((x,y)=>Number(y.slot===flag(a,'--prefer-slot'))-Number(x.slot===flag(a,'--prefer-slot')));
let cancelled=false;process.on('SIGTERM',()=>{cancelled=true;});
const deadline=Date.now()+Number(a.includes('--timeout')?flag(a,'--timeout'):0)*60000;
if(c.admissionDelay&&op==='wait-pool')await sleep(c.admissionDelay);
do {
 const plan=a.includes('--placement-file')?JSON.parse(fs.readFileSync(flag(a,'--placement-file'),'utf8')):null;
 for(const r of ids){if(plan&&!plan.slots[r.slot]?.eligible)continue;const lock=path.join(c.shared,'locks',r.slot+'.d');try{fs.mkdirSync(lock);}catch(e){if(e.code==='EEXIST')continue;throw e;}
  fs.writeFileSync(path.join(lock,'info'),'by\t'+by+'\npid\t'+flag(a,'--pid')+'\n');event('take',{slot:r.slot,by,pid:Number(flag(a,'--pid'))});
  if(c.prewarmBusyOnAcquire&&r.slot.includes('light')){const heavy=rows.find(x=>x.host===r.host&&/^devbox-cn-\d+$/.test(x.slot));const foreign=path.join(c.shared,'locks',heavy.slot+'.d');fs.mkdirSync(foreign);fs.writeFileSync(path.join(foreign,'info'),'by\tfixture-foreign\npid\t1\n');}
  if(c.cancelAcquire){process.kill(Number(flag(a,'--pid')),'SIGTERM');await sleep(100);process.exit(143);}
  if(op==='wait-pool')console.log('slot='+r.slot);return;
 }
 if(op==='take'||cancelled)break;await sleep(25);
}while(Date.now()<deadline);
process.exit(cancelled?143:2);
})().catch(e=>{console.error(e.message);process.exit(1)});
`;

const workerTreeFixture = String.raw`
def fixture_capabilities(data):
    data['limits'] = 'cgroup'

real_run = subprocess.run
def fixture_run(args, **kwargs):
    if args[0] != 'cp':
        return real_run(args, **kwargs)
    # Stand in for GNU cp on macOS while exercising the real file selection.
    destination = pathlib.Path(args[5].split('=', 1)[1])
    for name in args[7:]:
        target = destination/name
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(pathlib.Path(kwargs['cwd'])/name, target, follow_symlinks=False)

def fixture_unit(data, unit, index):
    start = time.monotonic()
    with tempfile.TemporaryDirectory(dir=os.environ['TMPDIR']) as directory:
        source = source_view(data, pathlib.Path(directory)/'source')
        code = real_run(['bash', '-c', unit_command(data['command'], unit)], cwd=source).returncode
    return dict(unit=unit, exit=code, durationSec=time.monotonic()-start)

real_workers = run_workers
run_workers = lambda data: real_workers(data, fixture_unit)
worker_capabilities = fixture_capabilities
subprocess.run = fixture_run
run(d)
`;

const fakeSsh = shimHeader + String.raw`
(async()=>{
const args=process.argv.slice(2), command=args.at(-1),target=args.at(-2),host=target.split('@')[1];
if(args.includes('-O'))return;
const op=command.match(/^# devbox-run:([\w-]+)/)?.[1];
if(!op)throw Error('unmarked SSH');
if(!args.includes('BatchMode=yes')||!args.includes('ServerAliveInterval=15')||!args.includes('ServerAliveCountMax=4'))throw Error('missing SSH guard');
if(['upload-probe','seed','artifacts','fetch-artifact','artifact-range'].includes(op)&&(!args.includes('Ciphers=^aes128-gcm@openssh.com')||!args.includes('Compression=no')||args.includes('-c')))throw Error('bulk cipher must be preferred, not required, and compression disabled');
if(['run','cleanup','reconnect','result','artifact-range','dead-slot','cleanup-pending','checkout','bundle','patch','lfs','upload','seed','upload-probe'].includes(op) || (op==='probe'&&args.includes('ControlMaster=no'))) {
 if(!args.includes('ControlMaster=no')||!args.includes('ControlPath=none'))throw Error('supervisor/recovery SSH must remain independent');
} else if(!((c.muxMessage||c.postStartMessage)&&args.includes('ControlMaster=no')&&args.includes('ControlPath=none'))&&(!args.includes('ControlMaster=auto')||!args.includes('ControlPersist=60')))throw Error('control SSH must reuse task connection');
let d={};if(op!=='upload'){
 let raw=Buffer.from(command.match(/'([A-Za-z0-9+/=]+)'$/)[1],'base64');
 // A long command arrives as compressed [script, data]; see remoteCommand().
 if(raw[0]===0x78)raw=Buffer.from(JSON.parse(require('node:zlib').inflateSync(raw).toString())[1],'base64');
 d=JSON.parse(raw.toString());
}
event(op,{host,target,multiplexed:args.includes('ControlMaster=auto'),slot:d.slot,workspace:d.workspace,control:d.control,treeRoot:d.treeRoot,treeState:d.treeState,offset:d.offset,length:d.length,forceStage:d.forceStage,reuseAllowed:d.reuseAllowed,env:op==='run'?d.env:undefined,nice:op==='run'?d.command.startsWith('nice -n 10 bash -c'):undefined,cpus:d.cpus});
if(c.assertLegacyWire&&op!=='upload'){
 if(Object.hasOwn(d,'treeConfig'))throw Error('disabled configuration changed SSH payload');
 const quote=v=>"'"+v.replaceAll("'","'\\''")+"'";
 if(!command.includes('python3 -c '+quote(c.legacyScripts[op])+' '))throw Error('disabled configuration changed SSH script: '+op);
}
if(op==='tree-place'&&c.treeFree){
 const setup="original_statvfs=os.statvfs\ndef fixture_statvfs(p):\n    free="+JSON.stringify(c.treeFree)+"\n    name='primary' if str(p)==d['root'] else 'secondary'\n    return __import__('types').SimpleNamespace(f_bavail=free[name]*1073741824,f_frsize=1)\nos.statvfs=fixture_statvfs\ntree_disk_sample=lambda roots:{}\ntree_filesystem=lambda root:str(root)\n";
 const source=command.replace('print(json.dumps(tree_place(d)))',()=>setup.replaceAll("'","'\\''")+'print(json.dumps(tree_place(d)))');
 const result=cp.spawnSync('/bin/bash',['-c',source],{encoding:'utf8'});process.stdout.write(result.stdout);process.stderr.write(result.stderr);process.exit(result.status);
}
if(c.muxMessage&&op===(c.muxOperation||'checkout')){
 const file=path.join(c.dir,'mux-count'),count=fs.existsSync(file)?Number(fs.readFileSync(file)):0;
 if(count<(c.muxFailures||1)){fs.writeFileSync(file,String(count+1));process.stderr.write(c.muxMessage);process.exit(255);}
}
if(c.authFailures){
 const file=path.join(c.dir,'auth-count');const count=fs.existsSync(file)?Number(fs.readFileSync(file)):0;
 if(count<c.authFailures){fs.writeFileSync(file,String(count+1));console.error(c.authMessage||'Permission denied (gssapi-with-mic)');process.exit(255);}
}
if(op==='toolchains'&&c.toolchains){
 const tools={'clang++':c.toolchains[host]||null,clang:null,'c++':{path:'/usr/bin/c++',version:'GCC'}};
 console.log(JSON.stringify({tools}));return;
}
if(op==='dead-slot'){console.log(JSON.stringify({clean:!c.remoteRunning,count:c.remoteRunning?1:0,worktrees:1}));return;}
if(op==='input-exists'&&c.inputExistenceFailure){console.error('fixture input existence check unavailable');process.exit(70);}
if(op==='seed'&&c.seedStall){
 console.error('DEVBOX_INPUT_SEED='+JSON.stringify({phase:'receive-extract',bytesReceived:0,readSec:0,extractSec:0,verifySec:0,publishSec:0}));
 await sleep(60000);return;
}
if(op==='seed'&&c.slowSeed){
 // Drain the local pipe but script the receiver's observed throughput.
 process.stdin.resume();
 if(c.seedPublishOnAbort)process.once('SIGTERM',()=>{
  fs.mkdirSync(path.dirname(d.path),{recursive:true});
  fs.copyFileSync(path.join(c.dir,'source','large.bin'),d.path);
  event('seed-publish-race',{host});process.exit(143);
 });
 for(let i=0;i<12;i++){
  console.error('DEVBOX_INPUT_SEED='+JSON.stringify({phase:'receive-extract',bytesReceived:i*800000,readSec:0,extractSec:0,verifySec:0,publishSec:0}));
  await sleep(4100);
 }
 process.exit(1);
}
if(c.diskGc&&host===c.hosts[0]) {
 const reclaimed=path.join(c.dir,'gc-reclaimed');
 if(op==='inventory') {
  const tree=(name,lastUsed)=>({slot:'devbox-cn-light',workspace:path.join(d.root,'wt','fixture',name,'devbox-cn-light'),lastUsed});
  console.log(JSON.stringify([tree('id-222222222222',20),tree('id-111111111111',c.diskGc.dirtyLastUsed??10)]));return;
 }
 if(op==='run'&&d.cleanupOnly&&d.control.includes('/gc/')) {
  const tree=d.command.includes('# devbox-run:gc')?JSON.parse(Buffer.from(d.command.match(/'([A-Za-z0-9+/=]+)'$/)[1],'base64')):null;
  event('gc-job',{tree:tree?.workspace.split('/').at(-2),control:d.control,slot:d.slot});
  if(c.diskGc.stall)await sleep(60000);
  if(tree?.workspace.includes('id-111111111111'))console.log(JSON.stringify({skipped:'uncommitted edits'}));
  else if(tree&&c.diskGc.reclaim) {
   fs.writeFileSync(reclaimed,'');
   console.log(JSON.stringify({reclaimedBytes:c.diskGc.reclaim*1024**3}));
  }
  return;
 }
}
if(op==='inputs'&&d.readOnly&&c.prewarmHashStall===host)await sleep(60000);
if(op==='seed'&&c.seedDelay)await sleep(c.seedDelay);
if(op==='cleanup-pending'){
 if(c.pendingUnknown)process.exit(255);
 let alive=Boolean(c.remoteRunning);
 try{process.kill(-JSON.parse(fs.readFileSync(path.join(d.control,'group.json'))).pid,0);alive=true;}catch{}
 const running=alive&&!fs.existsSync(path.join(d.control,'fixture-cleaned'));
 const launched=['group.json','done.json','output.log'].some(name=>fs.existsSync(path.join(d.control,name)));
 console.log(JSON.stringify({run:path.basename(d.control),clean:!running&&!c.pendingUnits,count:running?1:0,units:c.pendingUnits?1:0,pgid:12345,launched}));return;
}
if(op==='reconnect'){
 if(c.reconnectRetries&&!fs.existsSync(path.join(c.dir,'reconnect-failed'))){fs.writeFileSync(path.join(c.dir,'reconnect-failed'),'1');process.exit(255);}
 if(!c.remoteRunning&&c.runtimeResources)console.error('DEVBOX_RUNTIME_RESOURCES='+JSON.stringify(c.runtimeResources));
 console.log(c.remoteRunning?'group-running':c.containers?'containers-left':'group-gone');return;
}
if(op==='result'){
 if(c.unreadableResult)process.exit(255);
 if(c.remoteRunning){console.log(JSON.stringify({exit:null,tail:'',offset:d.offset,more:false}));return;}
 if(c.completeOnReconnect){fs.writeFileSync(path.join(d.control,'done.json'),JSON.stringify({run:path.basename(d.control),gone:true,exit:c.remoteExit??0}));}
}
if(c.postStartFailure&&op==='run'){
 fs.mkdirSync(d.control,{recursive:true});
 if(d.commandMarker)console.log(d.commandMarker);
 if(!c.remoteRunning&&!c.completeOnReconnect)fs.writeFileSync(path.join(d.control,'done.json'),JSON.stringify({run:path.basename(d.control),gone:true,exit:c.remoteExit??0}));
 if(c.recordedUnit)fs.writeFileSync(path.join(d.control,'units.json'),JSON.stringify({run:path.basename(d.control),units:[{unit:c.recordedUnit,exit:0,durationSec:349.366333442}]}));
 const startOutput=d.commandMarker?d.commandMarker+'\n':'';
 fs.writeFileSync(path.join(d.control,'output.log'),startOutput+'remaining output tail\n');
 if(c.privateTail){
  const header='-----'+'BEGIN OPENSSH PRIVATE KEY-----\n';
  fs.writeFileSync(path.join(d.control,'output.log'),startOutput+header+'FAKE_PRIVATE_TAIL_ONLY\n'+'-----'+'END OPENSSH PRIVATE KEY-----\n');
  process.stdout.write(c.privateTail==='split'?header.slice(0,8):header);
 }
 console.error(command.match(/'(DEVBOX_STARTED_[^']+)'/)[1]);console.error(c.postStartMessage||'Connection closed by remote host');process.exit(255);
}
if(op==='probe') {
 if(c.rootProbeExit)process.exit(c.rootProbeExit);
 if(c.probeFailure)process.exit(1);
 const root=d.root||path.join(c.dir,'remote',host,c.dataDisk===false?'home':'data00',d.user,'devbox-run');fs.mkdirSync(root,{recursive:true});
 console.log(JSON.stringify({root,user:d.user,fs:c.dataDisk===false?'/':'/data00',freeGiB:100,totalGiB:200,cores:8,memGiB:32,probedAt:new Date().toISOString()}));return;
}
if(op==='upload-probe'&&d.mode==='upload'&&c.uploadProbeFailure){process.stdin.resume();await new Promise(r=>process.stdin.on('end',r));console.error('fixture upload probe failed');process.exit(1);}
if(op==='upload-probe'&&d.mode==='upload'&&c.uploadProbeDelay)await sleep(c.uploadProbeDelay);
if(op==='retire-artifacts'&&c.retirementFailure){console.error('fixture retirement failure');process.exit(70);}
if(op==='metrics') {
 if(c.metricsUnavailable)process.exit(1);
 console.log(JSON.stringify({cores:8,load5:2.5,memAvailableGiB:24,freeGiB:c.readbackDiskGiB??100,...c.ioMetrics}));return;
}
if(op==='bundle'&&c.uploadRetry&&!fs.existsSync(path.join(c.dir,'retried'))){fs.writeFileSync(path.join(c.dir,'retried'),'1');process.stdin.resume();await new Promise(r=>process.stdin.on('end',r));console.error(c.uploadRetry);process.exit(255);}
if(op==='bundle'&&c.transferDelay)await sleep(c.transferDelay);
if(op==='run') {
 if(d.stream){
  const source=c.dataCleanupFailure?c.cleanupPython.replace('d=json.loads(sys.stdin.read())',"original_unlink=os.unlink\ndef faulty_unlink(name,*a,**kw):\n    if name=='blocked': raise PermissionError('fixture cleanup failure')\n    return original_unlink(name,*a,**kw)\nos.unlink=faulty_unlink\nd=json.loads(sys.stdin.read())"):c.cleanupPython;
  const cleanup=cp.spawnSync('python3',['-c',source],{input:JSON.stringify(d),encoding:'utf8'});
  if(cleanup.status)console.error('fixture data cleanup warning');
  else { const record=JSON.parse(cleanup.stdout);const output=cp.spawnSync('python3',['-c',c.cleanupOutputPython],{input:JSON.stringify(record),encoding:'utf8'});if(output.status)throw Error(output.stderr);process.stdout.write(output.stdout);fs.mkdirSync(d.control,{recursive:true});fs.writeFileSync(path.join(d.control,'data-cleanup.json'),JSON.stringify({...record,run:path.basename(d.control)})); }
 }
 if(c.launchDelay)await sleep(c.launchDelay);
 if(c.launcherDiskHost===host){console.error('DEVBOX_LAUNCH_DISK_GUARD');process.exit(72);}
 fs.mkdirSync(d.control,{recursive:true});
 if(fs.existsSync(path.join(d.control,'cancel'))){fs.writeFileSync(path.join(d.control,'done.json'),JSON.stringify({gone:true}));process.exit(143);}
  const tmpdir=cp.spawnSync('python3',['-c',c.tmpdirPython,'create',d.control],{encoding:'utf8'});
  if(tmpdir.status)throw Error(tmpdir.stderr);
  d.env={...d.env,TMPDIR:tmpdir.stdout.trim()};
 const attemptFile=path.join(c.dir,'run-count-'+host);const n=fs.existsSync(attemptFile)?Number(fs.readFileSync(attemptFile)):0;fs.writeFileSync(attemptFile,String(n+1));
 let cmd=(d.cpus?'export GRADLE_OPTS="'+'$'+'{GRADLE_OPTS:+'+'$'+'GRADLE_OPTS }-Dorg.gradle.workers.max='+d.cpus+'"; ':'')+d.command;
 if(c.workerHarness&&d.command.startsWith('# devbox-run:unit-workers')) {
  // Keep the real transport, admission, scheduler and receipts. Replace only
  // the Linux namespace runner on machines where fixtures run without cgroups.
  const matcher=d.command.match(/'([A-Za-z0-9+/=]+)'$/);
  const data=JSON.parse(Buffer.from(matcher[1],'base64').toString());
  event('worker-envelope',{workers:data.workers,cpu:data.cpu,memory:data.memory,units:data.units});
  const delimiter='python3 -c ';
  const python=d.command.slice(d.command.indexOf(delimiter)+delimiter.length,matcher.index-1)
    .slice(1,-1).replaceAll("'\\''","'");
  const fixture="\ndef fixture(data):\n    durations=json.loads("+JSON.stringify(JSON.stringify(c.workerDurations||{}))+")\n    def invoke(data, unit, index):\n        start=time.monotonic()\n        code=subprocess.run(['bash','-c',data['command'].replace('{units}',shlex.quote(unit))],cwd=data['workspace']).returncode\n        return dict(unit=unit,exit=code,durationSec=durations.get(unit,time.monotonic()-start))\n    sys.exit(run_workers(data, invoke))\n";
  const source=python.replace(/\n(?:run|fixture)\(d\)\n$/,fixture+'fixture(d)\n');
  if(c.workerHarness==='trees')fs.unlinkSync(path.join(d.workspace,'transfer-excluded.txt'));
  const entry=c.workerHarness==='fallback'
    ? python.replace(/\nrun\(d\)\n$/, "\nworker_capabilities=lambda data: 'bubblewrap-missing'\nrun(d)\n")
    : c.workerHarness==='trees'
      ? python.replace(/\nrun\(d\)\n$/, ${JSON.stringify(workerTreeFixture)})
      : data.serialReason
        ? python
        : source.replace('\nfixture(d)\n', "\nd['execution']=dict(mode='sandboxed',width=d['workers'],limits='soft')\nfixture(d)\n");
  cmd="python3 -c '"+entry.replaceAll("'","'\\''")+"' '"+matcher[1]+"'";
 }
 if(c.failHost===host)cmd='exit 7';
 const child=cp.spawn('/bin/bash',['-c',cmd],{cwd:d.workspace,env:{...process.env,...d.env},detached:true,stdio:c.cancelledSshDrops?'ignore':['ignore','inherit','inherit']});
 if(d.commandMarker)console.log(d.commandMarker);
 fs.writeFileSync(path.join(d.control,'group.json'),JSON.stringify({pid:child.pid,run:path.basename(d.control),start:'fixture'}));
 event('group',{pid:child.pid,host});
 let cancelled=false,timedOut=false;
 const stop=()=>{cancelled=true;try{process.kill(-child.pid,'SIGTERM')}catch{}};
 // OpenSSH exits 255 on a signal and leaves the remote group running.
 if(c.cancelledSshDrops)process.on('SIGTERM',()=>process.exit(255));
 else process.on('SIGTERM',stop);
 process.on('SIGHUP',stop);
 const timer=setTimeout(()=>{timedOut=true;stop();},d.seconds*1000);
 let code=await new Promise(r=>child.on('exit',(code,signal)=>r(code??143)));
 clearTimeout(timer);try{process.kill(-child.pid,'SIGKILL')}catch{}
  const tmpCleanup=cp.spawnSync('python3',['-c',c.tmpdirPython,'cleanup',d.control],{encoding:'utf8'});
  if(tmpCleanup.status)throw Error(tmpCleanup.stderr);
 fs.writeFileSync(path.join(d.control,'done.json'),JSON.stringify({gone:true}));
 process.exit(timedOut?124:cancelled?143:code);
}
if(op==='cleanup'){
 if(c.cleanupFailures){
  const file=path.join(c.dir,'cleanup-count'),count=fs.existsSync(file)?Number(fs.readFileSync(file)):0;
  if(count<c.cleanupFailures){fs.writeFileSync(file,String(count+1));console.error('Connection reset by peer');process.exit(255);}
 }
 if(c.cancelledSshDrops&&!c.badCleanup){
  try{process.kill(-JSON.parse(fs.readFileSync(path.join(d.control,'group.json'))).pid,'SIGKILL')}catch(e){if(!['ESRCH','ENOENT'].includes(e.code))throw e;}
 }
 if(c.badCleanup||c.stopFailureHost===host){console.error('DEVBOX_CLEANUP='+JSON.stringify({run:path.basename(d.control),pgid:12345,count:3,ownerAlive:false}));process.exit(70);}
 if(c.containers)console.error('DEVBOX_CLEANUP='+JSON.stringify({run:path.basename(d.control),pgid:12345,count:0,ownerAlive:false,removedContainers:[],unownedContainers:[],...c.containers}));
 if(c.containers?.containerError)process.exit(70);
 fs.mkdirSync(d.control,{recursive:true});fs.writeFileSync(path.join(d.control,'cancel'),'');
 fs.writeFileSync(path.join(d.control,'fixture-cleaned'),'');
  const tmpCleanup=cp.spawnSync('python3',['-c',c.tmpdirPython,'cleanup',d.control],{encoding:'utf8'});
  if(tmpCleanup.status)throw Error(tmpCleanup.stderr);
 if(c.runtimeResources)console.error('DEVBOX_RUNTIME_RESOURCES='+JSON.stringify(c.runtimeResources));
 if(c.observedUsage)console.error('DEVBOX_OBSERVED_USAGE='+JSON.stringify(c.observedUsage));
 console.error('DEVBOX_CLEANUP='+JSON.stringify({run:path.basename(d.control),pgid:12345,count:0,ownerAlive:false}));
 event('group-gone',{host});console.log('group-gone');return;
}
if(op==='artifacts'&&c.badArtifact)process.exit(66);
if(op==='artifacts'&&(c.lowArtifactDisk||c.artifactDirectFault)){
 const source=c.lowArtifactDisk?command.replaceAll('disk=os.statvfs(root)','disk=__import__("types").SimpleNamespace(f_bavail=53*1073741824,f_frsize=1)'):command;
 const result=cp.spawnSync('/bin/bash',['-c',source],{maxBuffer:128*1024*1024});
 process.stderr.write(result.stderr);
 if(result.status)process.exit(result.status);
 const counter=path.join(c.dir,'direct-read-count'),n=fs.existsSync(counter)?Number(fs.readFileSync(counter)):0;
 fs.writeFileSync(counter,String(n+1));
 const fault=c.artifactDirectFault||'',active=!d.forceStage&&(n===0||fault.endsWith('always'));
 let payload=result.stdout;
 if(active&&fault.startsWith('corrupt')){payload=Buffer.from(payload);payload[0]^=1;}
 if(active&&(fault.startsWith('drop')||fault.startsWith('stall')))payload=payload.subarray(0,12345);
 await new Promise(r=>process.stdout.write(payload,r));
 if(active&&fault.startsWith('stall'))await sleep(60000);
 if(active&&fault.startsWith('drop'))process.exit(255);
 return;
}
if(op==='artifact-range'&&c.artifactFault){
 const counter=path.join(c.dir,'artifact-read-count'), n=fs.existsSync(counter)?Number(fs.readFileSync(counter)):0;
 fs.writeFileSync(counter,String(n+1));
 const result=cp.spawnSync('/bin/bash',['-c',command],{maxBuffer:128*1024*1024});
 if(result.status){process.stderr.write(result.stderr);process.exit(result.status);}
 const fault=c.artifactFault, active=n===0||fault.endsWith('always');
 let payload=result.stdout;
 if(active&&fault.startsWith('corrupt')){payload=Buffer.from(payload);payload[0]^=1;}
 if(active&&(fault.startsWith('drop')||fault.startsWith('stall')))payload=payload.subarray(0,Math.min(12345,payload.length-1));
 await new Promise(r=>process.stdout.write(payload,r));
 if(active&&fault.startsWith('stall'))await sleep(60000);
 if(active&&fault.startsWith('drop'))process.exit(255);
 return;
}
if(op==='fetch-artifact'&&c.badFetch){console.error('fixture primary readback failure');process.exit(65);}
if(op==='fetch-artifact'&&c.readbackBarrier){
 event('readback-start',{pid:process.pid});
 while(!fs.existsSync(path.join(c.dir,'release-readback-'+process.pid)))await sleep(25);
}
if(op==='inspect') {
 const result=cp.spawnSync('/bin/bash',['-c',command],{encoding:'utf8'});
 if(result.status){process.stderr.write(result.stderr);process.exit(result.status);}
 const info=JSON.parse(result.stdout);info.free=((c.diskFailHost===host || (c.diskAfterUpload===host && fs.existsSync(path.join(d.workspace,'.git'))))?40:100)*1024**3;
 if(c.diskGc&&host===c.hosts[0])info.free=(c.diskGc.free+(fs.existsSync(path.join(c.dir,'gc-reclaimed'))?c.diskGc.reclaim:0))*1024**3;
 if(d.relative&&c.moduleVerifyMissing){
  const marker=path.join(c.dir,'module-verify-missing');
  if(c.moduleVerifyMissing==='always'||!fs.existsSync(marker)){fs.writeFileSync(marker,'observed');info.present=false;}
 }
 console.log(JSON.stringify(info));return;
}
const child=cp.spawn('/bin/bash',['-c',command],{stdio:'inherit'});
process.on('SIGTERM',()=>child.kill('SIGTERM'));
process.exit(await new Promise(r=>child.on('exit',code=>r(code??143))));
})().catch(e=>{console.error(e.stack);process.exit(1)});
`;

async function run(f, extra = [], command = 'echo {shard}/{shards}', signalWhen, onSignal = child => child.kill('SIGTERM')) {
  const out = f.outputDirectory ?? path.join(f.dir, `out-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  const timeout = process.env.DEVBOX_TEST_TIMEOUT_MIN || '1';
  const watchdogMs = Number(process.env.DEVBOX_TEST_WATCHDOG_MS || 90000);
  assert.ok(Number.isFinite(watchdogMs) && watchdogMs >= 1000 && watchdogMs <= 600000, 'bounded fixture watchdog');
  const args = extra[0] === 'gc' ? extra : extra[0] === 'prewarm'
    ? ['prewarm', '--project', 'fixture', '--repo', f.repo, '--ref', 'HEAD', '--out', out, '--timeout', timeout, ...extra.slice(1), '--command', command]
    : ['--project', 'fixture', '--task', 'scenario', '--repo', f.repo, '--out', out, '--timeout', timeout, ...extra, ...(extra.includes('--commands-file') ? [] : ['--', command])];
  const child = spawn(process.execPath, [f.runner || script, ...args], { env: f.env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = ''; child.stdout.on('data', b => { stdout += b; }); child.stderr.on('data', b => { stderr += b; });
  let finished = false;
  const closed = new Promise(resolve => child.on('close', code => { finished = true; resolve(code); }));
  let watchdog = setTimeout(() => child.kill('SIGKILL'), watchdogMs), code;
  try {
    if (signalWhen) {
      const deadline = Date.now() + Math.max(60000, watchdogMs - 1000);
      while (!signalWhen(f.events())) { assert.ok(!finished && Date.now() < deadline, `fixture did not reach signal point: ${stdout}${stderr}`); await sleep(25); }
      onSignal(child, out);
    }
    code = await closed;
  } finally { if (!finished) { child.kill('SIGTERM'); await closed; } clearTimeout(watchdog); }
  const file = path.join(out, 'summary.json');
  return { code, stdout, stderr, out, summary: fs.existsSync(file) ? JSON.parse(fs.readFileSync(file)) : null };
}
function returned(f) {
  assert.deepEqual(fs.readdirSync(path.join(f.shared, 'locks')), [], 'all fixture leases returned');
  const events = f.events();
  for (const take of events.filter(e => e.op === 'take')) assert.ok(events.some(e => e.op === 'return' && e.slot === take.slot && e.by === take.by), 'each take returned by its owner');
}
function ok(result) { assert.equal(result.code, 0, result.stdout + result.stderr); }
function workspace(f, host = '192.0.2.1', slot = 'devbox-cn-1') {
  const cache = JSON.parse(fs.readFileSync(path.join(f.shared, 'devbox-hosts.json')));
  const dir = path.join(cache[host].root, 'wt/fixture');
  return path.join(dir, fs.readdirSync(dir)[0], slot);
}

function renderCommandShell(data) {
  return execFileSync('python3', ['-c', `import ast,json,shlex,sys
d=json.loads(sys.argv[1]); tree=ast.parse(sys.stdin.read())
nodes=sorted([n for n in ast.walk(tree) if isinstance(n,ast.Assign) and any(isinstance(t,ast.Name) and t.id in ('bootstrap','exports','parallel','shell') for t in n.targets)],key=lambda n:n.lineno)
exec(compile(ast.Module(body=nodes,type_ignores=[]),'bootstrap','exec'))
print(shell)`, JSON.stringify(data)], { input: remoteScripts.run, encoding: 'utf8' });
}

async function packedModuleRecovery() {
  const f = fixture(), pinned = makeSubmoduleFixture(path.join(f.dir, 'packed-module'));
  const engine = path.join(pinned.repo, 'engine');
  const oid = git(engine, 'rev-parse', 'HEAD:version');
  const config = '{"version":"public"}\n';
  fs.writeFileSync(path.join(engine, 'public.json'), config); git(engine, 'add', '.'); git(engine, 'commit', '-qm', 'public module config');
  const configOid = git(engine, 'rev-parse', 'HEAD:public.json'), pin = git(engine, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(pinned.repo, 'donor-blob'), 'local-engine');
  fs.writeFileSync(path.join(pinned.repo, 'donor-json'), config);
  git(pinned.repo, 'add', '.'); git(pinned.repo, 'commit', '-qm', 'retain module blobs');
  git(pinned.repo, 'repack', '-ad'); git(pinned.repo, 'prune-packed');
  const sourceObjects = git(pinned.repo, 'rev-parse', '--path-format=absolute', '--git-path', 'objects');
  assert.ok(!fs.existsSync(path.join(sourceObjects, oid.slice(0, 2), oid.slice(2))), 'donor blob is packed');
  const moduleObjects = git(engine, 'rev-parse', '--path-format=absolute', '--git-path', 'objects');
  fs.unlinkSync(path.join(moduleObjects, oid.slice(0, 2), oid.slice(2)));
  fs.unlinkSync(path.join(moduleObjects, configOid.slice(0, 2), configOid.slice(2)));
  assert.throws(() => git(engine, 'cat-file', '-e', oid));
  assert.equal(git(pinned.repo, 'cat-file', '-t', oid), 'blob');
  const exportRepo = path.join(f.dir, 'broken-export.git'); fs.mkdirSync(exportRepo); git(exportRepo, 'init', '--bare');
  fs.writeFileSync(path.join(exportRepo, 'objects/info/alternates'), moduleObjects + '\n');
  git(exportRepo, 'update-ref', 'refs/heads/export', pin);
  await assert.rejects(makeBundle({ exportRepo, temp: f.dir, commit: pin, sourceRepo: engine }, [], { cancel: 0, children: new Set(), values: [] }), error => {
    assert.match(error.message, /full bundle failed.*unable to read/s);
    assert.ok([oid, configOid].some(oid => error.message.includes(oid)));
    assert.equal(error.bundleDiagnostics.sourceRepo, engine);
    assert.ok(error.bundleDiagnostics.command.includes('bundle'));
    assert.equal(error.bundleDiagnostics.alternates[0].entries[0], moduleObjects);
    assert.ok(error.bundleDiagnostics.gitPath); assert.ok(error.bundleDiagnostics.env);
    return true;
  });
  const altFile = path.join(moduleObjects, 'info/alternates');
  const before = fs.existsSync(altFile) ? fs.readFileSync(altFile) : null;
  const list = path.join(f.dir, 'module-units.txt'); fs.writeFileSync(list, 'engine/public.json\n');
  const result = await run(f, ['--repo', pinned.repo, '--submodules', '--units-file', list], 'test "$(cat engine/version)" = local-engine && test -f {units} && test "$(cat engine/nested/payload)" = leaf');
  ok(result); returned(f);
  assert.deepEqual(fs.existsSync(altFile) ? fs.readFileSync(altFile) : null, before, 'source alternates are untouched');
  assert.throws(() => git(engine, 'cat-file', '-e', oid), 'source module remains unrepaired');
  console.log('PASS packed superproject blobs repair staged submodule bundles only; failure command/env/alternates diagnostics');
}

async function cpuScenarios() {
  const f = fixture();
  const registry = path.join(f.shared, 'resources.tsv');
  fs.appendFileSync(registry, Array.from({ length: 5 }, (_, i) => `devbox-cn-${i + 5}\tremote\topen\t-\textra alice@192.0.2.1 caps=node\n`).join(''));
  const hold = slot => { const dir = path.join(f.shared, 'locks', slot + '.d'); fs.mkdirSync(dir); fs.writeFileSync(path.join(dir, 'info'), 'by\tfixture-external\npid\t1\n'); return dir; };
  const holds = ['devbox-cn-1', 'devbox-cn-5', 'devbox-cn-6', 'devbox-cn-7', 'devbox-cn-8'].map(hold);
  holds.push(hold('devbox-cn-light'));
  assert.equal(cpuBudget(f.shared, '192.0.2.1', 8).cpus, 2);
  assert.equal(cpuBudget(f.shared, '192.0.2.1', 1).cpus, 1);
  fs.writeFileSync(path.join(holds[0], 'info'), `by\tdead\npid\t536870911\nhost\t${os.hostname()}\n`);
  assert.equal(cpuBudget(f.shared, '192.0.2.1', 8).heavyHolders, 4);
  for (const dir of holds) fs.rmSync(dir, { recursive: true });
  assert.equal(cpuBudget(f.shared, '192.0.2.1', 8).cpus, 8);
  assert.throws(() => cpuBudget(f.shared, '192.0.2.1', undefined), /core count/);
  const foreign = hold('devbox-cn-5');
  const r = await run(f, ['--env', 'GRADLE_OPTS=-Xmx2g', '--env', 'MAKEFLAGS=-j99'], 'test "$DEVBOX_CPUS" = 4 && test "$MAKEFLAGS" = -j4 && test "$GRADLE_OPTS" = "-Xmx2g -Dorg.gradle.workers.max=4"'); ok(r);
  assert.equal(r.summary.shards[0].attempts[0].heavyHolders, 2);
  const event = f.events().find(e => e.op === 'run');
  for (const [key, value] of Object.entries(cpuEnvironment(4))) assert.equal(event.env[key], value);
  fs.rmSync(foreign, { recursive: true }); returned(f);
  const home = path.join(f.dir, 'shell-home'); fs.mkdirSync(home);
  fs.writeFileSync(path.join(home, 'devbox-env.sh'), 'export GRADLE_OPTS="-Xmx3g -Dexisting=true"\n');
  const shell = renderCommandShell({ env: {}, cpus: 3, command: 'printf "%s" "$GRADLE_OPTS"' }).replaceAll('$HOME', home);
  assert.equal(execFileSync('/bin/bash', ['-c', shell], { encoding: 'utf8' }), '-Xmx3g -Dexisting=true -Dorg.gradle.workers.max=3');
  console.log('PASS launch-time CPU division, floor/cap, live holders, budget exports and preserved Gradle profile/explicit options');
}

async function autoScenarios() {
  assert.equal(planShards('auto', 8).count, 1);
  assert.equal(planShards('auto', 3, null, { commands: { job: { durationSec: 1000 } } }, 'job').count, 3);
  assert.equal(planShards('auto', 8, null, { commands: { job: { durationSec: 359 } } }, 'job').count, 2);
  assert.equal(planShards(4, 0).count, 4);
  assert.throws(() => planShards('auto', 0), /no free eligible slots/);
  const uneven = { units: { a: { durationSec: 560 }, b: { durationSec: 10 }, c: { durationSec: 10 }, d: { durationSec: 20 } } };
  assert.equal(planShards('auto', 4, ['a', 'b', 'c', 'd'], uneven).count, 1);
  const f = fixture(), cold = await run(f, ['--shards', 'auto']); ok(cold); assert.equal(cold.summary.shards.length, 1);
  const id = await storeIdentity(f.repo, 'fixture'), file = path.join(f.shared, 'timings', id + '.json');
  const history = JSON.parse(fs.readFileSync(file)); history.commands[Object.keys(history.commands)[0]].durationSec = 360;
  fs.writeFileSync(file, JSON.stringify(history));
  const warm = await run(f, ['--shards', 'auto']); ok(warm); assert.equal(warm.summary.shards.length, 2);
  history.commands[Object.keys(history.commands)[0]].durationSec = 360; fs.writeFileSync(file, JSON.stringify(history));
  const capable = await run(f, ['--shards', 'auto', '--need', 'vesdk-android']); ok(capable); assert.equal(capable.summary.shards.length, 1);
  for (const slot of ['devbox-cn-1', 'devbox-cn-2']) fs.mkdirSync(path.join(f.shared, 'locks', slot + '.d'));
  const busy = await run(f, ['--shards', 'auto']); assert.equal(busy.code, 1); assert.match(busy.stderr, /no free eligible slots/);
  for (const slot of ['devbox-cn-1', 'devbox-cn-2']) fs.rmdirSync(path.join(f.shared, 'locks', slot + '.d'));
  returned(f);
  const healthFile = path.join(f.shared, 'box-health.json');
  const before = f.events().length;
  fs.writeFileSync(healthFile, JSON.stringify({ '192.0.2.1': { manual: true }, '192.0.2.2': { quarantinedUntil: Date.now() / 1000 + 60 } }));
  const quarantined = await run(f, ['--shards', 'auto']); assert.equal(quarantined.code, 1); assert.match(quarantined.stderr, /no free eligible slots/);
  assert.equal(f.events().length, before, 'automatic planning refuses quarantined capacity before SSH/acquisition');
  fs.writeFileSync(healthFile, JSON.stringify({ '192.0.2.2': { quarantinedUntil: 1 } }));
  fs.writeFileSync(file, JSON.stringify(history));
  const expired = await run(f, ['--shards', 'auto']); ok(expired); assert.equal(expired.summary.shards.length, 2); returned(f);
  fs.writeFileSync(healthFile, 'not-json');
  const malformed = await run(f, ['--shards', 'auto']); assert.equal(malformed.code, 1); assert.match(malformed.stderr, /invalid box-health/);
  fs.rmSync(healthFile); ok(await run(f, ['--shards', '2'])); returned(f);
  console.log('PASS auto cold/history sizing, free/capability limits, two-minute target, skewed units, explicit N and busy refusal');
}

async function unitScenarios() {
  const names = ['a.test.js', 'b.spec.mjs', 'dir/c.test.ts', "odd ' name.spec.js"];
  const durations = Object.fromEntries(names.map((name, i) => [name, { durationSec: 9 - i }]));
  assert.deepEqual(assignUnits(names, 2).groups, [[names[0], names[2]], [names[1], names[3]]]);
  assert.deepEqual(assignUnits(names, 2, durations).groups, [[names[0], names[3]], [names[1], names[2]]]);
  assert.equal(assignUnits(names, 2, { [names[0]]: durations[names[0]] }).strategy, 'round-robin');
  assert.deepEqual(parseUnits('a.test.js\r\n\r\nb.spec.mjs\r\n'), names.slice(0, 2));
  for (const text of ['', '../outside.js', '/absolute.js', 'a\na']) assert.throws(() => parseUnits(text));
  assert.deepEqual(discoverUnits(['test_x.py', 'x_test.go', 'AppTest.kt', 'src/index.js', '__tests__/x.ts']), ['AppTest.kt', '__tests__/x.ts', 'test_x.py', 'x_test.go']);
  assert.throws(() => planShards(5, 4, names), /number of units/);
  const f = fixture();
  for (const name of names) { fs.mkdirSync(path.dirname(path.join(f.repo, name)), { recursive: true }); fs.writeFileSync(path.join(f.repo, name), '// test fixture\n'); }
  git(f.repo, 'add', '.'); git(f.repo, 'commit', '-qm', 'unit paths');
  const list = path.join(f.dir, 'units.txt'); fs.writeFileSync(list, names.join('\n') + '\n');
  const initial = await run(f, ['--shards', '2', '--units-file', list], 'test -f {units}; sleep .02'); ok(initial);
  assert.equal(initial.summary.shardPlan.strategy, 'round-robin');
  const id = await storeIdentity(f.repo, 'fixture'), file = path.join(f.shared, 'timings', id + '.json');
  const history = JSON.parse(fs.readFileSync(file));
  for (const name of names) { assert.ok(history.units[name].durationSec > 0); assert.equal(history.units[name].samples, 1); }
  history.units = durations; fs.writeFileSync(file, JSON.stringify(history));
  const balanced = await run(f, ['--shards', '2', '--units-file', list], 'test -f {units}'); ok(balanced);
  assert.equal(balanced.summary.shardPlan.strategy, 'longest-first');
  assert.deepEqual(balanced.summary.shards.map(shard => shard.units), [[names[0], names[3]], [names[1], names[2]]]);
  const discovered = await run(f, [], 'test -f {units}'); ok(discovered); assert.equal(discovered.summary.shards[0].units.length, 4);
  const appended = await run(f, ['--units-file', list], 'test -f'); ok(appended);
  const failed = await run(f, ['--units-file', list], 'test {units} != a.test.js'); assert.equal(failed.code, 1);
  assert.equal(failed.summary.shards[0].attempts[0].unitTimings.length, 4, 'run remaining units after a failure');
  returned(f);
  console.log('PASS unit lists/discovery, longest-first/round-robin, quoted paths, per-unit receipts/history, append mode and failure exit');
}

async function workerScenarios() {
  const names = ['first.test.js', 'second.test.js', 'third.test.js', 'fourth.test.js'];
  // The first run records samples that the explicit two-shard run uses.
  // Keep the synthetic workload's weights independent of host scheduling.
  const workerDurations = Object.fromEntries(names.map((name, index) => [name, index + 1]));
  const f = fixture({ dynamic: true, workerHarness: true, workerDurations });
  for (const name of names) fs.writeFileSync(path.join(f.repo, name), '// fixture\n');
  git(f.repo, 'add', '.');
  git(f.repo, 'commit', '-qm', 'batch units');
  const id = await storeIdentity(f.repo, 'fixture');
  const timings = path.join(f.shared, 'timings');
  fs.mkdirSync(timings);
  const historyFile = path.join(timings, id + '.json');
  fs.writeFileSync(historyFile, JSON.stringify({
    units: Object.fromEntries(names.map(name => [name, { durationSec: workerDurations[name] }])),
  }));
  const list = path.join(f.dir, 'units.txt');
  fs.writeFileSync(list, names.join('\n') + '\n');
  const args = ['--units-file', list, '--workers', '2', '--cores', '1', '--mem-gib', '2', '--disk-gib', '1'];
  const result = await run(f, args, 'test -f {units}');
  ok(result);
  assert.equal(result.summary.shardPlan.placement.strategy, 'weighted-single');
  assert.deepEqual(result.summary.shards[0].units, names.toReversed());
  assert.equal(result.summary.shards[0].attempts[0].unitTimings.length, names.length);
  assert.deepEqual(f.events().find(event => event.op === 'worker-envelope'), {
    op: 'worker-envelope', workers: 2, cpu: 1,
    memory: result.summary.shards[0].attempts[0].workerBudget.memoryBytes, units: names.toReversed(),
  });
  assert.ok(result.summary.shards[0].attempts[0].workerBudget.memoryBytes > 2*1024**3);
  assert.equal(result.summary.shards[0].attempts[0].workerBudget.reservedMemoryBytes, 2*1024**3);
  returned(f);
  const learned = JSON.parse(fs.readFileSync(historyFile, 'utf8')).units;
  for (const name of names) {
    assert.equal(learned[name].durationSec, workerDurations[name], name);
    assert.equal(learned[name].samples, 1, name);
  }
  const explicit = await run(f, [...args, '--shards', '2'], 'test -f {units}');
  ok(explicit);
  assert.deepEqual(explicit.summary.shardPlan.workers, [2, 2]);
  assert.equal(explicit.summary.shards.length, 2);
  for (const shard of explicit.summary.shards) {
    assert.equal(shard.attempts[0].workerBudget.workers, 2);
    assert.equal(shard.attempts[0].unitTimings.length, 2);
  }
  returned(f);
  const autoArgs = ['--units-file', list, '--cores', '1', '--mem-gib', '2', '--disk-gib', '1'];
  const autoCommand = 'test -f {units}; sleep 0.2';
  const cold = await run(f, autoArgs, autoCommand); ok(cold);
  assert.deepEqual(cold.summary.shards[0].attempts[0].unitExecution,
    { mode: 'serial', width: 1, reason: 'missing-unit-usage' });
  assert.ok(cold.summary.shards[0].attempts[0].unitTimings.every(sample => sample.peakRssBytes > 0));
  const auto = await run(f, autoArgs, autoCommand); ok(auto);
  assert.deepEqual(auto.summary.shards[0].attempts[0].unitExecution, { mode: 'sandboxed', width: 4, limits: 'soft' });
  assert.equal(auto.summary.shards[0].attempts[0].unitTimings.length, 4);
  returned(f);

  const serialList = path.join(f.dir, 'serial.txt');
  fs.writeFileSync(serialList, names[0] + '\n');
  for (const [flags, expected] of [
    [['--workers', '1'], 'caller-opt-out'],
    [['--serial'], 'caller-opt-out'],
    [['--serial-units-file', serialList], 'unit-opt-out'],
  ]) {
    const serial = await run(f, [...autoArgs, ...flags], autoCommand); ok(serial);
    assert.deepEqual(serial.summary.shards[0].attempts[0].unitExecution,
      { mode: 'serial', width: 1, reason: expected });
    assert.equal(serial.summary.shards[0].attempts[0].workerBudget, undefined);
    returned(f);
  }

  const unsupported = fixture({ dynamic: true, workerHarness: 'fallback' });
  const fallbackList = path.join(unsupported.dir, 'units.txt');
  for (const name of names) fs.writeFileSync(path.join(unsupported.repo, name), '// fixture\n');
  git(unsupported.repo, 'add', '.'); git(unsupported.repo, 'commit', '-qm', 'fallback units');
  fs.writeFileSync(fallbackList, names.join('\n') + '\n');
  const fallback = await run(unsupported, ['--units-file', fallbackList, '--shards', '1',
    '--workers', '2', '--cores', '1', '--mem-gib', '2', '--disk-gib', '1'], 'test -f {units}'); ok(fallback);
  const fallbackAttempt = fallback.summary.shards[0].attempts[0];
  assert.deepEqual(fallbackAttempt.unitExecution, { mode: 'serial', width: 1, reason: 'bubblewrap-missing' });
  assert.equal(fallbackAttempt.workerBudget, undefined);
  assert.deepEqual(fallbackAttempt.unitTimings.map(sample => sample.unit), names);
  returned(unsupported);

  const trees = fixture({ dynamic: true, workerHarness: 'trees' });
  for (const name of ['deleted.txt', 'transfer-excluded.txt'])
    fs.writeFileSync(path.join(trees.repo, name), 'fixture\n');
  fs.mkdirSync(path.join(trees.repo, 'source-dir'));
  fs.writeFileSync(path.join(trees.repo, 'source-dir', 'file'), 'fixture\n');
  fs.symlinkSync('source-dir', path.join(trees.repo, 'dir-link'));
  git(trees.repo, 'add', '.');
  git(trees.repo, 'update-index', '--add', '--cacheinfo', '160000', git(trees.repo, 'rev-parse', 'HEAD'), 'uninitialized');
  git(trees.repo, 'commit', '-qm', 'worker tree inputs');
  fs.unlinkSync(path.join(trees.repo, 'deleted.txt'));
  for (const name of names) fs.writeFileSync(path.join(trees.repo, name), '{}\n');
  const treeId = await storeIdentity(trees.repo, 'fixture');
  const treeTimings = path.join(trees.shared, 'timings');
  fs.mkdirSync(treeTimings);
  fs.writeFileSync(path.join(treeTimings, treeId + '.json'), JSON.stringify({
    units: Object.fromEntries(names.map(name => [name, { durationSec: 1 }])),
  }));
  const treeList = path.join(trees.dir, 'units.txt');
  fs.writeFileSync(treeList, names.join('\n') + '\n');
  const isolated = await run(trees, ['--ref', 'worktree', '--units-file', treeList, '--shards', '2',
    '--workers', '2', '--worker-trees', '--cores', '1', '--mem-gib', '1', '--disk-gib', '1'],
  'test -f {units} && test -L dir-link && test -f dir-link/file && test -f .devbox-run.json'
    + ' && test ! -e deleted.txt && test ! -e transfer-excluded.txt && test ! -e uninitialized'
    + ' && test ! -e private.txt && touch private.txt');
  ok(isolated);
  for (const shard of isolated.summary.shards) {
    const attempt = shard.attempts[0];
    assert.deepEqual(attempt.unitExecution, { mode: 'sandboxed', width: 2, limits: 'cgroup' });
    assert.equal(attempt.unitTimings.length, 2);
  }
  returned(trees);
  console.log('PASS worker lease handoff, exact source/ordering, nested budgets, receipts and teardown readback');
}

async function prewarmScenarios() {
  const nothing = result => {
    assert.equal(result.code,75,result.stdout+result.stderr);
    assert.equal(result.summary.outcome,'nothing-seeded');
    assert.equal(result.summary.prewarm.seededHostCount,0);
    assert.deepEqual(result.summary.prewarm.seededHosts,[]);
    assert.match(result.stdout,/nothing seeded.*--wait-idle/);
  };
  const selected = fixture(), selectedRun = await run(selected, ['prewarm', '--host', '192.0.2.1']); ok(selectedRun);
  assert.deepEqual(selectedRun.summary.shards.map(shard => shard.host), ['192.0.2.1']);
  assert.equal(selectedRun.summary.shards[0].slot, 'devbox-cn-light');
  assert.ok(selected.events().filter(event => event.host).every(event => event.host === '192.0.2.1'), 'prewarm contacts only the selected host');
  returned(selected);
  const repeated = fixture(), repeatedRun = await run(repeated, ['prewarm', '--host', '192.0.2.1', '--host', '192.0.2.2']); ok(repeatedRun);
  assert.deepEqual(repeatedRun.summary.shards.map(shard => shard.host), ['192.0.2.2']);
  assert.ok(repeated.events().filter(event => event.host).every(event => event.host === '192.0.2.2'));
  returned(repeated);
  for (const [flags, message] of [
    [['--need', 'unregistered-capability'], /no open slot provides all required capabilities/],
    [['--host', ''], /unknown prewarm host/],
    [['--host', '192.0.2.99'], /unknown prewarm host 192\.0\.2\.99/],
    [['--host', '192.0.2.3'], /ineligible prewarm host 192\.0\.2\.3/],
    [['--host', '192.0.2.4'], /ineligible prewarm host 192\.0\.2\.4/],
    [['--host', '192.0.2.1', '--need', 'vesdk-android'], /ineligible prewarm host 192\.0\.2\.1/],
    [['--host', '192.0.2.1', '--exclude-host', '192.0.2.1'], /ineligible prewarm host 192\.0\.2\.1/],
    [['--host', '192.0.2.1', '--exclude-slot', 'devbox-cn-1,devbox-cn-light'], /ineligible prewarm host 192\.0\.2\.1/],
  ]) {
    const rejected = fixture(), failed = await run(rejected, ['prewarm', ...flags]);
    assert.equal(failed.code, 1); assert.match(failed.stderr, message);
    assert.deepEqual(rejected.events(), [], 'invalid prewarm placement must not contact or acquire a host');
    returned(rejected);
  }
  const regular = fixture(), regularRun = await run(regular, ['--host', '192.0.2.1', '--host', '192.0.2.2']); ok(regularRun);
  assert.equal(regularRun.summary.shards[0].host, '192.0.2.1', 'regular-run placement keeps ignoring the scalar host option');
  returned(regular);
  console.log('PASS selected prewarm host, last repeated host, unknown/closed/incapable/excluded refusals and unchanged regular-run placement');
  const f = fixture(), r = await run(f, ['prewarm'], 'mkdir -p build; echo warmed > build/cache'); ok(r);
  assert.equal(r.summary.mode, 'prewarm'); assert.equal(r.summary.shards.length, 2);
  assert.deepEqual(r.summary.prewarm.warmedHosts, ['192.0.2.1','192.0.2.2']);
  assert.deepEqual(r.summary.shards.map(shard => shard.slot).sort(), ['devbox-cn-light', 'devbox-cn-light-2']);
  assert.ok(f.events().filter(e => e.op === 'run').every(e => e.nice === true));
  assert.ok(f.events().filter(e => e.op === 'acquire-call').every(e => e.args[0] === 'take'));
  returned(f);
  const busy = path.join(f.shared, 'locks/devbox-cn-1.d'); fs.mkdirSync(busy); fs.writeFileSync(path.join(busy, 'info'), 'by\tforeign\npid\t1\n');
  const beforeBusy = f.events().length, selectedBusy = await run(f, ['prewarm', '--host', '192.0.2.1']); nothing(selectedBusy);
  assert.deepEqual(selectedBusy.summary.shards, []);
  assert.deepEqual(f.events().slice(beforeBusy), [], 'busy selected host must not redirect work to the idle host');
  const eligible = await run(f, ['prewarm', '--need', 'vesdk-android']); ok(eligible); assert.equal(eligible.summary.shards.length, 1);
  const otherBusy = path.join(f.shared, 'locks/devbox-cn-2.d'); fs.mkdirSync(otherBusy);
  const none = await run(f, ['prewarm']); nothing(none); assert.deepEqual(none.summary.shards, []);
  fs.rmSync(busy, { recursive: true }); fs.rmdirSync(otherBusy); returned(f);
  const registry = path.join(f.shared, 'resources.tsv');
  fs.writeFileSync(registry, fs.readFileSync(registry, 'utf8').split('\n').filter(line => !line.startsWith('devbox-cn-light')).join('\n'));
  fs.appendFileSync(registry, 'devbox-cn-5\tremote\topen\t-\textra alice@192.0.2.1 caps=node\n');
  ok(await run(f, ['--exclude-slot', 'devbox-cn-1', '--exclude-host', '192.0.2.2'], 'mkdir -p build; echo mru > build/cache'));
  const mru = await run(f, ['prewarm', '--exclude-host', '192.0.2.2'], 'test "$(cat build/cache)" = mru'); ok(mru);
  assert.equal(mru.summary.shards[0].slot, 'devbox-cn-5'); returned(f);
  assert.equal(parseArgs(['prewarm', '--project', 'p', '--repo', f.repo, '--command', 'true']).ref, 'main');
  for (const minutes of ['0','-1','121','NaN'])
    assert.throws(() => parseArgs(['prewarm','--project','p','--repo',f.repo,'--command','true','--wait-idle',minutes]),/--wait-idle must be/);
  assert.throws(() => parseArgs(['--project','p','--task','t','--repo',f.repo,'--wait-idle','1','--','true']),/prewarm only/);
  const race = fixture({ prewarmBusyOnAcquire: true }), skipped = await run(race, ['prewarm']); nothing(skipped);
  assert.ok(skipped.summary.shards.every(shard => shard.skipped));
  assert.ok(skipped.summary.prewarm.hosts.every(host => host.reason === 'host became busy'));
  assert.ok(!race.events().some(event => event.op === 'run'));
  for (const slot of ['devbox-cn-1', 'devbox-cn-2']) fs.rmSync(path.join(race.shared, 'locks', slot + '.d'), { recursive: true });
  returned(race);
  const health = fixture(), healthFile = path.join(health.shared, 'box-health.json');
  fs.writeFileSync(healthFile, JSON.stringify({ '192.0.2.1': { manual: true }, '192.0.2.2': { quarantinedUntil: Date.now() / 1000 + 60 } }));
  const blocked = await run(health, ['prewarm']); nothing(blocked); assert.deepEqual(blocked.summary.shards, []);
  assert.ok(blocked.summary.prewarm.hosts.every(host => host.outcome === 'quarantined'));
  const selectedBlocked = await run(health, ['prewarm', '--host', '192.0.2.1']); nothing(selectedBlocked);
  assert.deepEqual(selectedBlocked.summary.shards, []);
  assert.ok(!health.events().some(event => ['probe', 'run', 'take'].includes(event.op)));
  fs.writeFileSync(healthFile, JSON.stringify({ '192.0.2.1': { manual: true }, '192.0.2.2': { quarantinedUntil: 1 } }));
  const expired = await run(health, ['prewarm']); ok(expired); assert.equal(expired.summary.shards.length, 1); returned(health);
  const inputs = fixture({inputPlacement:true,prewarmHashStall:'192.0.2.2'});
  const {hash} = await fingerprint(path.join(inputs.repo,'source.txt'));
  const archive = `name=package,hash=${'a'.repeat(64)},archiveHash=${hash},rebuildable=yes,cost=1s,size=0.01,seed=source.txt`;
  const flags = ['prewarm','--input',archive];
  const hold = slot => {
    const lock = path.join(inputs.shared,'locks',slot + '.d');
    fs.mkdirSync(lock); fs.writeFileSync(path.join(lock,'info'),`by\tfixture-other\npid\t${process.pid}\n`);
    return () => fs.rmSync(lock,{recursive:true,force:true});
  };
  const freeFirst = hold('devbox-cn-1'), freeSecond = hold('devbox-cn-2');
  let releaseTimer;
  try {
    const cold = await run(inputs,flags,'true'); nothing(cold);
    assert.equal(cold.summary.shardPlan.count,0);
    assert.ok(cold.summary.prewarm.hosts.every(host => host.outcome === 'busy'));
    assert.equal(cold.summary.prewarm.hosts[1].cacheCheck,'cache verification timed out');
    assert.match(cold.summary.message,/192\.0\.2\.2: host was not idle; cache verification timed out/);
    delete inputs.config.prewarmHashStall;
    fs.writeFileSync(inputs.env.DEVBOX_FIXTURE,JSON.stringify(inputs.config));
    const bounded = await run(inputs,[...flags,'--wait-idle','0.1','--queue-timeout','0.025'],'true'); nothing(bounded);
    assert.ok(bounded.summary.prewarm.hosts.every(host => host.outcome === 'wait-idle-timeout'));
    assert.ok(bounded.summary.prewarm.idleWaitSec >= 1.4 && bounded.summary.prewarm.idleWaitSec < 4);
    assert.ok(!inputs.events().some(event => ['seed','take','run'].includes(event.op)));
    const prior = inputs.events().length;
    const waited = await run(inputs,[...flags,'--host','192.0.2.1','--wait-idle','0.1'],'true',
      events => events.slice(prior).some(event => event.op === 'inputs'), () => { releaseTimer = setTimeout(freeFirst, 1500); });
    ok(waited);
    assert.ok(waited.summary.prewarm.idleWaitSec > 0);
    assert.equal(waited.summary.prewarm.seededHostCount,1);
    assert.deepEqual(waited.summary.prewarm.seededHosts,['192.0.2.1']);
    assert.ok(inputs.events().slice(prior).every(event => event.host !== '192.0.2.2'));
  } finally { clearTimeout(releaseTimer); freeFirst(); freeSecond(); }
  const fill = await run(inputs,flags,'true'); ok(fill);
  assert.deepEqual(fill.summary.prewarm.seededHosts,['192.0.2.2']);
  assert.deepEqual(fill.summary.prewarm.alreadyCachedHosts,['192.0.2.1']);
  const freeCachedFirst = hold('devbox-cn-1'), freeCachedSecond = hold('devbox-cn-2');
  try {
    const before = inputs.events().length;
    const cached = await run(inputs,[...flags,'--wait-idle','0.1'],'true'); ok(cached);
    assert.equal(cached.summary.outcome,'already-cached');
    assert.match(cached.stdout,/prewarm: already cached/);
    assert.equal(cached.summary.prewarm.idleWaitSec,0);
    assert.equal(cached.summary.prewarm.seededHostCount,0);
    assert.deepEqual(cached.summary.prewarm.alreadyCachedHosts,['192.0.2.1','192.0.2.2']);
    assert.ok(!inputs.events().slice(before).some(event => ['seed','take','run'].includes(event.op)));
    fs.unlinkSync(fill.summary.shards[0].attempts[0].seeds[0].path);
    const evicted = await run(inputs,flags,'true'); nothing(evicted);
    assert.deepEqual(evicted.summary.prewarm.alreadyCachedHosts,['192.0.2.1'],'old index does not prove an evicted archive is cached');
  } finally { freeCachedFirst(); freeCachedSecond(); }
  returned(inputs);
  console.log('PASS prewarm idle/capability filtering, light preference, nice, typed empty results, bounded idle wait, seeded counts and live cached readback');
}

async function credentialScenarios() {
  const fake = 'fixtureValue123', fakeAccess = 'AKIA' + '0'.repeat(16);
  for (const key of ['ACCESS_KEY', 'SCRECT_KEY', 'SECRET_VALUE', 'NEXUS_LOGIN', 'MAGIC_WORD', 'MY_PRIVATE', 'MY_PWD', 'AUTH_VALUE', 'CREDENTIAL_VALUE']) {
    assert.ok(transferFindings(`${key}=${fake}`).some(hit => hit.key === key));
    assert.deepEqual(transferFindings(`${key}=\u0024{ENV}`), []);
    assert.deepEqual(transferFindings(`${key}=true`), []);
    assert.deepEqual(transferFindings(`${key}=https://example.invalid/public`), []);
  }
  assert.deepEqual(transferFindings('keyAlias="publicAlias123"'), []);
  assert.deepEqual(transferFindings('signing.keyAlias = "publicAlias123"', { dsl: true }), []);
  assert.deepEqual(transferFindings('ACCESS_KEY = "prefix" + System.getenv("ENV")', { dsl: true }), []);
  assert.deepEqual(transferFindings('SECRET_VALUE = config.value', { dsl: true }), []);
  assert.deepEqual(transferFindings('credentials(PasswordCredentials::class)', { dsl: true }), []);
  assert.ok(transferFindings('ACCESS_KEY = """fixtureValue123"""', { dsl: true }).some(hit => hit.key === 'ACCESS_KEY'));
  assert.ok(transferFindings('mapOf("SCRECT_KEY" to "fixtureValue123")', { dsl: true }).some(hit => hit.key === 'SCRECT_KEY'));
  assert.deepEqual(transferFindings('{"auth": {"TOKEN": "\u0024{ENV}"}, "keyAlias": "publicAlias123"}'), []);
  assert.ok(transferFindings(`SCRECT_KEY.set("${fake}")`, { dsl: true }).some(hit => hit.key === 'SCRECT_KEY'));
  const cases = [
    ['gradle.properties', `ACCESS_KEY=${fake}\nSCRECT_KEY=${fake}\nNEXUS_LOGIN=${fake}\n`, 'ACCESS_KEY'],
    ['settings.yaml', `nested:\n  MAGIC_WORD: ${fake}\n`, 'MAGIC_WORD'],
    ['settings.json', JSON.stringify({ nested: { ACCESS_KEY: fake } }), 'ACCESS_KEY'],
    ['build.gradle.kts', `credentials { password("${fake}") }`, 'password'],
    ['settings.toml', `PRIVATE_VALUE = "${fake}"`, 'PRIVATE_VALUE'],
    ['settings.cfg', `payload=-----BEGIN RSA PRIVATE KEY-----\n${fake}\n-----END RSA PRIVATE KEY-----`, 'PRIVATE_KEY_BLOCK'],
    ['settings.ini', `value=${fakeAccess}`, 'AKIA_ACCESS_KEY'],
    ['settings.plist', `<plist><dict><key>SCRECT_KEY</key><string>${fake}</string></dict></plist>`, 'SCRECT_KEY'],
  ];
  for (const [name, text, key] of cases) {
    const f = fixture(); fs.writeFileSync(path.join(f.repo, name), text);
    const r = await run(f, ['--ref', 'worktree']);
    assert.equal(r.code, 1); assert.ok(r.stderr.includes(name)); assert.match(r.stderr, /count=\d+/);
    assert.ok(r.stderr.toLowerCase().includes(key.toLowerCase()));
    assert.ok(r.stderr.includes('source-only export') && r.stderr.includes('references/devbox-run.md'));
    assert.ok(!r.stderr.includes(fake) && !r.stdout.includes(fake) && !r.stderr.includes(fakeAccess));
    assert.deepEqual(f.events(), [], 'gate precedes every SSH/res operation');
  }
  const historical = fixture();
  const privateSource = fixture(), privatePath = path.join(privateSource.repo, '.aws');
  fs.mkdirSync(privatePath); fs.writeFileSync(path.join(privatePath, 'config.json'), '{}');
  git(privateSource.repo, 'add', '.'); git(privateSource.repo, 'commit', '-qm', 'synthetic private path');
  const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  const contentRead = path.join(privateSource.dir, 'content-read');
  fs.writeFileSync(path.join(privateSource.dir, 'bin/git'), `#!/usr/bin/env python3
import os, sys
if 'cat-file' in sys.argv and 'blob' in sys.argv:
    open(${JSON.stringify(contentRead)}, 'w').close()
os.execv(${JSON.stringify(realGit)}, ['git', *sys.argv[1:]])
`, { mode: 0o755 });
  for (const deleted of [false, true]) {
    if (deleted) { git(privateSource.repo, 'rm', '-r', '.aws'); git(privateSource.repo, 'commit', '-qm', 'remove private path'); }
    const result = await run(privateSource);
    assert.equal(result.code, 1); assert.match(result.stderr, /credential-related paths/);
    assert.ok(!fs.existsSync(contentRead), 'private names/history refused before reading any blob');
    assert.deepEqual(privateSource.events(), []);
  }
  fs.writeFileSync(path.join(historical.repo, 'config.yaml'), `ACCESS_KEY: ${fake}`);
  git(historical.repo, 'add', '.'); git(historical.repo, 'commit', '-qm', 'history-only fixture');
  git(historical.repo, 'rm', 'config.yaml'); git(historical.repo, 'commit', '-qm', 'remove config');
  const old = await run(historical), historicalOutput = old.stdout + old.stderr;
  assert.equal(old.code, 1); assert.ok(historicalOutput.includes('config.yaml'), historicalOutput); assert.ok(!historicalOutput.includes(fake));
  assert.ok(historical.events().some(event => event.op === 'take'));
  assert.ok(!historical.events().some(event => ['bundle', 'run'].includes(event.op)), 'history gate still precedes transfer and execution');
  returned(historical);
  const staged = fixture();
  fs.writeFileSync(path.join(staged.repo, 'project.conf'), `SCRECT_KEY=${fake}`); git(staged.repo, 'add', '.');
  fs.writeFileSync(path.join(staged.repo, 'project.conf'), 'SCRECT_KEY=\n');
  assert.equal((await run(staged, ['--ref', 'worktree'])).code, 1); assert.deepEqual(staged.events(), []);
  const binary = fixture();
  const plist = execFileSync('python3', ['-c', 'import plistlib,sys;sys.stdout.buffer.write(plistlib.dumps({"SCRECT_KEY":b"fixtureValue123"},fmt=plistlib.FMT_BINARY))']);
  fs.writeFileSync(path.join(binary.repo, 'settings.plist'), plist); git(binary.repo, 'add', '.'); git(binary.repo, 'commit', '-qm', 'binary plist fixture');
  const binaryRun = await run(binary); assert.equal(binaryRun.code, 1); assert.ok(binaryRun.stderr.includes('settings.plist') && binaryRun.stderr.includes('SCRECT_KEY')); assert.ok(!binaryRun.stderr.includes(fake)); assert.deepEqual(binary.events(), []);
  const overlay = fixture(); fs.writeFileSync(path.join(overlay.repo, 'project.conf'), 'ACCESS_KEY=\n'); git(overlay.repo, 'add', '.'); git(overlay.repo, 'commit', '-qm', 'blank');
  fs.writeFileSync(path.join(overlay.repo, 'project.conf'), `ACCESS_KEY=${fake}`);
  assert.equal((await run(overlay, ['--ref', 'worktree'])).code, 1); assert.deepEqual(overlay.events(), []);
  const negative = fixture();
  fs.writeFileSync(path.join(negative.repo, 'gradle.properties'), 'ACCESS_KEY=\u0024{ENV}\nSCRECT_KEY=\nNEXUS_URL=https://example.invalid/public\nkeyAlias=publicAlias123\nPRIVATE_ENABLED=true\n');
  fs.writeFileSync(path.join(negative.repo, 'build.gradle.kts'), 'val ACCESS_KEY = System.getenv("ENV")\nval SECRET_VALUE = config.value\nkeyAlias("publicAlias123")\n');
  fs.writeFileSync(path.join(negative.repo, 'settings.json'), JSON.stringify({ ACCESS_KEY: '${ENV}', PRIVATE_ENABLED: true, NEXUS_URL: 'https://example.invalid/public', keyAlias: 'publicAlias123' }));
  git(negative.repo, 'add', '.'); git(negative.repo, 'commit', '-qm', 'nonliteral/public fixture');
  ok(await run(negative)); returned(negative);
  const logged = fixture(); const logRun = await run(logged, [], `printf "SCRECT_KEY=${fake}\\nMY_PASS=${fake}\\nAUTH_VALUE=${fake}\\n${fakeAccess}\\n-----BEGIN RSA PRIVATE KEY-----\\n${fake}\\n-----END RSA PRIVATE KEY-----\\n"`); ok(logRun);
  assert.ok(!logRun.stdout.includes(fake) && !logRun.stdout.includes(fakeAccess));
  assert.ok(!fs.readFileSync(logRun.summary.shards[0].log, 'utf8').includes(fake)); returned(logged);
  console.log('PASS hard pre-transfer properties/YAML/JSON/DSL/PEM/AKIA/plist gate, history/staged/overlay checks, references/public exclusions and value-free logs');
}

async function receiptScenarios() {
  const f = fixture();
  const registry = path.join(f.shared, 'resources.tsv');
  fs.writeFileSync(registry, fs.readFileSync(registry, 'utf8').replaceAll('bob@192.0.2.2', 'alice@192.0.2.1'));
  const command = 'test "$DEVBOX_RUN_RECEIPT" -ef "$PWD/.devbox-run.json" && test -f "$DEVBOX_RUN_RECEIPT" && test -z "$(git status --porcelain)"';
  ok(await run(f, [], command));
  const exclude = git(workspace(f), 'rev-parse', '--path-format=absolute', '--git-path', 'info/exclude');
  fs.appendFileSync(exclude, '\n# preserve existing slot rules\nexisting-output/\n');
  const before = fs.readFileSync(exclude);
  // Keep both shards alive until both slots are acquired; tiny commands can
  // otherwise complete before the second shard acquires and legitimately reuse one slot.
  const rendezvous = `touch '${f.dir}/receipt-{shard}'; i=0; while [ ! -f '${f.dir}/receipt-1' ] || [ ! -f '${f.dir}/receipt-2' ]; do i=$((i+1)); [ "$i" -lt 250 ] || exit 9; sleep 0.02; done`;
  ok(await run(f, ['--shards', '2', '--env', 'DEVBOX_RUN_RECEIPT=wrong'], command + '; ' + rendezvous));
  assert.deepEqual(fs.readFileSync(exclude), before, 'idempotent update preserves all existing exclude bytes');
  assert.equal(fs.readFileSync(exclude, 'utf8').split('\n').filter(line => line === '/.devbox-run.json').length, 1);
  assert.equal(git(workspace(f, '192.0.2.1', 'devbox-cn-2'), 'rev-parse', '--path-format=absolute', '--git-path', 'info/exclude'), exclude);
  returned(f);
  console.log('PASS clean git status with discoverable receipt, worktree-aware shared exclude, idempotence and existing-rule preservation');
}

async function projectCommandScenarios() {
  const f = fixture(), commands = path.join(f.dir, 'commands.json');
  fs.writeFileSync(commands, JSON.stringify([
    {id:'one',command:'printf "one\\n"; sleep 0.2'},
    {id:'two',command:'printf "two\\n"; sleep 0.2'},
    {id:'three',command:'printf "three\\n"; sleep 0.2'},
  ]));
  const result = await run(f, ['--commands-file', commands, '--shards', '3', '--cores', '2', '--memory', '4']);
  ok(result); returned(f);
  assert.equal(result.summary.shards.length,3);
  assert.deepEqual(result.summary.projectCommands.map(row=>row.id),['one','two','three']);
  const records=result.summary.shards.flatMap(shard=>shard.attempts.flatMap(attempt=>attempt.unitTimings||[]));
  assert.deepEqual(records.map(row=>row.unit).sort(),['one','three','two']);
  assert.ok(records.every(row=>row.exit===0));
  assert.ok(result.summary.shards.every(shard=>shard.attempts.some(attempt=>attempt.commandStartedAt && attempt.admissionToCommandSec>=0)));
  for (const shard of result.summary.shards) {
    const state=JSON.parse(fs.readFileSync(shard.stateFile));
    assert.equal(state.status,'complete');
    assert.ok(state.transitions.some(row=>row.phase==='sourceTransferIn'));
    assert.ok(state.transitions.some(row=>row.phase==='remoteCommand'));
  }
  // Both command-list and direct Make-proof-style invocations preserve exclusions.
  for (const commandList of [false,true]) {
    const target=fixture(), file=path.join(target.dir,'command.json');
    fs.writeFileSync(file,JSON.stringify([{id:'make-proof',command:'printf Make-proof'}]));
    const flags=['--exclude-host','192.0.2.1','--exclude-reason','fixture host unavailable','--prefer-host','192.0.2.1'];
    const proof=await run(target,[...flags,...(commandList?['--commands-file',file]:[])],'printf Make-proof');
    ok(proof);returned(target);assert.equal(proof.summary.shards[0].host,'192.0.2.2');
    assert.ok(target.events().filter(event=>event.op==='acquire-call').every(event=>event.args.includes('--exclude-host')));
  }
  let observed=false;
  const live=fixture();
  const execution=await run(live, [], 'sleep 0.5', () => {
    const out=fs.readdirSync(live.dir).find(name=>name.startsWith('out-'));
    const file=out&&path.join(live.dir,out,'shard-1-state.json');
    return file&&fs.existsSync(file)&&JSON.parse(fs.readFileSync(file)).status==='running';
  }, (child,out) => {
    const state=JSON.parse(fs.readFileSync(path.join(out,'shard-1-state.json')));
    assert.ok(state.admittedAt&&state.commandStartedAt);observed=true;
  });
  ok(execution);returned(live);assert.ok(observed);
  console.log('PASS project command list across claims, unit receipts, phase markers and live running readback');
}

async function resProgressScenarios() {
  const f = fixture({ acquireProgress: true, progressStderrDelay: 250 });
  let observed = false;
  const result = await run(f, ['--env', 'N=1', '--env', 'LABEL=fixture-long-value'],
    'printf "result: %s23 %s\\n" "$N" "$LABEL"; printf "MY_PASS=fixture-remote-value\\n"', () => {
    const out = fs.readdirSync(f.dir).find(name => name.startsWith('out-'));
    if (!out) return false;
    const file = path.join(f.dir, out, 'shard-1-state.json');
    if (!fs.existsSync(file)) return false;
    const events = JSON.parse(fs.readFileSync(file)).resEvents || [];
    return ['waiter-start', 'rollback', 'ack'].every(kind => events.some(event => event.kind === kind));
  }, (child, out) => {
    const state = JSON.parse(fs.readFileSync(path.join(out, 'shard-1-state.json')));
    assert.equal(state.status, 'acquiring');
    assert.ok(!f.events().some(event => event.op === 'take'), 'progress visible before acquisition/close');
    for (const kind of ['waiter-start', 'rollback', 'ack']) assert.ok(state.resEvents.some(event => event.kind === kind));
    assert.ok(state.resEvents.some(event => event.stream === 'stderr'));
    assert.ok(state.resEvents.every(event => Number.isFinite(Date.parse(event.time))));
    assert.match(fs.readFileSync(path.join(out, 'shard-1.log'), 'utf8'), /\[\d{4}-[^\]]+\] \[shard 1\] res wait-pool stdout: waiter-start/);
    fs.writeFileSync(path.join(f.dir, 'progress-observed'), 'observed\n');
    observed = true;
  });
  ok(result); returned(f); assert.ok(observed);
  assert.equal(result.summary.shards[0].slot, 'devbox-cn-1', 'final stdout parsing remains unchanged');
  const state = JSON.parse(fs.readFileSync(result.summary.shards[0].stateFile));
  assert.equal(state.status, 'complete'); assert.equal(state.exit, 0);
  assert.ok(state.resEvents.some(event => event.kind === 'slot'));
  assert.ok(state.resEvents.some(event => event.operation === 'return'));
  assert.ok(state.resEvents.some(event => event.stream === 'stdout' && event.message === 'res: pass 1 started'));
  assert.ok(state.resEvents.some(event => event.stream === 'stderr' && event.message === 'res: pass 1 waiting'));
  const log = fs.readFileSync(result.summary.shards[0].log, 'utf8');
  for (const output of [result.stdout, log]) {
    assert.match(output, /syntax error near unexpected token/);
    assert.match(output, /slot=devbox-cn-1/);
    assert.match(output, /result: 123 \[MASKED\]/);
    assert.match(output, /\[MASKED sensitive output\]/);
    assert.doesNotMatch(output, /fixture-(?:long|res|remote)-value/);
  }
  assert.doesNotMatch(JSON.stringify(state), /fixture-res-value/);
  console.log('PASS live res diagnostics, slot parsing, short env values, and local and remote value masking');
}

async function bundleRecovery() {
  const f = fixture(); const initial = await run(f); ok(initial);
  const store = initial.summary.shards[0].attempts[0].repository;
  const sibling = path.join(f.dir, 'sibling');
  git(f.repo, 'clone', f.repo, sibling);
  git(sibling, '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-m', 'foreign');
  const foreign = git(sibling, 'rev-parse', 'HEAD');
  git(store, 'fetch', sibling, 'HEAD:refs/heads/foreign');
  assert.throws(() => git(f.repo, 'cat-file', '-e', foreign));
  const realGit = execFileSync('which', ['git'], {encoding:'utf8'}).trim();
  const trace = path.join(f.dir, 'bundle-plans');
  fs.writeFileSync(path.join(f.dir, 'bin/git'), `#!/usr/bin/env python3
import json, os, sys
args=sys.argv[1:]
if 'bundle' in args and 'create' in args:
    bases=[x for x in args if x.startswith('^')]
    with open(${JSON.stringify(trace)}, 'a') as f: print(json.dumps(bases),file=f)
    if bases and os.getenv('FIXTURE_PACK_FAILURE'):
        sys.exit('pack-objects died (fixture)')
os.execv(${JSON.stringify(realGit)}, ['git', *args])
`, {mode:0o755});
  for (const name of ['next', 'last']) {
    fs.writeFileSync(path.join(f.repo,'source.txt'), name); git(f.repo, 'commit', '-am', name);
    if (name === 'last') {
      f.env.FIXTURE_PACK_FAILURE = '1';
      fs.writeFileSync(trace, '');
    }
    const head = git(f.repo,'rev-parse','HEAD');
    ok(await run(f, [], `test "$(git rev-parse HEAD)" = ${head} && test "$(cat source.txt)" = ${name}`));
    const plans = fs.readFileSync(trace,'utf8').trim().split('\n').map(JSON.parse);
    assert.ok(plans.every(bases => !bases.includes('^'+foreign)));
    assert.deepEqual(plans.map(bases => bases.length), name === 'last' ? [2,1,0] : [1]);
  }
  returned(f);
  console.log('PASS foreign store commit skipped, verified bases reduced, full fallback checks out requested HEAD');
}

async function stopOwnership() {
  const f = fixture(), other = spawn('sleep',['120'], {detached:true, stdio:'ignore'});
  const closed = new Promise(resolve => other.once('exit', resolve));
  try {
    const r = await run(f, [], 'sleep 100', events => events.some(e => e.op === 'group'), (_, out) => {
      const receipt = JSON.parse(fs.readFileSync(path.join(out,'run.json')));
      const stale = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
      const request = id => spawnSync(process.execPath,[script,'stop','--out',out,'--run-id',id], { env: f.env, encoding: 'utf8' });
      // A stale receipt from another run must not stop either the job or the foreign process.
      assert.equal(request(stale).status, 1);
      assert.ok(!fs.existsSync(path.join(out,'stop-'+receipt.runId)));
      const stopped = request(receipt.runId);
      assert.equal(stopped.status, 0, stopped.stdout + stopped.stderr);
      const stopReceipt = JSON.parse(fs.readFileSync(path.join(out, 'stop-result.json')));
      assert.match(stopReceipt.stopId, /^[0-9a-f-]{36}$/);
      assert.notEqual(stopReceipt.stopId, receipt.runId);
      assert.match(stopped.stdout, new RegExp('stopId=' + stopReceipt.stopId));
      assert.ok(stopped.stdout.split('\n').filter(line => line.startsWith('{')).map(JSON.parse).some(value => value.stopId === stopReceipt.stopId));
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(out, `stop-${stopReceipt.stopId}.json`))), stopReceipt);
    });
    assert.equal(r.code,143); returned(f);
    const ctl = path.join(f.dir,'stale-control'); fs.mkdirSync(ctl);
    const old = {pid:other.pid, start:'0', run:'previous-run'};
    fs.writeFileSync(path.join(ctl,'owner.json'),JSON.stringify(old));
    fs.writeFileSync(path.join(ctl,'group.json'),JSON.stringify(old));
    const cleanup = () => spawnSync('python3',['-c',remoteScripts.cleanup,Buffer.from(JSON.stringify({control:ctl})).toString('base64')]);
    assert.equal(cleanup().status,70); assert.ok(!fs.existsSync(path.join(ctl,'cancel')));
    // Exercise the production signal gate with a real, live foreign process group.
    // Supply synthetic /proc fields so the start-time/parent mismatch is deterministic on macOS too.
    const verifyGate = `import ast,json,os,signal,sys
tree=ast.parse(sys.stdin.read())
node=next(n for n in tree.body if isinstance(n,ast.FunctionDef) and n.name=='signal_owned')
exec(compile(ast.Module(body=[node],type_ignores=[]),'signal-gate','exec'))
pid=int(sys.argv[1]); fields=['0']*20
fields[1]=str(os.getpid()); fields[2]=str(pid); fields[19]='new-start'
stat=lambda _: fields
for group in (True,False):
    signal_owned(pid,'stale-start',signal.SIGTERM,group)
fields[1]='0'
for group in (True,False):
    signal_owned(pid,'new-start',signal.SIGTERM,group)
os.kill(pid,0)`;
    execFileSync('python3',['-c',verifyGate,String(other.pid)],{input:remoteScripts.run});
    if (process.platform === 'linux') {
      const active = path.join(f.dir,'linux-supervisor'); fs.mkdirSync(active);
      const data = { control:active, workspace:f.dir, slot:'devbox-cn-1', seconds:5, env:{},
        command:'sleep 120 & echo $! > owned-background; exit 7' };
      const result = spawnSync('python3',['-c',remoteScripts.run,Buffer.from(JSON.stringify(data)).toString('base64')],{timeout:20000});
      assert.equal(result.status,7,result.stderr?.toString());
      // Debian's ~/.bash_logout fails without a terminal at shell level 1. An explicit exit must keep its code.
      const home = path.join(f.dir,'logout-home'); fs.mkdirSync(home);
      fs.writeFileSync(path.join(home,'.bash_logout'),'if [ "$SHLVL" = 1 ]; then false; fi\n');
      for (const code of [0,5]) {
        const control = path.join(f.dir,'logout-'+code); fs.mkdirSync(control);
        const ended = spawnSync('python3',['-c',remoteScripts.run,Buffer.from(JSON.stringify({ ...data, control, env:{HOME:home}, command:`set -e; exit ${code}` })).toString('base64')],
          {timeout:20000,env:{...process.env,SHLVL:'0'}});
        assert.equal(ended.status,code,ended.stderr?.toString());
      }
      assert.equal(JSON.parse(fs.readFileSync(path.join(active,'done.json'))).gone,true);
      assert.throws(() => process.kill(Number(fs.readFileSync(path.join(f.dir,'owned-background'))),0), /ESRCH/);
      old.run = path.basename(ctl);
      for (const file of ['owner.json','group.json']) fs.writeFileSync(path.join(ctl,file),JSON.stringify(old));
      assert.equal(cleanup().status,0, 'reused group ID with a different start time');
      const reconnect = control => spawnSync('python3', ['-c', remoteScripts.reconnect,
        Buffer.from(JSON.stringify({ control })).toString('base64')], { encoding: 'utf8' });
      const reconnected = reconnect(active);
      assert.equal(reconnected.stdout.trim(), 'group-gone');
      assert.match(reconnected.stderr, /^DEVBOX_RUNTIME_RESOURCES=\{"mode": "none"\}$/m);
      const stat = fs.readFileSync(`/proc/${other.pid}/stat`, 'utf8').split(')').at(-1).trim().split(' ');
      fs.rmSync(path.join(ctl, 'cancel'));
      fs.writeFileSync(path.join(ctl, 'group.json'), JSON.stringify({ ...old, start: stat[19] }));
      assert.equal(reconnect(ctl).stdout.trim(), 'group-running');
      assert.ok(!fs.existsSync(path.join(ctl, 'cancel')), 'read-only reconnect must never cancel a process');
      const streamControl = path.join(f.dir, 'linux-stream-drop'); fs.mkdirSync(streamControl);
      const stream = spawn('python3', ['-c', remoteScripts.run, Buffer.from(JSON.stringify({
        control: streamControl, workspace: f.dir, slot:'devbox-cn-1', seconds: 5, env: {}, stream: true,
        command: 'echo before-drop; sleep 0.5; echo after-drop; exit 3',
      })).toString('base64')], { stdio: ['ignore', 'pipe', 'pipe'] });
      let delivered = Buffer.alloc(0);
      stream.stdout.on('data', chunk => { delivered = Buffer.concat([delivered, chunk]); });
      const streamClosed = new Promise(resolve => stream.once('close', resolve));
      try {
        const deadline = Date.now() + 5000;
        while (!delivered.includes(Buffer.from('before-drop')) && Date.now() < deadline) await sleep(10);
        assert.match(delivered.toString(), /before-drop/);
        stream.kill('SIGHUP'); await streamClosed;
        const recovered = spawnSync('python3', ['-c', remoteScripts.result, Buffer.from(JSON.stringify({
          control: streamControl, offset: delivered.length, seconds: 5,
        })).toString('base64')], { encoding: 'utf8', timeout: 8000 });
        assert.equal(recovered.status, 0, recovered.stderr);
        const record = JSON.parse(recovered.stdout);
        assert.equal(record.exit, 3);
        assert.equal(Buffer.from(record.tail, 'base64').toString(), 'after-drop\n');
        assert.equal(reconnect(streamControl).stdout.trim(), 'group-gone');
      } finally {
        stream.kill('SIGTERM');
        const cleaned = spawnSync('python3', ['-c', remoteScripts.cleanup,
          Buffer.from(JSON.stringify({ control: streamControl })).toString('base64')], { encoding: 'utf8', timeout: 25000 });
        assert.equal(cleaned.status, 0);
        assert.equal(cleaned.stdout.trim(), 'group-gone');
        assert.match(cleaned.stderr, /^DEVBOX_RUNTIME_RESOURCES=\{"mode": "none"\}$/m);
      }
    }
    const alive = await Promise.race([closed.then(() => false), sleep(100).then(() => true)]);
    assert.equal(alive,true,'the foreign process survived both stop and cleanup');
  } finally { other.kill('SIGTERM'); await closed; }
  console.log('PASS UUID stop targets its own run; stale remote ownership records preserve foreign process');
}

async function metricScenarios() {
  const host = '192.0.2.1';
  const load = path.join(temp, 'loadavg'), mem = path.join(temp, 'meminfo'), io = path.join(temp, 'pressure-io');
  fs.writeFileSync(load, '99.00 2.50 1.00 1/1 1\n');
  fs.writeFileSync(mem, 'MemTotal: 33554432 kB\nMemAvailable: 25165824 kB\n');
  fs.writeFileSync(io, 'some avg10=12.34 avg60=23.45 avg300=1.00 total=1234\nfull avg10=4.56 avg60=2.00 avg300=0.00 total=567\n');
  const metricsSource = remoteScripts.metrics.replace("'/proc/loadavg'", JSON.stringify(load))
    .replace("'/proc/meminfo'", JSON.stringify(mem)).replace("'/proc/pressure/io'", JSON.stringify(io));
  const actual = JSON.parse(execFileSync('python3', ['-c', metricsSource, Buffer.from(JSON.stringify({ root: temp })).toString('base64')], { encoding: 'utf8' }));
  assert.ok(actual.cores > 0);
  assert.equal(actual.load5, 2.5);
  assert.equal(actual.memAvailableGiB, 24);
  assert.ok(actual.freeGiB > 0);
  assert.deepEqual([actual.io_some_avg10, actual.io_some_avg60, actual.io_full_avg10], [12.34, 23.45, 4.56]);
  fs.rmSync(io);
  const missing = JSON.parse(execFileSync('python3', ['-c', metricsSource, Buffer.from(JSON.stringify({ root: temp })).toString('base64')], { encoding: 'utf8' }));
  assert.deepEqual([missing.io_some_avg10, missing.io_some_avg60, missing.io_full_avg10], [null, null, null]);
  const config = f => path.join(f.shared, 'machine.conf');
  const setGate = (f, enabled) => fs.writeFileSync(config(f), `DEVBOX_DYNAMIC_ADMISSION=${enabled}\nDEVBOX_DYNAMIC_HOSTS=${host}\n`);
  const f = fixture({ ioMetrics: { io_some_avg10: 12.34, io_some_avg60: 23.45, io_full_avg10: 4.56 } });
  setGate(f, 1);
  const file = path.join(f.shared, 'devbox-metrics', host + '.json');
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file, JSON.stringify({ at: Date.now() / 1000 - 61, cores: 8, load5: 0, memAvailableGiB: 24 }));
  ok(await run(f));
  const first = f.events().map(event => event.op);
  assert.equal(first.filter(op => op === 'metrics').length, 2);
  assert.ok(first.indexOf('metrics') < first.indexOf('acquire-call'));
  assert.ok(first.lastIndexOf('metrics') > first.indexOf('group-gone'));
  const sample = JSON.parse(fs.readFileSync(file));
  assert.deepEqual({ ...sample, at: 0 }, { at: 0, cores: 8, load5: 2.5, memAvailableGiB: 24, freeGiB: 100,
    io_some_avg10: 12.34, io_some_avg60: 23.45, io_full_avg10: 4.56 });
  const ioState = path.join(f.shared, 'devbox-metrics', host + '.io-state.json');
  fs.writeFileSync(ioState, JSON.stringify({ closed: true }));
  assert.ok(Date.now() / 1000 - sample.at < 60);
  ok(await run(f));
  assert.deepEqual(JSON.parse(fs.readFileSync(ioState)), { closed: true }, 'sample refresh preserves separate hysteresis state');
  assert.equal(f.events().filter(event => event.op === 'metrics').length, 3, 'fresh sample only refreshes after the next run');
  setGate(f, 0);
  ok(await run(f));
  assert.equal(f.events().filter(event => event.op === 'metrics').length, 3);
  returned(f);

  const unavailable = fixture({ metricsUnavailable: true, diskFailHost: host });
  setGate(unavailable, 1);
  const result = await run(unavailable); ok(result);
  assert.equal(result.summary.shards[0].attempts[0].exit, 72);
  assert.equal(result.summary.shards[0].host, '192.0.2.2');
  assert.ok(!unavailable.events().some(event => event.op === 'run' && event.host === host && event.slot === 'devbox-cn-1'));
  returned(unavailable);
  const reuse = fixture({ diskCosts: true });
  const cold = await run(reuse); ok(cold);
  assert.deepEqual(cold.summary.shards[0].attempts[0].diskCosts, {});
  const warm = await run(reuse); ok(warm);
  assert.equal(warm.summary.shards[0].attempts[0].diskCosts['devbox-cn-1'], 0);
  assert.ok(reuse.events().some(event => event.op === 'acquire-call' && event.args.includes('--disk-gib-file')));
  returned(reuse);
  console.log('PASS devbox metrics refresh, fresh-cache reuse, kill switch and disk guard on fallback');
}

async function placementScenarios() {
  const f = fixture();
  f.env.RES_COMMAND = fileURLToPath(new URL('../res/res', import.meta.url));
  fs.writeFileSync(path.join(f.shared, 'machine.conf'), 'DEVBOX_SOFT_EXCLUDE_MINUTES=0.001\n');
  const held = path.join(f.shared, 'locks', 'devbox-cn-1.d');
  fs.mkdirSync(held);
  fs.writeFileSync(path.join(held, 'info'), 'by\tforeign-fixture\npid\t1\n');
  const result = await run(f, ['--exclude-host', '192.0.2.2'], 'exit 9');
  assert.equal(result.code, 9, result.stdout + result.stderr);
  const shard = result.summary.shards[0];
  assert.deepEqual(shard.softExclusionsDropped.hosts, ['192.0.2.2']);
  assert.equal(shard.host, '192.0.2.2');
  assert.match(result.stdout, /rerun with --exclude-reason/i);
  assert.match(shard.attempts[0].error, /dropped automatically/);
  const hard = await run(f, ['--timeout', '0.05', '--queue-timeout', '0.05', '--exclude-host', '192.0.2.2', '--exclude-reason', 'fixture binding']);
  assert.equal(hard.code, 125);
  assert.equal(hard.summary.shards[0].softExclusionsDropped, undefined);
  assert.ok(f.events().every(event => event.op !== 'run' || event.host === '192.0.2.2'));
  assert.deepEqual(fs.readdirSync(path.join(f.shared, 'locks')), ['devbox-cn-1.d']);
  console.log('PASS runner soft-exclusion summary and failure guidance, hard filter, and foreign hold preservation');
}

async function sshDropScenarios() {
  const unit = 'apps/app-ui/e2e/units/exports-b--en.json';
  const runtimeResources = { mode: 'cgroup', cpuWeight: 175, cpuMax: 'max 100000', ancestorCpuQuotas: [],
    memoryMaxBytes: 2 ** 30, memorySwapMaxBytes: 0 };
  const normal = fixture({ runtimeResources });
  const finished = await run(normal);
  assert.equal(finished.code, 0, finished.stderr);
  assert.deepEqual(finished.summary.shards[0].attempts[0].runtimeResources, runtimeResources);
  returned(normal);

  const measured = fixture({ observedUsage: { cores: 2.5, rssBytes: 2**29 } });
  const large = ['--cores', '50.75', '--mem-gib', '8'];
  for (const expected of [['50.75', '8'], ['2.500000', '0.500000']]) {
    const result = await run(measured, large, 'true');
    assert.equal(result.code, 0, result.stderr);
    const args = measured.events().filter(e => e.op === 'acquire-call').at(-1).args;
    assert.deepEqual(['--cores', '--mem-gib'].map(flag => args[args.indexOf(flag) + 1]), expected);
    returned(measured);
  }

  const gone = fixture({ postStartFailure: true, reconnectRetries: true, recordedUnit: unit, runtimeResources });
  fs.mkdirSync(path.dirname(path.join(gone.repo, unit)), { recursive: true });
  fs.writeFileSync(path.join(gone.repo, unit), '{"fixture":true}\n');
  git(gone.repo, 'add', '.'); git(gone.repo, 'commit', '-qm', 'unit receipt fixture');
  const units = path.join(gone.dir, 'units.txt'); fs.writeFileSync(units, unit + '\n');
  const completed = await run(gone, ['--units-file', units]);
  assert.equal(completed.code, 0);
  assert.equal(completed.summary.shards[0].sshDropRecovered, true);
  assert.equal(completed.summary.shards[0].attempts[0].sshExit, 255);
  assert.deepEqual(completed.summary.shards[0].attempts[0].unitTimings,
    [{ unit, exit: 0, durationSec: 349.366333442 }]);
  assert.match(completed.stdout, /remaining output tail/);
  assert.match(completed.stdout, /SSH drop recovered: recorded remote exit=0/);
  assert.equal(completed.summary.shards[0].attempts[0].sshRecovery, 'group-gone');
  assert.deepEqual(completed.summary.shards[0].attempts[0].runtimeResources, runtimeResources);
  assert.equal(gone.events().filter(e => e.op === 'run').length, 1);
  assert.equal(gone.events().filter(e => e.op === 'reconnect').length, 2);
  assert.ok(!gone.events().some(e => e.op === 'cleanup'));
  returned(gone);

  for (const privateTail of [true, 'split']) {
    const privateDrop = fixture({ postStartFailure: true, privateTail });
    const privateRecovered = await run(privateDrop);
    assert.equal(privateRecovered.code, 0);
    assert.doesNotMatch(privateRecovered.stdout, /FAKE_PRIVATE_TAIL_ONLY/);
    assert.equal((privateRecovered.stdout.match(/\[MASKED PRIVATE KEY BLOCK\]/g) || []).length, 1);
    returned(privateDrop);
  }

  const failed = fixture({ postStartFailure: true, remoteExit: 3 });
  const failure = await run(failed, ['--artifact', 'source.txt']);
  assert.equal(failure.code, 3);
  assert.equal(failure.summary.shards[0].sshDropRecovered, true);
  assert.ok(failed.events().some(e => e.op === 'artifacts'));
  returned(failed);

  const finishing = fixture({ postStartFailure: true, completeOnReconnect: true });
  const reattached = await run(finishing);
  assert.equal(reattached.code, 0);
  assert.equal(reattached.summary.shards[0].sshDropRecovered, true);
  returned(finishing);

  const unreadable = fixture({ postStartFailure: true, unreadableResult: true });
  const unconfirmed = await run(unreadable);
  assert.equal(unconfirmed.code, 255);
  assert.equal(unconfirmed.summary.shards[0].reason, 'ssh-drop-unconfirmed');
  assert.equal(unconfirmed.summary.shards[0].sshDropRecovered, undefined);
  assert.equal(unreadable.events().filter(e => e.op === 'result').length, 3);
  returned(unreadable);

  const container = fixture({ postStartFailure: true, containers: { containers: 0, removedContainers: [{ name: 'mine' }] } });
  const swept = await run(container); assert.equal(swept.code, 0, swept.stderr);
  assert.deepEqual(swept.summary.shards[0].attempts[0].containerCleanup.removedContainers, [{ name: 'mine' }]);
  const order = container.events().map(e => e.op);
  assert.ok(order.includes('cleanup') && order.indexOf('cleanup') < order.indexOf('return'), 'a leftover container is removed before the slot is returned');
  returned(container);
  const silent = fixture({ postStartFailure: true, containers: { containers: null, containerError: 'Docker did not answer in time' } });
  const blocked = await run(silent);
  assert.equal(blocked.summary.shards[0].attempts[0].cleanupUnconfirmed, true); assert.ok(!silent.events().some(e => e.op === 'return'));
  assert.match(blocked.stdout, /containers unconfirmed: Docker did not answer in time; retaining devbox-cn-/); assert.match(blocked.stderr, /^KEPT LEASE: /m);

  const live = fixture({ postStartFailure: true, remoteRunning: true });
  const held = await run(live);
  assert.equal(held.code, 255);
  const attempt = held.summary.shards[0].attempts[0];
  assert.equal(attempt.remoteJobStillRunning, true);
  assert.match(held.stdout, /remote job still running/);
  assert.ok(held.stdout.includes(attempt.stopCommand));
  assert.ok(!live.events().some(e => e.op === 'cleanup' || e.op === 'return'));
  const stop = spawnSync('/bin/sh', ['-c', attempt.stopCommand], { env: live.env, encoding: 'utf8' });
  assert.equal(stop.status, 0, stop.stdout + stop.stderr);
  assert.match(stop.stdout, /confirmed remote cleanup and returned/);
  returned(live);
  console.log('PASS SSH drop recovers recorded success/failure and output/artifacts, retries unreadable status, and retains live jobs until explicit stop');
}

async function budgetScenarios() {
  const f = fixture();
  const args = ['--project','fixture','--task','budget','--repo',f.repo,'--timeout','30'];
  const opts = parseArgs([...args,'--','true']);
  assert.equal(opts.queueTimeout,30);
  assert.equal(parseArgs([...args,'--timeout','5','--','true']).queueTimeout,30);
  assert.equal(parseArgs([...args,'--timeout','90','--','true']).queueTimeout,90);
  for (const value of ['0','121','NaN']) assert.throws(() => parseArgs([...args,'--queue-timeout',value,'--','true']));
  assert.equal(parseArgs([...args, '--queue-timeout', 'auto', '--', 'true']).autoQueueTimeout, true);
  const automatic = fixture();
  const automaticRun = await run(automatic, ['--queue-timeout', 'auto'], 'true');
  ok(automaticRun); returned(automatic);
  assert.equal(automaticRun.summary.queueTimeoutMin, 20);
  assert.match(automaticRun.stdout, /Preparation budget: --queue-timeout 20 min/);
  assert.equal(automaticRun.summary.preparationBudget.preparationSec, 300);
  let clock=0, timer, cancelled;
  const budgets=runBudgets(opts,code=>{cancelled=code;},()=>clock,(fn,ms)=>{timer={fn,ms};return timer;},()=>{timer=undefined;});
  assert.equal(budgets.queue(),1800000);
  // W448 BC-167, run 63612849-b389-4b14-8524-c4d460ccdeca: exact evidence.
  clock += 1565.58203975*1000;
  clock += 142.92348416700005*1000;
  assert.ok(Math.abs(budgets.remaining()/1000-91.494476083)<.001);
  assert.equal(budgets.command(),true);
  assert.equal(timer.ms,1815000,'full 30-minute command plus receipt grace after 26.1-minute admission and 2.4-minute transfer');
  clock += 95.70279241700005*1000;
  assert.equal(cancelled,undefined,'old remaining budget does not cancel the command');
  budgets.finish();
  budgets.queue(); assert.ok(timer.ms<92000,'retry queue/preparation remains cumulative');
  timer.fn(); assert.equal(cancelled,125);
  assert.equal(commandOutcome(125,budgets.expiredBudget).outcome,'queue-transfer-timeout');
  const watchdog=runBudgets(opts,code=>{cancelled=code;},()=>clock,(fn,ms)=>{timer={fn,ms};return timer;},()=>{});
  watchdog.queue(); watchdog.command(); timer.fn(); assert.equal(cancelled,124); watchdog.finish();
  assert.equal(commandOutcome(143,watchdog.expiredBudget).outcome,'command-timeout');
  assert.equal(commandOutcome(0).outcome,'success');
  assert.equal(commandOutcome(7).outcome,'command-failed');
  assert.equal(commandOutcome(125).outcome,'command-failed','a recorded command exit 125 is distinct from preparation expiry');
  assert.equal(commandOutcome(143).outcome,'cancelled');
  const gc = runBudgets({ queueTimeout: 5, timeout: 10 }, () => assert.fail('GC used the queue watchdog'),
    () => clock, (fn, ms) => { timer = { fn, ms }; return timer; }, () => { timer = undefined; });
  gc.queue(); clock += 290000;
  assert.equal(gc.pauseQueue(), true); assert.equal(timer, undefined);
  clock += 180000;
  assert.equal(gc.remaining(), 10000);
  assert.equal(gc.queue(), clock + 10000); assert.equal(timer.ms, 10000);
  clock += 9000;
  assert.equal(gc.command(), true); assert.equal(timer.ms, 615000);
  gc.finish();
  const scaled=fixture({admissionDelay:5219,transferDelay:476});
  const completed=await run(scaled,['--timeout','0.1','--queue-timeout','0.5'],'sleep 1.5; echo command-finished');
  ok(completed); returned(scaled);
  const a=completed.summary.shards[0].attempts[0];
  assert.equal(a.commandBudgetSec,6); assert.equal(a.outcome,'success');
  assert.ok(a.phaseTimings.seconds.slotWaitAdmission>=5.219);
  assert.ok(a.phaseTimings.seconds.sourceTransferIn>=.476);
  assert.ok(a.phaseTimings.seconds.remoteCommand>=1.5);
  assert.ok(a.durationSec>6,'work runs after the old combined deadline');
  const recovered=fixture({postStartFailure:true,remoteExit:124,badArtifact:true});
  const expired=await run(recovered,['--artifact','missing.txt']);
  assert.equal(expired.code,124); assert.equal(expired.summary.outcome,'command-timeout');
  assert.equal(expired.summary.shards[0].attempts[0].commandExit,124);
  assert.match(expired.stdout,/recorded remote exit=124/);
  assert.match(expired.stdout,/artifact fetch failed \(66\); command timed out \(--timeout command budget\)/);
  assert.ok(!expired.stdout.includes('command succeeded')); returned(recovered);
  const timed=fixture();
  const deadline=await run(timed,['--timeout','0.035'],'sleep 60');
  assert.equal(deadline.code,124); assert.equal(deadline.summary.outcome,'command-timeout'); returned(timed);
  const queued=fixture();
  for (const slot of ['devbox-cn-1','devbox-cn-2']) {
    const lock=path.join(queued.shared,'locks',slot+'.d'); fs.mkdirSync(lock);
    fs.writeFileSync(path.join(lock,'info'),'by\tforeign\npid\t1\n');
  }
  const noAdmission=await run(queued,['--queue-timeout','0.04','--timeout','1']);
  assert.equal(noAdmission.code,125); assert.equal(noAdmission.summary.outcome,'queue-transfer-timeout');
  assert.match(noAdmission.stdout,/queue\/transfer limit reached; command did not get its budget/);
  assert.ok(!queued.events().some(e=>e.op==='run'));
  assert.equal(fs.readdirSync(path.join(queued.shared,'locks')).length,2,'foreign holds preserved');
  const transfer=fixture({transferDelay:10000});
  const noTransfer=await run(transfer,['--queue-timeout','0.1','--timeout','1']);
  assert.equal(noTransfer.code,125); assert.equal(noTransfer.summary.outcome,'queue-transfer-timeout');
  assert.ok(!transfer.events().some(e=>e.op==='run')); returned(transfer);
  console.log('PASS BC-167 exact timing shape, independent command budget, cumulative preparation limit, queue/upload expiry and recovered-124 artifact outcome');
}

function keptLines(stderr) {
  return [...stderr.matchAll(/^KEPT LEASE: lease=(\S+) host=(\S+) slot=(\S+) remote cleanup unconfirmed; finish with: (.+)$/gm)]
    .map(([,lease,host,slot,command])=>({lease,host,slot,command}));
}

async function stopCleanupScenarios() {
  const started=events=>events.some(e=>e.op==='group');
  const cleanups=f=>f.events().filter(e=>e.op==='cleanup').length;
  // A signalled ssh client exits 255. The remote job must still be cancelled.
  const signalled=async cleanupFailures=>{
    const f=fixture({cancelledSshDrops:true,cleanupFailures}), begun=Date.now();
    const stopped=await run(f,[],'sleep 300',started);
    assert.ok(Date.now()-begun<120000,'cleanup ends the job; it does not run out');
    assert.equal(stopped.code,143,stopped.stdout+stopped.stderr); returned(f);
    assert.equal(cleanups(f),cleanupFailures+1);
    assert.ok(!f.events().some(e=>e.op==='reconnect'),'our own signal is not an SSH drop');
    assert.equal(stopped.summary.keptLeases,undefined); assert.deepEqual(keptLines(stopped.stderr),[]);
    for (const e of f.events().filter(e=>e.op==='group')) assert.throws(()=>process.kill(-e.pid,0),/ESRCH/);
  };
  // Signal and command timeout: bounded retries, exit 76, held lease, usable command.
  const unconfirmed=async (timeout,stopExit)=>{
    const f=fixture({badCleanup:true});
    const held=await run(f,timeout?['--timeout',timeout]:[],'sleep 60',timeout?undefined:started);
    assert.equal(held.code,76,held.stdout+held.stderr); assert.equal(held.summary.exit,76); assert.equal(held.summary.stopExit,stopExit);
    assert.equal(cleanups(f),4); assert.ok(!f.events().some(e=>e.op==='return'));
    const [line,...more]=keptLines(held.stderr), take=f.events().find(e=>e.op==='take');
    assert.deepEqual(more,[]);
    assert.deepEqual([line.lease,line.slot],[take.by,take.slot]); assert.equal(line.host,held.summary.shards[0].host);
    fs.writeFileSync(path.join(f.dir,'config.json'),JSON.stringify({...f.config,badCleanup:false}));
    const finish=spawnSync('/bin/sh',['-c',line.command],{env:f.env,encoding:'utf8',timeout:60000});
    assert.equal(finish.status,0,finish.stdout+finish.stderr); returned(f);
  };
  // The runner's own records let a later stop account for every returned attempt.
  const accounted=async ()=>{
    const f=fixture(), failed=await run(f,['--rerun-on-fail'],'exit 9'); assert.equal(failed.code,9); returned(f);
    const runs=f.events().filter(e=>e.op==='run').map(e=>e.control); assert.equal(runs.length,2);
    const stop=id=>spawnSync(process.execPath,[script,'stop','--out',id.out,'--run-id',JSON.parse(fs.readFileSync(path.join(id.out,'run.json'))).runId],{env:f.env,encoding:'utf8',timeout:60000});
    const after=stop(failed); assert.equal(after.status,0,after.stdout+after.stderr);
    const receipt=JSON.parse(fs.readFileSync(path.join(failed.out,'stop-result.json')));
    assert.deepEqual(receipt.results.map(r=>[r.attempt,r.control,r.status]),runs.map((control,i)=>[i+1,control,'confirmed-gone']));
    const refused=fixture({noHelp:true}), none=await run(refused); assert.equal(none.code,2);
    const empty=stop(none); assert.equal(empty.status,0,empty.stdout+empty.stderr); assert.match(empty.stdout,/^nothing launched: /m);
  };
  await Promise.all([signalled(0),signalled(2),unconfirmed(undefined,143),unconfirmed('0.035',124),accounted()]);
  console.log('PASS signal and timeout stops cancel the remote group, retry cleanup, and exit 76 naming each kept lease');
}

async function stopShardScenarios() {
  const rotated=fixture();
  rotated.env.RES_COMMAND=fileURLToPath(new URL('../res/res',import.meta.url));
  const asset=await fingerprint(path.join(rotated.repo,'source.txt'));
  const rebuilt=await run(rotated,['--input',`name=asset,hash=${asset.hash},rebuildable=yes,cost=1s,size=0.01,seed=cmd:printf 'first\\n' > "$DEVBOX_INPUT_PATH"`],
    'sleep 60', events=>events.filter(e=>e.op==='group').length===2, (_,out)=>{
      const active=JSON.parse(fs.readFileSync(path.join(out,'active-1.json')));
      const commands=rotated.events().filter(e=>e.op==='run');
      assert.notEqual(commands[0].control,commands[1].control);
      assert.equal(active.retainedRun.control,commands[1].control,'active receipt follows seed supervisor rotation');
      const held=JSON.parse(fs.readFileSync(path.join(rotated.shared,'devbox-run-holds',active.slot+'.json')));
      assert.equal(held.control,commands[1].control);
      const stopped=spawnSync(process.execPath,[script,'stop','--out',out,'--run-id',active.runId],{env:rotated.env,encoding:'utf8'});
      assert.equal(stopped.status,0,stopped.stdout+stopped.stderr);
    });
  assert.equal(rebuilt.code,143); returned(rotated);

  for (const blocked of [false,true]) {
    const f=fixture({postStartFailure:true,remoteRunning:true});
    const held=await run(f,['--shards','2']); assert.equal(held.code,255);
    const attempts=held.summary.shards.map(s=>s.attempts[0]);
    const dead=attempts[1];
    // Recover an older ordinary cleanup-pending shard with no retained receipt.
    delete held.summary.shards[1].attempts[0].retainedRun;
    fs.writeFileSync(path.join(held.out,'summary.json'),JSON.stringify(held.summary));
    fs.unlinkSync(path.join(held.out,'active-2.json')); fs.unlinkSync(path.join(held.out,'retained-2.json'));
    const lock=path.join(f.shared,'locks',dead.slot+'.d','info');
    fs.writeFileSync(lock,fs.readFileSync(lock,'utf8').replace(/^pid\t.*$/m,'pid\t2147483647'));
    const holdFile=path.join(f.shared,'devbox-run-holds',dead.slot+'.json');
    const hold=JSON.parse(fs.readFileSync(holdFile)); hold.holder.pid='2147483647'; fs.writeFileSync(holdFile,JSON.stringify(hold));
    if (!blocked) fs.unlinkSync(path.join(f.shared,'devbox-run-holds',attempts[0].slot+'.json'));
    if (blocked) fs.writeFileSync(path.join(f.dir,'config.json'),JSON.stringify({...f.config,stopFailureHost:attempts[0].host}));
    const before=f.events().length;
    const stop=spawnSync(process.execPath,[script,'stop','--out',held.out,'--run-id',held.summary.runId],{env:f.env,encoding:'utf8',timeout:60000});
    assert.equal(stop.status,blocked?76:0,stop.stdout+stop.stderr);
    const events=f.events().slice(before);
    assert.equal(events.filter(e=>e.op==='cleanup').length,blocked?5:2,'every shard reached, including dead local holder; only the blocked one is retried');
    const receipt=JSON.parse(fs.readFileSync(path.join(held.out,'stop-result.json')));
    assert.match(stop.stdout,new RegExp('stopId='+receipt.stopId));
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(held.out,`stop-${receipt.stopId}.json`))),receipt);
    assert.equal(receipt.results.length,2);
    assert.equal(receipt.results.filter(r=>r.returned).length,blocked?1:2);
    if (blocked) {
      assert.match(stop.stderr,new RegExp('host='+attempts[0].host+' pgid=12345 processes=3'));
      assert.deepEqual(keptLines(stop.stderr).map(({command,...item})=>item),receipt.kept);
      assert.deepEqual(receipt.kept,[{lease:attempts[0].retainedRun.by,host:attempts[0].host,slot:attempts[0].slot}]);
      assert.ok(fs.existsSync(path.join(f.shared,'locks',attempts[0].slot+'.d')),'unconfirmed lease stays held');
      assert.ok(fs.existsSync(path.join(f.shared,'devbox-cleanup-pending',attempts[0].slot+'.json')));
      assert.ok(!fs.existsSync(path.join(f.shared,'devbox-cleanup-pending',dead.slot+'.json')));
      fs.writeFileSync(path.join(f.dir,'config.json'),JSON.stringify(f.config));
      const retry=spawnSync(process.execPath,[script,'stop','--out',held.out,'--run-id',held.summary.runId],{env:f.env,encoding:'utf8'});
      assert.equal(retry.status,0,retry.stdout+retry.stderr);
    }
    returned(f);
    assert.deepEqual(fs.readdirSync(path.join(f.shared,'devbox-cleanup-pending')),[]);
  }
  console.log('PASS two-shard stop recovers dead-holder cleanup-pending receipts, continues after one failure, confirms zero before return and preserves unresolved markers');
}

async function affinityScopeScenarios() {
  const f = fixture({ warmFamily: true });
  ok(await run(f, ['--affinity', 'shared-caller-name'])); returned(f);
  const firstAcquire = f.events().find(e => e.op === 'acquire-call');
  assert.ok(firstAcquire.args.includes('--warm-family'));
  fs.unlinkSync(path.join(workspace(f), '.devbox-run.json'));
  let before = f.events().length;
  ok(await run(f, ['--affinity', 'shared-caller-name'])); returned(f);
  const invalidated = f.events().slice(before).find(e => e.op === 'acquire-call');
  assert.ok(!invalidated.args.includes('--prefer-host'), 'missing receipt cannot retain runner affinity');
  assert.deepEqual(invalidated.warmMarkers, [false], 'invalidate before the controller reads its own warm cache');
  before = f.events().length;
  ok(await run(f, ['--affinity', 'shared-caller-name', '--project', 'other-project'])); returned(f);
  assert.ok(f.events().slice(before).filter(e => e.op === 'acquire-call').every(e => !e.args.includes('--prefer-host')),
    'a caller key cannot carry affinity across project identities');
  git(f.repo, 'checkout', '-qb', 'different-ref');
  before = f.events().length;
  ok(await run(f, ['--affinity', 'shared-caller-name'])); returned(f);
  assert.ok(f.events().slice(before).filter(e => e.op === 'acquire-call').every(e => !e.args.includes('--prefer-host')),
    'a caller key cannot carry affinity across ref families');
  const entries = Object.entries(JSON.parse(fs.readFileSync(path.join(f.shared, 'devbox-affinity.json'))));
  assert.equal(entries.length, 3);
  assert.ok(entries.every(([key, value]) => key.startsWith('id-') && value.repository && value.refFamily && value.verifiedWorkspace));
  const finalAcquire = f.events().filter(e => e.op === 'acquire-call').at(-1);
  assert.equal(finalAcquire.args[finalAcquire.args.indexOf('--warm-family') + 1], entries.at(-1)[1].refFamily);
  console.log('PASS affinity keys are project/repository/ref scoped and remembered worktrees are receipt verified');
}

async function inputRootAliasScenario() {
  for (const registerAlias of [true, false]) {
    const f = fixture({ dynamic: true, canonical: true });
    const host = '192.0.2.1', excluded = '192.0.2.2';
    const root = path.join(f.dir, 'srv', 'devbox-run');
    const alias = path.join(f.dir, 'home', 'devbox-run');
    const excludedRoot = path.join(f.dir, 'excluded', 'devbox-run');
    const source = path.join(f.repo, 'source.txt');
    const { hash, bytes } = await fingerprint(source);
    const asset = path.join('inputs', '.archive-cache', hash), name = 'web-regression-tooling';
    const key = inputKey({ name, hash });
    fs.mkdirSync(path.dirname(path.join(root, asset)), { recursive: true });
    fs.copyFileSync(source, path.join(root, asset));
    fs.symlinkSync(root, alias);
    fs.mkdirSync(path.join(f.shared, 'devbox-metrics'));
    for (const box of [host, excluded]) fs.writeFileSync(path.join(f.shared, 'devbox-metrics', box + '.json'),
      JSON.stringify({ at: Date.now() / 1000, cores: 8, load5: 1, memAvailableGiB: 24, freeGiB: 100 }));
    const file = indexFile(f.shared, host);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ version: 1, inputs: { [key]: {
      path: path.join(registerAlias ? root : alias, asset), bytes, verifiedAt: Date.now() / 1000,
    } } }));
    const registry = path.join(f.shared, 'resources.tsv');
    const flags = ['--pool', 'devbox-cn-light', '--exclude-host', excluded, '--exclude-reason', 'fixture maintenance',
      '--input', `name=${name},hash=${hash},rebuildable=yes,cost=1s,size=0.01,seed=${source}`];
    const register = registered => fs.writeFileSync(registry,
      `devbox-host-first\tremote\topen\t-\talice@${host} caps=node root=${registered}\n` +
      `devbox-host-second\tremote\topen\t-\tbob@${excluded} caps=node root=${excludedRoot}\n`);
    const roots = registerAlias ? [alias, root] : [root, alias];
    const command = `node -e 'const fs=require("fs");const p=JSON.parse(fs.readFileSync(process.env.DEVBOX_INPUTS_FILE))[${JSON.stringify(name)}];if(fs.readFileSync(p,"utf8")!=="first\\n")process.exit(9)'`;
    const argsFor = registered => registered === alias
      ? [...flags.slice(0, -1), `name=${name},hash=${hash},rebuildable=no,cost=0s,size=0.01`]
      : flags;
    register(roots[0]);
    const initial = await run(f, argsFor(roots[0]), command); ok(initial);
    const timingsDir = path.join(f.shared, 'timings');
    const timingsFile = path.join(timingsDir, fs.readdirSync(timingsDir)[0]);
    const timings = JSON.parse(fs.readFileSync(timingsFile));
    // Nightly has timing history but does not declare --warm-cost.
    const commandTimings = Object.values(timings.commands);
    assert.equal(commandTimings.length, 1);
    commandTimings[0].placement = { cold: [500], warm: [10], inputs: {} };
    fs.writeFileSync(timingsFile, JSON.stringify(timings));
    const previous = JSON.parse(fs.readFileSync(file));
    const warmKey = Object.keys(previous.inputs).find(key => key.startsWith('warm.'));
    assert.ok(previous.inputs[warmKey].path.startsWith(roots[0] + '/wt/'));
    if (registerAlias) previous.inputs[warmKey].verifiedAt -= 3600;
    fs.writeFileSync(file, JSON.stringify(previous));

    const registered = roots[1];
    register(registered);
    const switched = await run(f, argsFor(registered), command); ok(switched);
    const attempt = switched.summary.shards[0].attempts[0];
    assert.equal(attempt.inputPlan.slots[attempt.slot].warm, true, 'old warm receipt is reverified under the registered root');
    const updated = JSON.parse(fs.readFileSync(file));
    assert.equal(updated.inputs[key].path, path.join(registered, asset), 'refresh a fresh archive index on root change');
    const ws = f.events().filter(event => event.op === 'run').at(-1).workspace;
    assert.equal(updated.inputs[warmKey].path, ws);
    assert.ok(ws.startsWith(registered + '/wt/'));
    const receipt = JSON.parse(fs.readFileSync(path.join(ws, '.devbox-run.json')));
    assert.ok(receipt.repository.startsWith(registered + '/repos/'), 'rewrite old alias receipt after checking the owned gitdir');

    // An off-root warm receipt without a current workspace is not a hard input requirement.
    updated.inputs[warmKey].path = previous.inputs[warmKey].path;
    fs.writeFileSync(file, JSON.stringify(updated));
    fs.unlinkSync(path.join(ws, '.devbox-run.json'));
    const cold = await run(f, argsFor(registered), command); ok(cold);
    const coldAttempt = cold.summary.shards[0].attempts[0];
    assert.ok(coldAttempt.inputPlan.slots[coldAttempt.slot].missing.includes(warmKey.split('+')[0]));
    assert.ok(f.events().some(event => event.op === 'inputs' && event.host === host));
    assert.ok(f.events().every(event => event.host !== excluded), 'do not probe an excluded host');
    assert.ok(!f.events().some(event => event.op === 'seed'), 'reuse the original bytes without seeding');
    returned(f);
  }
  console.log('PASS stale input index across registered root and symlink, and no probes on the excluded host');
}

async function inputScenarios() {
  const f=fixture(); f.env.RES_COMMAND=fileURLToPath(new URL('../res/res',import.meta.url));
  const actual=await fingerprint(path.join(f.repo,'source.txt'));
  const input=`name=asset,hash=${actual.hash},rebuildable=yes,cost=2s,size=0.01,seed=source.txt`;
  const command=`node -e 'const fs=require("fs");const paths=JSON.parse(fs.readFileSync(process.env.DEVBOX_INPUTS_FILE));if(fs.readFileSync(paths.asset,"utf8")!=="first\\n")process.exit(9)'`;
  const first=await run(f,['--input',input],command);ok(first);returned(f);
  const receipt=first.summary.shards[0].attempts[0];
  assert.equal(receipt.seeds.length,1);assert.ok(receipt.placementDecisions.length);
  const transfer=receipt.seedTransfers[0];
  assert.equal(transfer.exit,0);assert.equal(transfer.receiver.phase,'complete');
  assert.ok(transfer.archiveBytes>actual.bytes);assert.equal(transfer.streamedBytes,transfer.archiveBytes);
  assert.ok(transfer.receiver.bytesReceived>=actual.bytes);assert.ok(transfer.averageMBps>0);
  assert.ok(transfer.receiver.verifySec>0);assert.ok(transfer.receiver.extractSec>0);
  const stalled=fixture({seedStall:true});
  stalled.env.RES_COMMAND=f.env.RES_COMMAND;
  // Prepare this fixture's source/cache before spending the three-second
  // queue budget on the stalled seed. Cold source setup can consume that
  // entire budget on a loaded host without reaching the receiver at all.
  ok(await run(stalled)); returned(stalled);
  fs.unlinkSync(path.join(stalled.dir,'events.jsonl'));
  const failed=await run(stalled,['--input',input,'--queue-timeout','0.05']);returned(stalled);
  assert.equal(failed.code,125,failed.stdout+failed.stderr);assert.equal(failed.summary.expiredBudget,'queue-transfer');
  const failedAttempt=failed.summary.shards[0].attempts[0];
  assert.equal(failedAttempt.seedTransfers[0].receiver.phase,'receive-extract');
  assert.equal(failedAttempt.seedTransfers[0].receiver.bytesReceived,0);
  assert.ok(failedAttempt.seedTransfers[0].timeoutSec<=3);
  assert.equal(stalled.events().filter(event=>event.op==='run').length,0,'seed progress does not extend the queue budget or launch the command');
  assert.match(failed.stdout,/input seed transfer.*streamedBytes/);
  const file=indexFile(f.shared,first.summary.shards[0].host);
  assert.ok(JSON.parse(fs.readFileSync(file)).inputs['asset+'+actual.hash]);
  const legacyIndex=JSON.parse(fs.readFileSync(file));
  for(const key of Object.keys(legacyIndex.inputs))if(key.startsWith('warm.'))delete legacyIndex.inputs[key];
  fs.writeFileSync(file,JSON.stringify(legacyIndex));
  const legacyMetaFile=path.join(workspace(f),'.devbox-run.json');const legacyMeta=JSON.parse(fs.readFileSync(legacyMetaFile));delete legacyMeta.affinity;fs.writeFileSync(legacyMetaFile,JSON.stringify(legacyMeta));
  const migrated=await run(f,['--input',input,'--warm-cost','27m'],command);ok(migrated);returned(f);
  assert.ok(!migrated.summary.shards[0].attempts[0].inputPlan.slots[migrated.summary.shards[0].slot].missing.some(name=>name.startsWith('warm.')),'legacy warm cache is verified before scoring');
  const beforeReady=f.events().filter(event=>event.op==='inputs-ready').length;
  const beforeMap=f.events().filter(event=>event.op==='input-map').length;
  const second=await run(f,['--input',input],command);ok(second);assert.equal(second.summary.shards[0].attempts[0].seeds.length,0);returned(f);
  assert.equal(f.events().filter(event=>event.op==='inputs-ready').length-beforeReady,1);
  assert.equal(f.events().filter(event=>event.op==='input-map').length,beforeMap,'unchanged inputs need no separate map/disk invocation');
  assert.ok(second.summary.shards[0].attempts[0].phaseTimings.substeps.inputPreparation['ssh.inputs-ready']>0);
  assert.equal(second.summary.shards[0].attempts[0].phaseTimings.substeps.inputPreparation['ssh.inspect'],undefined);
  const pinned=await run(f,['--input',`name=asset,hash=${actual.hash},rebuildable=no,cost=0s,size=0.01`],command);ok(pinned);assert.equal(pinned.summary.shards[0].host,first.summary.shards[0].host);returned(f);
  const aliasIndex=JSON.parse(fs.readFileSync(file));aliasIndex.inputs['alias+'+actual.hash]={...aliasIndex.inputs['asset+'+actual.hash]};fs.writeFileSync(file,JSON.stringify(aliasIndex));
  const alias=await run(f,['--input',`name=alias,hash=${actual.hash},rebuildable=no,cost=0s,size=0.01`],command.replace('paths.asset','paths.alias'));ok(alias);returned(f);
  assert.equal(alias.summary.shards[0].attempts[0].inputPaths.alias,receipt.inputPaths.asset,'registered paths are passed to the command');
  fs.unlinkSync(receipt.inputPaths.asset);
  const index=JSON.parse(fs.readFileSync(file));index.inputs['asset+'+actual.hash].verifiedAt-=301;fs.writeFileSync(file,JSON.stringify(index));
  const absent=await run(f,['--input',`name=asset,hash=${actual.hash},rebuildable=no,cost=0s,size=0.01`],command);
  assert.notEqual(absent.code,0);assert.match(absent.stdout,/missing non-rebuildable input asset/);returned(f);
  const refusal = absent.summary.shards[0].attempts[0].error;
  assert.match(refusal,/^no eligible host: missing non-rebuildable input asset;/);
  assert.match(refusal,/same hash, rebuildable=yes and seed=SOURCE.*devbox-run\.mjs prewarm/);
  assert.equal(refusal.match(/missing non-rebuildable input asset/g).length,1);
  const mismatch=fixture();mismatch.env.RES_COMMAND=f.env.RES_COMMAND;
  const wrong=await run(mismatch,['--input',`name=asset,hash=${'b'.repeat(64)},rebuildable=yes,cost=1s,size=0.01,seed=source.txt`]);
  assert.notEqual(wrong.code,0);assert.match(wrong.stderr,/seed hash\/size mismatch/);assert.equal(mismatch.events().length,0);
  const denied=fixture();fs.writeFileSync(path.join(denied.repo,'private.txt'),'password='+['fixture','credential'].join('-'));
  const deniedSeed=await run(denied,['--input',`name=asset,hash=${actual.hash},rebuildable=yes,cost=1s,size=0.01,seed=private.txt`]);
  assert.notEqual(deniedSeed.code,0);assert.match(deniedSeed.stderr,/credential gate refused seed contents for asset: "private\.txt" key=password count=1/);assert.doesNotMatch(deniedSeed.stderr,/fixture-credential/);assert.equal(denied.events().length,0);
  const directory=fixture();directory.env.RES_COMMAND=f.env.RES_COMMAND;
  const seedDir=path.join(directory.dir,'directory-seed');fs.mkdirSync(path.join(seedDir,'assets'),{recursive:true});
  fs.writeFileSync(path.join(seedDir,'assets/item.txt'),'sample');fs.writeFileSync(path.join(seedDir,'assets.json'),JSON.stringify({layout:'sample'}));
  const directoryHash=await fingerprint(seedDir);
  const directoryRun=await run(directory,['--input',`name=directory,hash=${directoryHash.hash},rebuildable=yes,cost=1s,size=0.01,seed=${seedDir}`]);ok(directoryRun);returned(directory);
  assert.equal(directoryRun.summary.shards[0].attempts[0].seeds.length,1,'directory hashes use identical full-path ordering on sender and receiver');
  const routed=fixture();routed.env.RES_COMMAND=f.env.RES_COMMAND;
  const routedRepo=path.join(routed.dir,'.trae/worktrees/source');fs.mkdirSync(path.dirname(routedRepo),{recursive:true});fs.renameSync(routed.repo,routedRepo);routed.repo=routedRepo;
  const routedSeed=await run(routed,['--input',`name=asset,hash=${actual.hash},rebuildable=yes,cost=1s,size=0.01,seed=source.txt`]);ok(routedSeed);returned(routed);
  const seedCommand=fixture();seedCommand.env.RES_COMMAND=f.env.RES_COMMAND;
  const badCommand=await run(seedCommand,['--input',`name=asset,hash=${actual.hash},rebuildable=yes,cost=1s,size=0.01,seed=cmd:printf wrong > "$DEVBOX_INPUT_PATH"`]);
  assert.notEqual(badCommand.code,0);assert.match(badCommand.stdout,/seed hash\/size mismatch/);returned(seedCommand);
  console.log('PASS input seed/hash/gate, verified index reuse, hard pin, stale verification and supervised hash mismatch');
  await seedPolicyScenarios();
}

async function archiveCacheScenarios() {
  const res=fileURLToPath(new URL('../res/res',import.meta.url));
  const make=options=>{const f=fixture(options);f.env.RES_COMMAND=res;return f;};
  const input=(name,logical,archive)=>`name=${name},hash=${logical},archiveHash=${archive},rebuildable=yes,cost=60s,size=0.01,seed=source.txt`;
  const f=make(), actual=await fingerprint(path.join(f.repo,'source.txt'));
  const first=await run(f,['--input',input('selfcheck','a'.repeat(64),actual.hash),'--queue-timeout','auto'],'true');ok(first);returned(f);
  const firstAttempt=first.summary.shards[0].attempts[0], cache=firstAttempt.seeds[0].path;
  assert.ok(cache.endsWith('/inputs/.archive-cache/'+actual.hash));
  const seeds=f.events().filter(event=>event.op==='seed').length;
  const second=await run(f,['--input',input('make','b'.repeat(64),actual.hash),'--prefer-host','192.0.2.2','--queue-timeout','auto'],'true');ok(second);returned(f);
  assert.equal(second.summary.shards[0].host,first.summary.shards[0].host,'cached archive beats a soft preference for a cold host');
  assert.equal(second.summary.shards[0].attempts[0].seeds.length,0);
  assert.equal(second.summary.shards[0].attempts[0].inputPaths.make,cache);
  assert.equal(f.events().filter(event=>event.op==='seed').length,seeds,'new gate/name/probe hash does not upload the stable archive again');
  const held=spawnSync(res,['take',first.summary.shards[0].slot,'--by','fixture-cache-holder','--project','fixture','--task','cache-wait','--for','fixture cache wait','--pid',String(process.pid)],{env:f.env,encoding:'utf8'});
  assert.equal(held.status,0,held.stderr);
  fs.appendFileSync(path.join(f.shared,'locks',first.summary.shards[0].slot+'.d','info'),'expected_sec\t1\n');
  let sawCachedWait=false;
  const release=setInterval(()=>{
    const queue=path.join(f.shared,'pool-waiters','devbox-cn');
    if(!fs.existsSync(queue))return;
    for(const file of fs.readdirSync(queue)) {
      let waiter;try{waiter=Object.fromEntries(fs.readFileSync(path.join(queue,file,'info'),'utf8').trim().split('\n').map(line=>line.split('\t')));}catch{continue;}
      if(waiter.warm_wait_slot===first.summary.shards[0].slot) {
        sawCachedWait=true;spawnSync(res,['return',first.summary.shards[0].slot,'--by','fixture-cache-holder'],{env:f.env,encoding:'utf8'});clearInterval(release);break;
      }
    }
  },25);
  const waited=await run(f,['--input',input('waited','d'.repeat(64),actual.hash),'--queue-timeout','0.2'],'true');clearInterval(release);ok(waited);returned(f);
  assert.equal(sawCachedWait,true,'cached-host wait is selected before its lease returns');
  assert.equal(waited.summary.shards[0].host,first.summary.shards[0].host,'wait for a cached host when it finishes sooner than a cold upload');
  assert.equal(waited.summary.shards[0].attempts[0].seeds.length,0);
  fs.chmodSync(cache,0o600);fs.writeFileSync(cache,'corrupt fixture');
  const repaired=await run(f,['--input',input('retry','c'.repeat(64),actual.hash),'--prefer-host','192.0.2.1'],'true');ok(repaired);returned(f);
  assert.equal(repaired.summary.shards[0].attempts[0].seeds.length,1,'presence without matching content hash is not a cache hit');
  assert.equal(fs.readFileSync(cache,'utf8'),'first\n');
  assert.equal(fs.statSync(cache).mode&0o777,0o444,'published cache is read-only');

  const concurrent=make({dynamic:true,seedDelay:400});
  const pair=await Promise.all([
    run(concurrent,['--input',input('selfcheck','a'.repeat(64),actual.hash)],'true'),
    run(concurrent,['--input',input('make','b'.repeat(64),actual.hash)],'true'),
  ]);
  pair.forEach(ok);returned(concurrent);
  assert.equal(concurrent.events().filter(event=>event.op==='seed').length,1,'host/archive single-flight lock coalesces concurrent gates');
  assert.equal(pair.reduce((n,r)=>n+r.summary.shards[0].attempts[0].seeds.length,0),1);
  const aliases=make();
  const aliasRun=await run(aliases,['--input',input('first','a'.repeat(64),actual.hash),'--input',input('second','b'.repeat(64),actual.hash)],'true');ok(aliasRun);returned(aliases);
  assert.equal(aliases.events().filter(event=>event.op==='seed').length,1,'same archive declared twice only consumes one upload');

  const deadline=make();
  fs.writeFileSync(path.join(deadline.shared,'devbox-upload-rates.json'),JSON.stringify({'192.0.2.1':{at:Date.now()/1000,MBps:1e-9},'192.0.2.2':{at:Date.now()/1000,MBps:100}}));
  const routed=await run(deadline,['--input',input('package','a'.repeat(64),actual.hash).replace('cost=60s','cost=1s'),'--queue-timeout','0.5'],'true');ok(routed);returned(deadline);
  assert.equal(routed.summary.shards[0].host,'192.0.2.2');
  assert.equal(deadline.events().filter(event=>event.op==='seed'&&event.host==='192.0.2.1').length,0,'known slow link is refused before full seed upload');

  const cancelled=make(), seedLock=path.join(cancelled.shared,'devbox-seed-locks','192.0.2.1-'+actual.hash+'.lock');
  fs.mkdirSync(seedLock,{recursive:true});fs.writeFileSync(path.join(seedLock,'owner'),String(process.pid));
  const cancelledAt=Date.now();
  const cancelledRun=await run(cancelled,['--input',input('package','a'.repeat(64),actual.hash),'--exclude-host','192.0.2.2','--exclude-reason','Fixture pins the live seed-lock holder'],
    'true',events=>events.some(event=>event.op==='inputs-ready') && !fs.existsSync(path.join(cancelled.shared,'devbox-inputs','192.0.2.1.json.lock')));
  assert.equal(cancelledRun.code,143);assert.match(cancelledRun.stdout,/cancelled while waiting for state lock/);assert.ok(Date.now()-cancelledAt<10000);
  assert.equal(fs.readFileSync(path.join(seedLock,'owner'),'utf8'),String(process.pid));assert.equal(cancelled.events().filter(event=>event.op==='seed'||event.op==='run').length,0);returned(cancelled);
  fs.rmSync(seedLock,{recursive:true});

  const allSlow=make();
  fs.writeFileSync(path.join(allSlow.shared,'devbox-upload-rates.json'),JSON.stringify(Object.fromEntries(['192.0.2.1','192.0.2.2'].map(host=>[host,{at:Date.now()/1000,MBps:1e-9}]))));
  const refusedAt=Date.now();
  const allRefused=await run(allSlow,['--input',input('package','a'.repeat(64),actual.hash),'--queue-timeout','0.5'],'true');
  assert.equal(allRefused.code,75);assert.match(allRefused.stdout,/upload estimate exceeds budget on all eligible hosts/);assert.ok(Date.now()-refusedAt<10000);
  assert.equal(allSlow.events().filter(event=>event.op==='seed'||event.op==='run').length,0);returned(allSlow);

  const large=make();fs.writeFileSync(path.join(large.repo,'large.bin'),Buffer.alloc(32*1024*1024));
  const largeHash=await fingerprint(path.join(large.repo,'large.bin'));
  const measured=await run(large,['--input',`name=package,hash=${largeHash.hash},rebuildable=yes,cost=1s,size=0.1,seed=large.bin`],'true');ok(measured);returned(large);
  const rateProbe=measured.summary.shards[0].attempts[0].rateProbe;
  assert.equal(rateProbe.bytes,16*1024*1024);assert.equal(rateProbe.cleanup.clean,true);assert.ok(rateProbe.upload.MBps>0);
  assert.ok(large.events().findIndex(event=>event.op==='upload-probe')<large.events().findIndex(event=>event.op==='seed'),'unknown large-file rate is probed before full upload');

  const probe=make(), out=path.join(probe.dir,'probe-output');
  const result=spawnSync(process.execPath,[script,'probe-upload','--host','192.0.2.1','--out',out,'--reason','fixture upload measurement'],{env:probe.env,encoding:'utf8',timeout:30000});
  assert.equal(result.status,0,result.stderr);
  const receipt=JSON.parse(fs.readFileSync(path.join(out,'probe.json')));
  assert.equal(receipt.bytes,16*1024*1024);assert.equal(receipt.cleanup.clean,true);assert.equal(receipt.returned,true);returned(probe);
  const rateFile=path.join(probe.shared,'devbox-upload-rates.json'), goodRates=fs.readFileSync(rateFile,'utf8');
  fs.writeFileSync(path.join(probe.dir,'config.json'),JSON.stringify({...probe.config,uploadProbeFailure:true}));
  const failedProbe=spawnSync(process.execPath,[script,'probe-upload','--host','192.0.2.1','--out',path.join(probe.dir,'failed-probe'),'--reason','fixture failed sample'],{env:probe.env,encoding:'utf8',timeout:30000});
  assert.notEqual(failedProbe.status,0);assert.equal(fs.readFileSync(rateFile,'utf8'),goodRates,'one failed probe must not overwrite a healthy rate');returned(probe);
  fs.writeFileSync(path.join(probe.dir,'config.json'),JSON.stringify(probe.config));
  const medianRates=JSON.parse(goodRates);medianRates['192.0.2.1']={at:Date.now()/1000,MBps:100,samples:[{at:Date.now()/1000,MBps:100},{at:Date.now()/1000,MBps:100}]};fs.writeFileSync(rateFile,JSON.stringify(medianRates));
  const medianProbe=spawnSync(process.execPath,[script,'probe-upload','--host','192.0.2.1','--out',path.join(probe.dir,'median-probe'),'--reason','fixture sample median'],{env:probe.env,encoding:'utf8',timeout:30000});
  assert.equal(medianProbe.status,0,medianProbe.stderr);assert.equal(JSON.parse(fs.readFileSync(rateFile))['192.0.2.1'].MBps,100);returned(probe);

  const capped=make({uploadProbeFailure:true});fs.writeFileSync(path.join(capped.repo,'large.bin'),Buffer.alloc(32*1024*1024));
  const cappedAt=Date.now();const capResult=await run(capped,['--input',`name=package,hash=${largeHash.hash},rebuildable=yes,cost=1s,size=0.1,seed=large.bin`,'--queue-timeout','1'],'true');
  assert.equal(capResult.code,75);assert.match(capResult.stdout,/input transfer retry limit reached on all eligible hosts/);
  const uploads=capped.events().filter(event=>event.op==='upload-probe');
  for(const host of ['192.0.2.1','192.0.2.2'])assert.equal(uploads.filter(event=>event.host===host).length,4,'each host gets at most two probes, each with cleanup');
  assert.equal(capResult.summary.shards[0].attempts.length,4);assert.ok(Date.now()-cappedAt<30000);assert.equal(capped.events().filter(event=>event.op==='seed'||event.op==='run').length,0);returned(capped);
  const refused=spawnSync(process.execPath,[script,'probe-upload','--host','192.0.2.3','--out',path.join(probe.dir,'refused-probe'),'--reason','fixture refusal'],{env:probe.env,encoding:'utf8',timeout:10000});
  assert.notEqual(refused.status,0);returned(probe);
  console.log('PASS archive SHA reuse across gates/probe hashes, corrupt cache repair, concurrent single-flight, deadline routing, automatic bounded probe and guarded probe cleanup');
}

async function uploadBudgetScenarios() {
  const payload = Buffer.alloc(32*1024*1024);
  const make = options => {
    const f = fixture({inputPlacement:true,...options});
    fs.writeFileSync(path.join(f.repo,'large.bin'),payload);
    return f;
  };
  const busy = make({uploadProbeDelay:5000});
  const hash = (await fingerprint(path.join(busy.repo,'large.bin'))).hash;
  const input = `name=package,hash=${'a'.repeat(64)},archiveHash=${hash},rebuildable=yes,cost=1s,size=0.1,seed=large.bin`;
  const rateFile = f => path.join(f.shared,'devbox-upload-rates.json');
  fs.writeFileSync(rateFile(busy),JSON.stringify({'192.0.2.2':{at:Date.now()/1000-901,MBps:100}}));
  const held = path.join(busy.shared,'locks','devbox-cn-2.d');
  fs.mkdirSync(held);fs.writeFileSync(path.join(held,'info'),`by\tfixture-other\npid\t${process.pid}\n`);
  try {
    const result = await run(busy,['--input',input,'--queue-timeout','0.5'],'true');
    assert.equal(result.code,75,result.stdout+result.stderr);
    assert.equal(result.summary.outcome,'preparation-failed');
    const [measured,reselection] = result.summary.shards[0].attempts;
    assert.equal(measured.rateProbe.bytes,16*1024*1024);
    assert.equal(measured.returned,true);
    assert.equal(reselection.host,null);
    assert.ok(reselection.durationSec < 10,'do not queue for a busy, unmeasured alternate');
    assert.match(reselection.error,/archive \d+ bytes, measured [\d.]+ MB\/s, estimated \d+s, remaining budget \d+s; prewarm the archive or size --queue-timeout/);
    assert.ok(busy.events().some(event=>event.op==='acquire-call' && event.args[event.args.indexOf('--timeout')+1]==='0'));
    assert.ok(busy.events().every(event=>event.op!=='seed' && event.op!=='run'));
    assert.equal(fs.readFileSync(path.join(held,'info'),'utf8'),`by\tfixture-other\npid\t${process.pid}\n`);
  } finally { fs.rmSync(held,{recursive:true}); }
  returned(busy);

  const slowed = make({slowSeed:true}), raced = make({slowSeed:true,seedPublishOnAbort:true});
  for (const target of [slowed,raced]) {
    fs.writeFileSync(rateFile(target),JSON.stringify({'192.0.2.1':{at:Date.now()/1000,MBps:100}}));
  }
  const flags = ['--input',input,'--queue-timeout','0.8',
    '--exclude-host','192.0.2.2','--exclude-reason','fixture measures the chosen connection'];
  const [aborted, recovered] = await Promise.all([run(slowed,flags,'true'),run(raced,flags,'true')]);
  assert.equal(aborted.code,75,aborted.stdout+aborted.stderr);
  const attempt = aborted.summary.shards[0].attempts[0], transfer = attempt.seedTransfers[0];
  assert.equal(transfer.exit,75);
  assert.ok(transfer.durationSec < transfer.timeoutSec - 5,'abort early, not at the queue deadline');
  assert.ok(transfer.receiver.bytesReceived > 0 && transfer.receiver.bytesReceived < transfer.archiveBytes);
  assert.ok(transfer.budgetRefusal.estimateSec > transfer.budgetRefusal.remainingSec);
  assert.match(attempt.error,/archive \d+ bytes \(\d+ bytes remaining\), measured [\d.]+ MB\/s, estimated \d+s, remaining budget \d+s; prewarm the archive or size --queue-timeout/);
  assert.ok(slowed.events().every(event=>event.op!=='run'));
  returned(slowed);
  ok(recovered);
  assert.ok(raced.events().some(event=>event.op==='seed-publish-race'));
  const recoveredAttempt = recovered.summary.shards[0].attempts[0];
  assert.equal(recoveredAttempt.seedTransfers[0].exit,0);
  assert.equal(recoveredAttempt.seedTransfers[0].budgetRefusal,undefined);
  assert.equal(recoveredAttempt.seedTransfers[0].publishRecovered,true);
  assert.equal(recoveredAttempt.seeds.length,1,'live hash readback confirms the archive published as SSH was aborted');
  returned(raced);

  const disk = make({diskFailHost:'192.0.2.1'});
  fs.writeFileSync(rateFile(disk),JSON.stringify({'192.0.2.1':{at:Date.now()/1000,MBps:100},'192.0.2.2':{at:Date.now()/1000,MBps:0.2}}));
  const mixed = await run(disk,['--input',input,'--queue-timeout','1'],'true');
  assert.equal(mixed.code,72,mixed.stdout+mixed.stderr);
  assert.equal(mixed.summary.shards[0].attempts[0].diskGuard,true);
  assert.equal(mixed.summary.shards[0].attempts[1].uploadBudgetRefusal,true);
  returned(disk);

  const pinned = make();
  const pinnedPath = path.join(pinned.dir,'remote','192.0.2.1','data00','alice','devbox-run','inputs','pin',hash);
  fs.mkdirSync(path.dirname(pinnedPath),{recursive:true});
  fs.copyFileSync(path.join(pinned.repo,'large.bin'),pinnedPath);
  fs.writeFileSync(rateFile(pinned),JSON.stringify({'192.0.2.1':{at:Date.now()/1000,MBps:0.2}}));
  const missing = await run(pinned,['--input',input,'--input',`name=pin,hash=${hash},rebuildable=no,cost=1s,size=0.1`,'--queue-timeout','1'],'true');
  assert.equal(missing.code,1,missing.stdout+missing.stderr);
  assert.match(missing.summary.shards[0].attempts[0].error,/missing non-rebuildable input pin/);
  const scores = Object.values(missing.summary.shards[0].attempts[0].inputPlan.slots);
  assert.ok(scores.some(score=>score.uploadBudget) && scores.some(score=>!score.uploadBudget&&!score.eligible));
  assert.ok(!pinned.events().some(event=>event.op==='take'));
  returned(pinned);

  const probe = make({rootProbeExit:124});
  const probeTimedOut = await run(probe,['--input',input,'--queue-timeout','1'],'true');
  assert.equal(probeTimedOut.code,124,probeTimedOut.stdout+probeTimedOut.stderr);
  assert.equal(probeTimedOut.summary.outcome,'preparation-failed');
  assert.equal(probeTimedOut.summary.expiredBudget,undefined);
  const probeAttempt = probeTimedOut.summary.shards[0].attempts[0];
  assert.equal(probeAttempt.outcome,'preparation-failed');
  assert.match(probeAttempt.error,/root probe failed \(124\)/);
  assert.ok(!probe.events().some(event=>event.op==='run'));
  returned(probe);
  console.log('PASS cold probe, nonwaiting alternate, sustained receiver slowdown, publish race, hard failure precedence and preparation timeout outcome');
}

async function seedPolicyScenarios() {
  const res=fileURLToPath(new URL('../res/res',import.meta.url));
  const make=options=>{const f=fixture(options);f.env.RES_COMMAND=res;return f;};
  const readAsset=`node -e 'const fs=require("fs");const paths=JSON.parse(fs.readFileSync(process.env.DEVBOX_INPUTS_FILE));if(fs.readFileSync(paths.asset,"utf8")!=="first\\n")process.exit(9)'`;
  for (const kind of ['file','directory']) {
    const f=make(), seed=path.join(f.dir,kind==='file'?'asset.aar':'assets');
    if(kind==='directory'){fs.mkdirSync(seed);fs.writeFileSync(path.join(seed,'item.txt'),'first\n');}
    else fs.writeFileSync(seed,'first\n');
    const actual=await fingerprint(seed);
    const command=kind==='file'?readAsset:readAsset.replace('paths.asset,"utf8"','require("path").join(paths.asset,"item.txt"),"utf8"');
    const result=await run(f,['--input',`name=asset,hash=${actual.hash},rebuildable=yes,cost=1211s,size=0.01,seed=${seed}`],command);ok(result);returned(f);
    const attempt=result.summary.shards[0].attempts[0];
    assert.equal(attempt.seeds.length,1,`${kind} seed transfers despite rebuild cost above the seed command limit`);
    assert.deepEqual(attempt.unseededInputs,[]);assert.doesNotMatch(result.stdout,/seed command skipped|was never created/);
    assert.equal(f.events().filter(event=>event.op==='input-exists').length,0,'seeded inputs need no absence check');
  }
  const commandSeed=`seed=cmd:printf 'first\\n' > "$DEVBOX_INPUT_PATH"`;
  const skipped=make(), actual=await fingerprint(path.join(skipped.repo,'source.txt'));
  const failed=await run(skipped,['--input',`name=asset,hash=${actual.hash},rebuildable=yes,cost=1211s,size=0.01,${commandSeed}`,
    '--input','name=other,hash=none,rebuildable=yes,cost=0s,size=0'],'echo MAIN-COMMAND; exit 7');
  assert.equal(failed.code,7);returned(skipped);
  const failedAttempt=failed.summary.shards[0].attempts[0];
  assert.equal(failedAttempt.commandExit,7);assert.equal(failedAttempt.seeds.length,0);
  assert.equal(failedAttempt.unseededInputs.length,2);assert.equal(failedAttempt.uncreatedInputs.length,2);
  for (const input of failedAttempt.unseededInputs) {
    const notice=input.name==='asset'
      ? `input asset: seed command skipped (cost 1211s > limit 300s); the remote command must create ${input.path}; use --prewarm to seed first`
      : `input other: no seed; the remote command must create ${input.path}`;
    assert.equal(input.message,notice);assert.equal(failedAttempt.inputPaths[input.name],input.path);
    assert.ok(failed.stdout.includes(notice));assert.ok(failed.stdout.indexOf(notice)<failed.stdout.indexOf('MAIN-COMMAND'));
    const missing=failedAttempt.uncreatedInputs.find(record=>record.name===input.name);
    assert.equal(missing.message,`input ${input.name} was never created at ${input.path}`);
    assert.ok(failed.stdout.includes(missing.message));assert.ok(failed.stdout.indexOf(missing.message)>failed.stdout.indexOf('MAIN-COMMAND'));
    assert.ok(fs.readFileSync(failed.summary.shards[0].log,'utf8').includes(missing.message));
    assert.equal(failedAttempt.phaseTimings.inputs[input.name].rebuildInRemoteCommand,true);
  }
  assert.equal(skipped.events().filter(event=>event.op==='run').length,1,'over-limit command seed never runs');
  assert.equal(skipped.events().filter(event=>event.op==='input-exists').length,1,'missing inputs share one stat-only check');

  const empty=make();
  const emptyResult=await run(empty,['--input',`name=asset,hash=${actual.hash},rebuildable=yes,cost=1211s,size=0.01,seed=cmd:`],'echo MAIN-COMMAND');ok(emptyResult);returned(empty);
  assert.match(emptyResult.stdout,/seed command skipped \(cost 1211s > limit 300s\)/,'an empty command is still a command seed');
  assert.equal(empty.events().filter(event=>event.op==='run').length,1);

  const absent=make();
  const absentResult=await run(absent,['--input',`name=asset,hash=${actual.hash},rebuildable=yes,cost=1s,size=0.01`],'echo MAIN-COMMAND');ok(absentResult);returned(absent);
  const absentAttempt=absentResult.summary.shards[0].attempts[0];
  assert.equal(absentAttempt.uncreatedInputs.length,1,'absence after a successful command is diagnostic, not an exit override');
  assert.ok(absentResult.stdout.includes(absentAttempt.unseededInputs[0].message));
  assert.ok(absentResult.stdout.includes(absentAttempt.uncreatedInputs[0].message));

  for (const [content,exit] of [['first\n',0],['wrong\n',7]]) {
    const f=make();
    const command=`node -e 'const fs=require("fs");const paths=JSON.parse(fs.readFileSync(process.env.DEVBOX_INPUTS_FILE));fs.mkdirSync(require("path").dirname(paths.asset),{recursive:true});fs.writeFileSync(paths.asset,${JSON.stringify(content)});console.log("MAIN-COMMAND");process.exit(${exit})'`;
    const result=await run(f,['--input',`name=asset,hash=${actual.hash},rebuildable=yes,cost=1s,size=0.01`],command);assert.equal(result.code,exit);returned(f);
    const attempt=result.summary.shards[0].attempts[0];
    assert.equal(attempt.unseededInputs.length,1);assert.deepEqual(attempt.uncreatedInputs,[]);
    assert.doesNotMatch(result.stdout,/was never created/,'existence must not be inferred from hash validity');
    if(!exit)assert.ok(JSON.parse(fs.readFileSync(indexFile(f.shared,result.summary.shards[0].host))).inputs['asset+'+actual.hash]);
  }

  const observed=make(), command='echo MAIN-COMMAND';
  ok(await run(observed,['--input',`name=asset,hash=${actual.hash},rebuildable=yes,cost=1s,size=0.01`],command));returned(observed);
  const dir=path.join(observed.shared,'timings'), file=path.join(dir,fs.readdirSync(dir)[0]);
  const setSamples=samples=>{const history=JSON.parse(fs.readFileSync(file));for(const entry of Object.values(history.commands))entry.placement.inputs['asset+'+actual.hash]=samples;fs.writeFileSync(file,JSON.stringify(history));};
  setSamples([1210,1211,1212]);
  const expensive=await run(observed,['--input',`name=asset,hash=${actual.hash},rebuildable=yes,cost=1s,size=0.01,${commandSeed}`],command);ok(expensive);returned(observed);
  assert.match(expensive.stdout,/seed command skipped \(cost 1211s > limit 300s\)/,'observed command cost overrides a small declaration');
  setSamples([1,2,3]);
  const cheap=await run(observed,['--input',`name=asset,hash=${actual.hash},rebuildable=yes,cost=1211s,size=0.01,${commandSeed}`],command);ok(cheap);returned(observed);
  assert.equal(cheap.summary.shards[0].attempts[0].seeds.length,1,'observed cheap command runs despite a high declaration');

  const prewarm=make();
  const warmed=await run(prewarm,['prewarm','--host','192.0.2.1','--input',`name=asset,hash=${actual.hash},rebuildable=yes,cost=1211s,size=0.01,${commandSeed}`],readAsset);ok(warmed);returned(prewarm);
  assert.equal(warmed.summary.shards[0].attempts[0].seeds.length,1,'prewarm overrides the command cost limit');
  assert.doesNotMatch(warmed.stdout,/seed command skipped|was never created/);

  for (const exit of [0,7]) {
    const f=make({inputExistenceFailure:true});
    const result=await run(f,['--input',`name=asset,hash=${actual.hash},rebuildable=yes,cost=1s,size=0.01`],`exit ${exit}`);assert.equal(result.code,exit);returned(f);
    const attempt=result.summary.shards[0].attempts[0];
    assert.ok(attempt.inputExistenceError);assert.equal(attempt.uncreatedInputs,undefined);
    assert.doesNotMatch(result.stdout,/was never created/,'an unavailable existence check must not invent absence');
  }
  console.log('PASS local file/directory seeds above limit, declared/observed command limits, per-input notices, failed/successful command absence receipts, existence-only checks and prewarm override');
}
async function hygieneScenarios() {
  const f=fixture(); const mods=makeSubmoduleFixture(path.join(f.dir,'modules'));
  f.repo=mods.repo;
  const first=await run(f,['--submodules'],mods.command);ok(first);
  const ws=workspace(f);
  const oldMeta=JSON.parse(fs.readFileSync(path.join(ws,'.devbox-run.json')));
  // A different project can take the same slot without touching this workspace.
  fs.writeFileSync(path.join(f.shared,'log.tsv'),'2026-11-18 00:00\ttake\tdevbox-cn-1\tunrelated (other/project)\tfixture\n');
  fs.writeFileSync(path.join(ws,'engine/version'),'index-only edit');git(path.join(ws,'engine'),'add','version');
  fs.writeFileSync(path.join(ws,'engine/version'),'local-engine');
  fs.writeFileSync(path.join(ws,'engine/nested/payload'),'dirty nested');
  fs.writeFileSync(path.join(ws,'engine/untracked'),'leftover');
  const second=await run(f,['--submodules'],mods.command);ok(second);returned(f);
  const hygiene=second.summary.shards[0].attempts[0].slotHygiene;
  assert.equal(hygiene.previousJob,oldMeta.job);
  assert.equal(hygiene.previousOwner.runId,first.summary.runId);
  assert.equal(hygiene.previousOwner.holder,oldMeta.holder);
  assert.ok(hygiene.patches.some(item=>item.tree==='engine' && item.patch.endsWith('.index.patch') && fs.readFileSync(item.patch,'utf8').includes('index-only edit')));
  assert.ok(hygiene.patches.some(item=>item.tree==='engine/nested'));
  for(const item of hygiene.patches) assert.ok(fs.statSync(item.patch).size>0);
  assert.equal(fs.existsSync(path.join(ws,'engine/untracked')),false);
  assert.ok(hygiene.untracked.some(item=>item.tree==='engine' && fs.readFileSync(item.manifest,'utf8').includes('untracked\0')));
  const marker=fs.readFileSync(path.join(ws,'engine/.git'));
  git(mods.other,'rm','-qf','engine');
  fs.mkdirSync(path.join(mods.other,'engine'));
  fs.writeFileSync(path.join(mods.other,'engine/version'),'flat engine');
  git(mods.other,'add','engine'); git(mods.other,'-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-qm','flatten engine');
  const flat=await run(f,['--ref',git(mods.other,'rev-parse','HEAD'),'--task','flat'],
    'test ! -e engine/.git && test "$(cat engine/version)" = "flat engine"'); ok(flat);returned(f);
  // A legacy flat snapshot still has the engine gitfile and the already-pinned
  // HEAD. The parent reset will *delete* version after the pre-reset diff.
  fs.writeFileSync(path.join(ws,'engine/.git'),marker);
  const restored=await run(f,['--submodules'],mods.command+' && test -z "$(git status --porcelain --ignore-submodules=none)"');ok(restored);returned(f);
  const repair=restored.summary.shards[0].attempts[0].slotHygiene;
  assert.equal(repair.previousOwner.runId,flat.summary.runId);
  assert.ok(repair.patches.some(item=>item.tree==='engine' && fs.readFileSync(item.patch,'utf8').includes('flat engine')));
  const foreign=path.join(mods.repo,'engine');
  fs.unlinkSync(path.join(ws,'engine/.git'));fs.symlinkSync(path.join(foreign,'.git'),path.join(ws,'engine/.git'));
  const refused=await run(f,['--submodules'],'echo must-not-launch');assert.notEqual(refused.code,0);returned(f);
  assert.ok(refused.stdout.includes(path.join(ws,'engine')) && refused.stdout.includes(restored.summary.runId),refused.stdout+refused.stderr);
  assert.equal(fs.readFileSync(path.join(foreign,'version'),'utf8'),'local-engine');
  console.log('PASS flat-to-gitlink repair after parent reset, recursive pin verification and foreign checkout refusal');
  console.log('PASS dirty nested submodules preserve patches, name previous job and clean checkout succeeds');
}

async function projectOriginScenarios() {
  const pin=['--exclude-host','192.0.2.2'];
  const other=(f,name,origin)=>{const repo=path.join(f.dir,name);fs.mkdirSync(repo);git(repo,'init','-q');fs.writeFileSync(path.join(repo,'other'),name);git(repo,'add','.');git(repo,'commit','-qm',name);if(origin)git(repo,'remote','add','origin',origin);return repo;};
  const copy=(f,name,origin,...flags)=>{const repo=path.join(f.dir,name);execFileSync('git',['clone','-q',...flags,'file://'+f.repo,repo],{env:fixtureEnv});if(origin)git(repo,'remote','set-url','origin',origin);return repo;};
  const ops=(f,name)=>f.events().filter(event=>event.op===name).length;
  // The live kit config registers video-agent, and an unrelated repository is refused from the first run on.
  const live=fixture({canonical:true}), tools=other(live,'tools','https://code.byted.org/fleet/tools.git');
  const vak=await run({...live,repo:tools},[...pin,'--project','video-agent']);assert.notEqual(vak.code,0,vak.stdout);
  assert.match(vak.stdout+vak.stderr,/--repo .*tools has origin code\.byted\.org\/fleet\/tools, but project video-agent uses only code\.byted\.org\/wangsiyu\.chris\/video-agent-kit .*separate --project name.*right --repo/);
  assert.deepEqual(live.events().filter(event=>['take','checkout'].includes(event.op)),[],'refused before a lease');
  // An unregistered project alternates between unrelated repositories on one slot.
  git(live.repo,'remote','add','origin','git@code.byted.org:fleet/app.git');const plain=other(live,'plain');
  for(const repo of [live.repo,plain,tools,live.repo,tools,plain]){
    const r=await run({...live,repo},pin,'test ! -e left && touch left');ok(r);assert.equal(r.summary.shards[0].slot,'devbox-cn-1');assert.doesNotMatch(r.stdout+r.stderr,/registered repository/);
    assert.equal(git(workspace(live),'rev-parse','HEAD'),git(repo,'rev-parse','HEAD'));
  }
  returned(live);
  // A registered project, with a private copy of the runner beside its own config.
  const f=fixture({canonical:true}), kit=path.join(f.dir,'kit');git(f.repo,'remote','add','origin','git@code.byted.org:fleet/app.git');
  for(const dir of ['scripts','references'])fs.mkdirSync(path.join(kit,dir),{recursive:true});
  for(const dir of ['lib','res'])fs.symlinkSync(path.join(path.dirname(script),dir),path.join(kit,'scripts',dir),'dir');
  f.runner=path.join(kit,'scripts/devbox-run.mjs');fs.copyFileSync(script,f.runner);
  fs.writeFileSync(path.join(kit,'references/kit-config.json'),JSON.stringify({singleRepositoryProjects:{fixture:{origin:'code.byted.org/fleet/app',rootCommit:git(f.repo,'rev-parse','HEAD')}}}));
  fs.writeFileSync(path.join(f.repo,'source.txt'),'second\n');git(f.repo,'commit','-qam','second');
  const as=(repo,project='fixture')=>run({...f,repo},[...pin,'--project',project]);
  ok(await as(f.repo));const ws=workspace(f), head=git(ws,'rev-parse','HEAD');
  const refused=async repo=>{const taken=ops(f,'take');const r=await as(repo);assert.notEqual(r.code,0,r.stdout);assert.match(r.stdout+r.stderr,/share no first commit/);
    assert.equal(ops(f,'take'),taken,'refused before a lease');assert.equal(git(ws,'rev-parse','HEAD'),head);};
  const foreign=other(f,'foreign','https://code.byted.org/fleet/tools.git');await refused(foreign);ok(await as(foreign,'tools'));
  await refused(copy(f,'shallow','git@code.byted.org:fork/app.git','--depth=1'));
  // The same repository in other URL forms, a fork, a moved remote and a clone of a local path keep working.
  for(const [name,origin,...flags] of [['https','https://code.byted.org/fleet/app.git'],['ssh','ssh://git@code.byted.org/fleet/app'],['same-shallow','https://code.byted.org/fleet/app','--depth=1'],
    ['fork','git@code.byted.org:someone/app.git'],['moved','git@git.example.invalid:new/app.git']]){const r=await as(copy(f,name,origin,...flags));ok(r);assert.doesNotMatch(r.stdout+r.stderr,/WARNING: --repo/);}
  for(const repo of [copy(f,'local',null),other(f,'no-origin')]){const r=await as(repo);ok(r);assert.equal((r.stdout+r.stderr).match(/WARNING: --repo .* has no network origin/g).length,1);}
  returned(f);
  console.log('PASS only a registered project refuses an unrelated repository, before a lease; other projects alternate repositories on one slot');
}

async function nestedResidueScenarios() {
  const nest=(ws,name)=>{const repo=path.join(ws,name);fs.mkdirSync(repo,{recursive:true});git(repo,'init','-q');fs.writeFileSync(path.join(repo,'only'),'unique');git(repo,'add','.');git(repo,'commit','-qm','unique');return repo;};
  const marks=f=>Object.values(JSON.parse(fs.readFileSync(path.join(f.shared,'devbox-dirty-slots.json'))));
  const repair=(f,slot)=>new Promise(resolve=>{const child=spawn(process.execPath,[script,'repair-slot','--slot',slot],{env:f.env,stdio:['ignore','pipe','pipe']});
    let text='';for(const stream of [child.stdout,child.stderr])stream.on('data',data=>{text+=data;});child.on('close',code=>resolve({code,text}));});
  const legacy=async()=>{
    const f=fixture({canonical:true}), pin=['--exclude-host','192.0.2.2'];
    ok(await run(f,pin));const ws=workspace(f);
    nest(ws,'deps/a');
    const moved=await run(f,pin,'test ! -e deps');ok(moved);returned(f);
    const [row]=moved.summary.shards[0].attempts[0].nestedRepositories;
    assert.equal(row.action,'quarantined');assert.equal(fs.readFileSync(path.join(row.quarantine,'payload/only'),'utf8'),'unique');
    assert.match(moved.stdout,/nested repository "deps\/a" quarantined: commits that are not on a network remote ref; kept in .*nested-quarantine/);
    // A leftover that cannot be moved safely: the slot is marked once and then skipped.
    const target=nest(f.dir,'elsewhere'), left=path.join(ws,'deps/b');fs.mkdirSync(left,{recursive:true});fs.writeFileSync(path.join(left,'a'),'a');fs.symlinkSync(path.join(target,'.git'),path.join(left,'.git'));
    const command=`'${process.execPath}' '${script}' repair-slot --slot devbox-cn-1`;
    const refused=await run(f,pin,'echo must-not-launch');assert.notEqual(refused.code,0);returned(f);
    const attempt=refused.summary.shards[0].attempts[0];
    assert.match(attempt.error,/slot still dirty; left: "deps\/"; placement now skips/);assert.ok(attempt.error.includes('repair: '+command),attempt.error);
    assert.deepEqual(marks(f).map(({slot,host,project,workspace,paths})=>({slot,host,project,workspace,paths})),[{slot:'devbox-cn-1',host:'192.0.2.1',project:'fixture',workspace:ws,paths:['deps/']}]);
    const takes=()=>f.events().filter(event=>event.op==='take'&&event.slot==='devbox-cn-1').length, taken=takes();
    const none=await run(f,pin);assert.notEqual(none.code,0);
    assert.ok(none.summary.shards[0].attempts[0].error.includes(command));assert.equal(takes(),taken,'a dirty slot is not taken again');
    const elsewhere=await run(f);ok(elsewhere);returned(f);assert.equal(elsewhere.summary.shards[0].host,'192.0.2.2');assert.match(elsewhere.stdout,/skipping dirty slot devbox-cn-1; repair: /);
    // Repair needs the lease, reports what is left, and clears the mark only after a clean result.
    const lock=path.join(f.shared,'locks/devbox-cn-1.d');fs.mkdirSync(lock);fs.writeFileSync(path.join(lock,'info'),'by\tforeign\npid\t1\n');
    const checkouts=()=>f.events().filter(event=>event.op==='checkout').length, before=checkouts();
    const busy=await repair(f,'devbox-cn-1');assert.equal(busy.code,1);assert.match(busy.text,/slot busy .*nothing was changed/);assert.equal(checkouts(),before);fs.rmSync(lock,{recursive:true});
    const still=await repair(f,'devbox-cn-1');assert.equal(still.code,1,still.text);assert.match(still.text,/still dirty: .*left: "deps\/"/);assert.equal(marks(f).length,1);returned(f);
    fs.unlinkSync(path.join(left,'.git'));
    const fixed=await repair(f,'devbox-cn-1');assert.equal(fixed.code,0,fixed.text);assert.match(fixed.text,/repaired .*placement can use it again/);returned(f);
    assert.deepEqual(marks(f),[]);assert.ok(!fs.existsSync(path.join(ws,'deps')));assert.ok(fs.existsSync(path.join(target,'only')));
    const again=await run(f,pin);ok(again);assert.equal(again.summary.shards[0].slot,'devbox-cn-1');
    const idle=await repair(f,'devbox-cn-1');assert.equal(idle.code,0);assert.match(idle.text,/nothing to repair/);
  };
  const dynamic=async()=>{
    // The real controller: a hard exclusion moves the host row to its next lease name.
    const f=fixture({dynamic:true,canonical:true});
    const first=await run(f);ok(first);const slot=first.summary.shards[0].slot, ws=workspace(f,'192.0.2.1',slot);
    const target=nest(f.dir,'elsewhere'), spoil=tree=>{const left=path.join(tree,'left');fs.mkdirSync(left);fs.writeFileSync(path.join(left,'a'),'a');fs.symlinkSync(path.join(target,'.git'),path.join(left,'.git'));};
    spoil(ws);const spoiled=await run(f);assert.notEqual(spoiled.code,0);assert.equal(marks(f)[0].slot,slot);
    assert.equal(spoiled.summary.shards[0].attempts[0].nestedRepositories.length,1,'a refused repository is reported once');
    const next=await run(f);ok(next);const second=next.summary.shards[0].slot;assert.notEqual(second,slot);
    // The second name is not listed while the first is free. Its exact repair must still resolve.
    spoil(workspace(f,'192.0.2.1',second));assert.notEqual((await run(f)).code,0);assert.deepEqual(marks(f).map(mark=>mark.slot).sort(),[slot,second].sort());
    const third=await run(f);ok(third);assert.ok(![slot,second].includes(third.summary.shards[0].slot));
    for(const name of [second,slot]){fs.unlinkSync(path.join(workspace(f,'192.0.2.1',name),'left/.git'));const fixed=await repair(f,name);assert.equal(fixed.code,0,fixed.text);}
    assert.deepEqual(marks(f),[]);
  };
  await Promise.all([legacy(),dynamic()]);
  console.log('PASS nested residue is quarantined; a slot that stays dirty is marked, skipped, named with its repair command and repaired under its lease');
}

async function preparationInfraCleanup() {
  const f = fixture({muxMessage:'mm_send_fd: send fds failed\nPermission denied (gssapi-with-mic)\n',muxFailures:4});
  const result = await run(f);
  assert.equal(result.code,255,result.stdout+result.stderr);
  const attempt = result.summary.shards[0].attempts.at(-1);
  assert.equal(attempt.infraFailure,true);
  assert.match(attempt.error,/Permission denied \(gssapi-with-mic\)/);
  assert.ok(f.events().some(event=>event.op==='group-gone'),'infrastructure failure must attempt remote cleanup');
  assert.equal(attempt.cleanupUnconfirmed,undefined);
  assert.equal(attempt.cleanupPending,undefined);
  assert.equal(attempt.returned,true);
  returned(f);
}

async function cleanupPendingScenarios() {
  await preparationInfraCleanup();
  const f=fixture({badCleanup:true});
  const old=await run(f); assert.equal(old.code,70);
  const attempt=old.summary.shards[0].attempts[0];
  const markerFile=path.join(f.shared,'devbox-cleanup-pending',attempt.slot+'.json');
  const marker=JSON.parse(fs.readFileSync(markerFile));
  assert.equal(marker.runs[0].runId,old.summary.runId); assert.equal(marker.runs[0].host,attempt.host);
  const oldTake=f.events().find(event=>event.op==='take');
  assert.equal(spawnSync('res',['return',attempt.slot,'--by',oldTake.by],{env:f.env}).status,0);
  assert.equal(fs.existsSync(markerFile),true,'ordinary return never clears a cleanup-pending marker');
  marker.runs[0].at=1; fs.writeFileSync(markerFile,JSON.stringify(marker));
  const actual=fileURLToPath(new URL('../res/res',import.meta.url));
  const env={...f.env,RES_COMMAND:actual,RES_DEVBOX_RUNNER:script};
  const config=fields=>fs.writeFileSync(path.join(f.dir,'config.json'),JSON.stringify({...f.config,...fields}));
  const res=(args)=>spawnSync(actual,args,{env,encoding:'utf8',timeout:30000});
  const common=['--by','pending-next','--project','fixture','--task','pending-next','--for','fixture pending check','--pid',String(process.pid)];
  const start=f.events().length;
  config({remoteRunning:true});
  const status=res(['status',attempt.slot]); assert.equal(status.status,0,status.stderr); assert.match(status.stdout,/cleanup pending/);
  assert.equal(f.events().length,start,'res status does not SSH or expire a marker');
  const withDeviceEnv={...env};
  fs.appendFileSync(path.join(f.shared,'resources.tsv'),'fixture-phone\tphone\tnever\tnot-a-real-device\tfixture device\n');
  const deviceStatus=spawnSync(actual,['status'],{env:withDeviceEnv,encoding:'utf8',timeout:30000});
  assert.equal(deviceStatus.status,0,deviceStatus.stderr); assert.match(deviceStatus.stdout,/cleanup pending slot=devbox-cn-1/);
  assert.equal(f.events().length,start,'device-present status also leaves the marker and remote processes untouched');
  const refused=res(['take',attempt.slot,...common]); assert.notEqual(refused.status,0); assert.match(refused.stderr,/cleanup pending/);
  assert.equal(fs.existsSync(markerFile),true,'age alone never expires the marker');
  const alternate=res(['wait-pool','devbox-cn',...common,'--timeout','0.2']);
  assert.equal(alternate.status,0,alternate.stdout+alternate.stderr); assert.match(alternate.stdout,/slot=devbox-cn-2/);
  assert.equal(res(['return','devbox-cn-2','--by','pending-next']).status,0);
  config({pendingUnknown:true}); assert.notEqual(res(['take',attempt.slot,...common]).status,0); assert.equal(fs.existsSync(markerFile),true);
  config({pendingUnits:true}); assert.notEqual(res(['take',attempt.slot,...common]).status,0); assert.equal(fs.existsSync(markerFile),true);
  config({remoteRunning:false});
  const confirmed=res(['take',attempt.slot,...common]); assert.equal(confirmed.status,0,confirmed.stdout+confirmed.stderr);
  assert.equal(fs.existsSync(markerFile),false,'only the UUID-specific confirmed check clears the marker');
  assert.equal(res(['return',attempt.slot,'--by','pending-next']).status,0);
  assert.ok(f.events().slice(start).some(event=>event.op==='cleanup-pending'));
  assert.ok(!f.events().slice(start).some(event=>event.op==='cleanup'||event.op==='run'||event.op==='dead-slot'),'acquirers only probe the UUID and never signal another run');
  console.log('PASS durable cleanup pending after return, read-only status, old/live/unknown/unit markers block, alternate slot admission and confirmed UUID-only clearance');
}

async function deadSlotScenarios() {
  for (const running of [true,false]) {
    const f=fixture({remoteRunning:running});
    const slot='devbox-cn-1', lock=path.join(f.shared,'locks',slot+'.d');fs.mkdirSync(lock);
    fs.writeFileSync(path.join(lock,'info'),`by\tdead-fixture\npid\t2147483647\nhost\t${os.hostname()}\nstart\t${Math.floor(Date.now()/1000)-1000}\n`);
    const r=spawnSync(process.execPath,[script,'release-dead','--slot',slot],{env:f.env,encoding:'utf8',timeout:30000});
    assert.equal(r.status,running?1:0, r.stdout+r.stderr);
    assert.equal(fs.existsSync(lock),running);
    assert.equal(f.events().filter(e=>e.op==='dead-slot').length,1,JSON.stringify({stdout:r.stdout,stderr:r.stderr,ops:f.events().map(e=>e.op)}));
    assert.equal(f.events().filter(e=>e.op==='return').length,running?0:1);
  }
  const f=fixture(), slot='devbox-cn-1', lock=path.join(f.shared,'locks',slot+'.d');fs.mkdirSync(lock);
  fs.writeFileSync(path.join(lock,'info'),`by\tlive-fixture\npid\t${process.pid}\nhost\t${os.hostname()}\nstart\t${Math.floor(Date.now()/1000)-1000}\n`);
  const r=spawnSync(process.execPath,[script,'release-dead','--slot',slot],{env:f.env,encoding:'utf8',timeout:30000});
  assert.equal(r.status,1);assert.equal(f.events().length,0,'live owner never triggers SSH');
  const root=path.join(f.dir,'native-devbox-run'), workspace=path.join(root,'wt','fixture','store',slot);
  const otherWorkspace=path.join(root,'wt','fixture','store','devbox-cn-2');fs.mkdirSync(otherWorkspace,{recursive:true});
  const sameTaskOtherRun=spawn('/bin/sleep',['60'],{cwd:otherWorkspace,detached:true,stdio:'ignore'});
  const otherExit=new Promise(resolve=>sameTaskOtherRun.once('exit',resolve));
  fs.mkdirSync(workspace,{recursive:true});
  const child=spawn('/bin/sleep',['60'],{cwd:workspace,detached:true,stdio:'ignore'});
  const exit=new Promise(resolve=>child.once('exit',resolve));
  // The remote probe is Linux-only. macOS supplies the same /proc inputs while
  // retaining real live processes and the identical product matching logic.
  const procRoot=path.join(f.dir,'proc');fs.mkdirSync(procRoot);
  let source=remoteScripts['dead-slot'];
  if(process.platform!=='linux')source=source.replace("pathlib.Path('/proc')",`pathlib.Path(${JSON.stringify(procRoot)})`);
  const probe=()=>{
    if(process.platform!=='linux')for(const [pid,cwd] of [[child.pid,workspace],[sameTaskOtherRun.pid,otherWorkspace]]){
      const dir=path.join(procRoot,String(pid));fs.rmSync(dir,{recursive:true,force:true});
      try{process.kill(pid,0);}catch{continue;}
      fs.mkdirSync(dir);fs.writeFileSync(path.join(dir,'stat'),`${pid} (sleep) S 1 1 1`);fs.symlinkSync(fs.realpathSync(cwd),path.join(dir,'cwd'));
    }
    return spawnSync('python3',['-c',source,Buffer.from(JSON.stringify({root,slot})).toString('base64')],{encoding:'utf8'});
  };
  try { const evidence=probe();assert.equal(evidence.status,0,evidence.stderr);assert.equal(JSON.parse(evidence.stdout).clean,false); }
  finally {child.kill('SIGTERM');await exit;}
  try {
    const clean=probe();assert.equal(clean.status,0,clean.stderr);assert.equal(JSON.parse(clean.stdout).clean,true,'different live same-task slot must not block dead slot');
  } finally {sameTaskOtherRun.kill('SIGTERM');await otherExit;}
  console.log('PASS release-dead confirms old local holders and remote worktree cleanup; live work/owners retain slots');
}

async function overheadScenarios() {
  const f = fixture();
  const first = await run(f, [], 'mkdir -p build && printf cache > build/cache'); ok(first); returned(f);
  const inspected = f.events().filter(event => event.op === 'inspect').length;
  const second = await run(f, [], 'test -f build/cache'); ok(second); returned(f);
  assert.equal(second.summary.shards[0].attempts[0].checkoutSkipped, true);
  assert.equal(f.events().filter(event => event.op === 'checkout').length, 1);
  assert.equal(f.events().filter(event => event.op === 'inspect').length - inspected, 1, 'warm clean source uses one batched inspection');
  fs.writeFileSync(path.join(workspace(f), 'source.txt'), 'dirty');
  fs.writeFileSync(path.join(workspace(f), 'leftover.txt'), 'untracked');
  const dirty = await run(f, [], 'test ! -e leftover.txt && test -f build/cache'); ok(dirty); returned(f);
  assert.equal(dirty.summary.shards[0].attempts[0].checkoutSkipped, false);
  assert.ok(dirty.summary.shards[0].attempts[0].slotHygiene.patches.length);
  fs.mkdirSync(path.join(workspace(f),'empty-untracked'));
  const empty=await run(f,[],'test ! -d empty-untracked && test -f build/cache'); ok(empty); returned(f);
  assert.equal(empty.summary.shards[0].attempts[0].checkoutSkipped,false,'empty untracked directory falls back to git clean');
  assert.ok(f.events().filter(event=>event.op==='inspect').some(event=>event.reuseAllowed===false),'post-upload checks never run reuse inspection');
  const modules = fixture(); const pins = makeSubmoduleFixture(path.join(modules.dir, 'modules')); modules.repo = pins.repo;
  ok(await run(modules, ['--submodules'], pins.command)); returned(modules);
  const updates = modules.events().filter(event => event.op === 'submodule').length;
  const before = modules.events().filter(event => event.op === 'inspect').length;
  const repeated = await run(modules, ['--submodules'], pins.command); ok(repeated); returned(modules);
  assert.equal(repeated.summary.shards[0].attempts[0].checkoutSkipped, true);
  assert.equal(modules.events().filter(event => event.op === 'submodule').length, updates);
  assert.equal(modules.events().filter(event => event.op === 'inspect').length - before, 1);
  fs.writeFileSync(path.join(workspace(modules), 'engine/version'), 'dirty module');
  const repaired = await run(modules, ['--submodules'], pins.command); ok(repaired); returned(modules);
  assert.equal(repaired.summary.shards[0].attempts[0].checkoutSkipped, false);
  console.log('PASS clean-ref shortcut, one batched inspection for recursive pins, dirty-tree repair and ignored-cache preservation');
}

async function artifactDirectScenarios() {
  const smallArtifact = 'mkdir -p build && node -e "require(\'node:fs\').writeFileSync(\'build/random.bin\',require(\'node:crypto\').randomBytes(1048576))"';
  for (const lowArtifactDisk of [false, true]) {
    const f = fixture({ lowArtifactDisk });
    const r = await run(f, ['--artifact', 'build/random.bin'], lowArtifactDisk ? smallArtifact.replace('randomBytes(1048576)', 'randomBytes(32*1048576)') : smallArtifact);
    ok(r); returned(f);
    const attempt = r.summary.shards[0].attempts[0];
    assert.equal(attempt.artifactTransport.method, 'direct-ssh');
    assert.equal(attempt.phaseTimings.transferOut.resumable, false);
    assert.equal(attempt.phaseTimings.transferOut.reason, lowArtifactDisk ? 'low disk' : 'small set');
    assert.equal(attempt.phaseTimings.transferOut.timeoutSec, 900);
    assert.equal(f.events().filter(e => e.op === 'artifacts').length, 1, 'small/low-disk success adds no staging round trip');
    assert.equal(f.events().filter(e => ['artifact-range', 'artifact-release'].includes(e.op)).length, 0);
    const control = f.events().find(e => e.op === 'artifacts').control;
    for (const name of ['artifact-archive.tar', 'artifact-retention.json']) assert.equal(fs.existsSync(path.join(control, name)), false);
    if (lowArtifactDisk) assert.match(r.stdout, /not resumable \(low disk\)/);
    assert.deepEqual(execFileSync('tar', ['-xOf', attempt.artifact, 'build/random.bin'], { maxBuffer: 64 * 1048576 }), fs.readFileSync(path.join(workspace(f), 'build/random.bin')));
  }
  for (const artifactDirectFault of ['drop-once', 'corrupt-once']) {
    const f = fixture({ artifactDirectFault });
    const r = await run(f, ['--artifact', 'build/random.bin'], smallArtifact); ok(r); returned(f);
    const attempt = r.summary.shards[0].attempts[0];
    assert.equal(attempt.artifactDirectRecovered, true);
    assert.equal(attempt.phaseTimings.transferOut.resumeCount, 1);
    assert.equal(attempt.phaseTimings.transferOut.restartCount, artifactDirectFault === 'corrupt-once' ? 1 : 0);
    assert.equal(f.events().filter(e => e.op === 'artifacts' && e.forceStage).length, 1);
    const ranges = f.events().filter(e => e.op === 'artifact-range');
    assert.equal(ranges.length, 1);
    assert.equal(ranges[0].offset, artifactDirectFault === 'drop-once' ? 12345 : 0);
    assert.deepEqual(execFileSync('tar', ['-xOf', attempt.artifact, 'build/random.bin']), fs.readFileSync(path.join(workspace(f), 'build/random.bin')));
  }
  for (const artifactDirectFault of ['drop-always', 'stall-always']) {
    const f = fixture({ lowArtifactDisk: true, artifactDirectFault });
    const r = await run(f, ['--artifact', 'build/random.bin', '--artifact-timeout', '0.1'], smallArtifact); ok(r); returned(f);
    const attempt = r.summary.shards[0].attempts[0];
    assert.equal(attempt.artifactExit, artifactDirectFault === 'drop-always' ? 255 : 124);
    assert.equal(attempt.retainedRemotely, false); assert.equal(attempt.fetchArtifactCommand, undefined);
    assert.equal(attempt.phaseTimings.transferOut.reason, 'low disk');
    assert.equal(attempt.phaseTimings.transferOut.timeoutSec, 6);
    assert.equal(attempt.phaseTimings.transferOut.resumeCount, 0);
    assert.equal(f.events().filter(e => e.op === 'artifacts').length, 1);
    assert.match(r.stdout, /artifacts not retained; files remain/);
    assert.ok(r.stdout.includes(attempt.artifactsLeft.workspace));
  }
  for (const artifactDirectFault of ['corrupt-once', 'corrupt-always']) {
    const f = fixture({ lowArtifactDisk: true, artifactDirectFault });
    const r = await run(f, ['--artifact', 'build/random.bin'], smallArtifact); ok(r); returned(f);
    const attempt = r.summary.shards[0].attempts[0];
    assert.equal(attempt.phaseTimings.transferOut.restartCount, 1);
    assert.equal(f.events().filter(e => e.op === 'artifacts').length, 2);
    assert.equal(f.events().filter(e => e.op === 'artifact-range').length, 0);
    if (artifactDirectFault === 'corrupt-always') {
      assert.equal(attempt.artifactExit, 74); assert.equal(attempt.retainedRemotely, false);
      assert.equal(attempt.phaseTimings.transferOut.receivedBytes, 0);
    } else assert.ok(attempt.artifactSha256);
  }
  console.log('PASS cheap small readbacks, stage-on-break offset recovery, low-disk direct SHA-256 and timeout, explicit non-retention');
}

async function artifactResumeScenarios() {
  const randomArtifact = 'mkdir -p build && node -e "require(\'node:fs\').writeFileSync(\'build/random.bin\',require(\'node:crypto\').randomBytes(32*1048576))"';
  for (const artifactFault of ['drop-once', 'stall-once', 'corrupt-once']) {
    const f = fixture({ artifactFault });
    const r = await run(f, ['--artifact', 'build/random.bin', '--artifact-timeout', artifactFault === 'stall-once' ? '0.1' : '2'], randomArtifact);
    ok(r); returned(f);
    const attempt = r.summary.shards[0].attempts[0], ranges = f.events().filter(e => e.op === 'artifact-range');
    assert.equal(ranges.length, 2, artifactFault);
    assert.equal(ranges[1].offset, artifactFault === 'corrupt-once' ? 0 : 12345);
    assert.equal(attempt.phaseTimings.transferOut.resumeCount, artifactFault === 'corrupt-once' ? 0 : 1);
    assert.equal(attempt.phaseTimings.transferOut.restartCount, artifactFault === 'corrupt-once' ? 1 : 0);
    assert.ok(attempt.phaseTimings.transferOut.averageMBps > 0);
    assert.equal(attempt.phaseTimings.transferOut.receivedBytes, fs.statSync(attempt.artifact).size);
    assert.deepEqual(execFileSync('tar', ['-xOf', attempt.artifact, 'build/random.bin'], { maxBuffer: 64 * 1048576 }), fs.readFileSync(path.join(workspace(f), 'build/random.bin')));
    assert.equal(f.events().filter(e => e.op === 'artifact-release').length, 1);
  }
  for (const artifactFault of ['drop-always', 'stall-always', 'corrupt-always']) {
    const f = fixture({ artifactFault, diskCosts: true });
    const commandExit = artifactFault === 'corrupt-always' ? 7 : 0;
    const r = await run(f, ['--artifact', 'build/random.bin', '--artifact-timeout', artifactFault === 'stall-always' ? '0.1' : '2'], randomArtifact + '; exit ' + commandExit);
    assert.equal(r.code, commandExit); returned(f);
    const attempt = r.summary.shards[0].attempts[0];
    assert.equal(attempt.retainedRemotely, true);
    assert.equal(attempt.phaseTimings.transferOut.resumeCount, artifactFault === 'corrupt-always' ? 0 : 3);
    assert.equal(attempt.artifactExit, artifactFault === 'stall-always' ? 124 : artifactFault === 'drop-always' ? 255 : 74);
    assert.equal(attempt.phaseTimings.transferOut.restartCount, artifactFault === 'corrupt-always' ? 1 : 0);
    const receipt = JSON.parse(fs.readFileSync(attempt.artifactManifest));
    assert.ok(fs.existsSync(path.join(receipt.control, 'artifact-archive.tar')));
    assert.equal(f.events().filter(e => e.op === 'artifact-release').length, 0);
    assert.ok(r.stdout.includes(attempt.fetchArtifactCommand));
    if (artifactFault === 'drop-always') assert.equal(fs.statSync(attempt.artifactManifest.replace(/\.manifest\.json$/, '.tar')).size, 4 * 12345);
    // Run the exact recovery command after the link returns, then retire only this receipt.
    const boundedResume = artifactFault === 'drop-always', busyLight = path.join(f.shared, 'locks', 'devbox-cn-light.d');
    if (boundedResume) {
      fs.mkdirSync(busyLight); fs.writeFileSync(path.join(busyLight, 'info'), 'by\tfixture-foreign\npid\t1\n');
      fs.unlinkSync(path.join(f.dir, 'artifact-read-count'));
    }
    fs.writeFileSync(path.join(f.dir, 'config.json'), JSON.stringify({ ...f.config, artifactFault: boundedResume ? 'drop-once' : undefined }));
    const recovered = spawnSync('/bin/bash', ['-c', attempt.fetchArtifactCommand], { env: f.env, encoding: 'utf8' });
    assert.equal(recovered.status, 0, recovered.stdout + recovered.stderr);
    if (boundedResume) {
      const readback = JSON.parse(recovered.stdout.trim().split('\n').at(-1));
      assert.equal(readback.readbackAdmission, 'bounded-no-slot'); assert.equal(readback.transferOut.resumeCount, 1);
      assert.equal(f.events().filter(event => event.op === 'artifact-range').at(-1).offset, 12345);
      assert.ok(fs.existsSync(busyLight), 'archive resume preserves the foreign light hold');
      fs.rmSync(busyLight, { recursive: true });
    }
    returned(f);
    const retired = spawnSync(process.execPath, [script, 'retire-artifacts', '--receipt', receipt.run, '--host', receipt.host], { env: f.env, encoding: 'utf8' });
    assert.equal(retired.status, 0, retired.stdout + retired.stderr); returned(f);
    assert.equal(fs.existsSync(path.join(receipt.control, 'artifact-archive.tar')), false);
  }
  const cancelled = fixture({ artifactFault: 'stall-always' });
  const interrupted = await run(cancelled, ['--artifact', 'build/random.bin'], randomArtifact,
    events => events.some(e => e.op === 'artifact-range'));
  assert.equal(interrupted.code, 143); returned(cancelled);
  assert.equal(interrupted.summary.shards[0].attempts[0].retainedRemotely, true);
  assert.equal(interrupted.summary.shards[0].attempts[0].phaseTimings.transferOut.resumeCount, 0);
  console.log('PASS stalled/dropped range resumes, offset append, digest restart, bounded final failure, retained recovery command and retirement');

}

async function dataCleanupScenarios() {
  const f = fixture();
  fs.appendFileSync(path.join(f.repo, '.gitignore'), '.data/\n'); git(f.repo, 'add', '.gitignore'); git(f.repo, 'commit', '-qm', 'ignore run data');
  const first = await run(f, [], 'mkdir -p .data/stale && printf old > .data/stale/out'); ok(first); returned(f);
  const next = await run(f, [], 'test ! -e .data/stale && mkdir -p .data/latest && printf latest > .data/latest/out'); ok(next); returned(f);
  const receipt = next.summary.shards[0].attempts[0].dataCleanup;
  assert.deepEqual(receipt.entries.map(entry => entry.name), ['stale']); assert.equal(receipt.bytes, 3);
  assert.ok(fs.existsSync(path.join(workspace(f), '.data/latest/out')), 'latest data stays after the command');
  assert.doesNotMatch(next.stdout, /DEVBOX_DATA_CLEANUP=/);
  const opted = await run(f, ['--env', 'DEVBOX_KEEP_RUN_DATA=1'], 'test -f .data/latest/out'); ok(opted); returned(f);
  assert.equal(opted.summary.shards[0].attempts[0].dataCleanup.skipped, 'DEVBOX_KEEP_RUN_DATA=1');
  fs.writeFileSync(path.join(workspace(f), '.data/blocked'), 'blocked');
  fs.writeFileSync(path.join(f.dir, 'config.json'), JSON.stringify({ ...f.config, dataCleanupFailure: true }));
  const failed = await run(f, [], 'test -f .data/blocked && printf command-still-runs'); ok(failed); returned(f);
  assert.ok(failed.summary.shards[0].attempts[0].dataCleanup.warnings.some(warning => warning.includes('fixture cleanup failure')));
  assert.doesNotMatch(failed.stdout, /^\[cleanup-ineffective\]/m, 'partial cleanup is not a zero-byte warning');
  assert.match(failed.stdout, /command-still-runs/);
  for (let repeat = 0; repeat < 2; repeat++) {
    const ineffective = await run(f, [], 'test -f .data/blocked && printf still-runs'); ok(ineffective); returned(f);
    assert.equal(ineffective.summary.shards[0].attempts[0].dataCleanup.bytes, 0);
    assert.doesNotMatch(ineffective.stdout, /fixture cleanup failure|DEVBOX_DATA_CLEANUP=/);
    assert.equal(ineffective.stdout.split('\n').filter(line => line.startsWith('[cleanup-ineffective]')).length, 1);
    assert.match(ineffective.stdout, /^\[cleanup-ineffective\] live-workspace=0 private-state=0 special-entry=0 other=1$/m);
    assert.match(fs.readFileSync(path.join(ineffective.out, 'shard-1.log'), 'utf8'),
      /^\[cleanup-ineffective\] live-workspace=0 private-state=0 special-entry=0 other=1$/m);
    const cleanupRun = f.events().filter(event => event.op === 'run').at(-1);
    const warningReceipt = JSON.parse(fs.readFileSync(path.join(cleanupRun.control, 'data-cleanup.json')));
    assert.deepEqual(warningReceipt.warnings, ineffective.summary.shards[0].attempts[0].dataCleanup.warnings);
  }
  assert.doesNotMatch(next.stdout, /^\[cleanup-ineffective\]/m);
  assert.doesNotMatch(opted.stdout, /^\[cleanup-ineffective\]/m);
  const retained = fixture();
  fs.appendFileSync(path.join(retained.repo, '.gitignore'), '.data/\n'); git(retained.repo, 'add', '.gitignore'); git(retained.repo, 'commit', '-qm', 'ignore retained run data');
  const saved = await run(retained, ['--artifact', '.data/retained/result.log', '--artifact-fetch', 'manifest'], 'mkdir -p .data/retained .data/stale; printf saved > .data/retained/result.log; printf old > .data/stale/out'); ok(saved); returned(retained);
  const reuse = await run(retained, [], 'test -f .data/retained/result.log && test ! -e .data/stale'); ok(reuse); returned(retained);
  assert.deepEqual(reuse.summary.shards[0].attempts[0].dataCleanup.entries.map(entry => entry.name), ['stale']);
  const outer = path.join(retained.dir, 'outside.txt'); fs.writeFileSync(outer, 'outside');
  fs.symlinkSync(outer, path.join(workspace(retained), '.data/escape'));
  const escape = await run(retained, [], 'echo escape-refused'); ok(escape); returned(retained);
  assert.ok(escape.summary.shards[0].attempts[0].dataCleanup.warnings.some(warning => warning.includes('symlink escape')));
  assert.equal(fs.readFileSync(outer, 'utf8'), 'outside'); assert.ok(fs.lstatSync(path.join(workspace(retained), '.data/escape')).isSymbolicLink());
  console.log('PASS pre-command data cleanup receipts, latest data lifetime, opt-out, retained data, symlink refusal and non-fatal failure');
}

async function muxScenarios() {
  const baseline = fixture();
  fs.writeFileSync(path.join(baseline.repo, 'source.txt'), 'local tracked change\n');
  fs.writeFileSync(path.join(baseline.repo, 'extra.txt'), 'overlay payload\n');
  const ordinary = await run(baseline); ok(ordinary); returned(baseline);
  for (const operation of ['checkout', 'bundle']) {
    const events = baseline.events().filter(event => event.op === operation);
    assert.ok(events.length, operation + ' exercised');
    assert.ok(events.every(event => !event.multiplexed), operation + ' independent without a mux error');
  }
  assert.ok(baseline.events().filter(event => ['store', 'inspect'].includes(event.op)).every(event => event.multiplexed), 'small metadata operations reuse their connection before degradation');
  // Verbatim SSH stderr from the owner's masked BC-168 extracts (both hosts).
  const bc168 = 'mm_send_fd: sendmsg(0): Message too long\r\nmux_client_request_session: send fds failed\n';
  const diagnostics = [bc168, 'mux send fds failed\n', 'mux_client_request_session: session request failed\n',
    'Control socket connect(/tmp/devbox-ssh/control): Connection refused\n', 'muxclient: master hello exchange failed\n'];
  for (const message of diagnostics) {
    assert.equal(muxFailure({ code: 255, stderr: message }), true);
    assert.equal(muxFailure({ code: 7, stderr: message }), false);
    const f = fixture({ muxMessage: message, muxOperation: 'store' });
    const result = await run(f); ok(result); returned(f);
    const events = f.events(), stores = events.filter(event => event.op === 'store');
    assert.deepEqual(stores.map(event => event.multiplexed), [true, false]);
    assert.ok(events.slice(events.indexOf(stores[1])).every(event => !event.multiplexed), 'all remaining operations use independent connections');
    assert.equal(events.filter(event => event.op === 'run').length, 1);
    const attempt = result.summary.shards[0].attempts[0];
    assert.equal(attempt.sshMuxFallback, true); assert.equal(attempt.sshMuxFallbackCount, 1);
    assert.equal(attempt.phaseTimings.sshMuxFallback, true); assert.equal(attempt.phaseTimings.sshMuxFallbackCount, 1);
    assert.match(result.stderr, /SSH mux transport failed during store; retrying once independently/);
  }
  assert.equal(muxFailure({ code: 255, stderr: 'Connection closed by remote host' }), false);
  assert.equal(muxRetrySafe('run', false), false); assert.equal(muxRetrySafe('run', true), false);
  assert.equal(muxRetrySafe('patch', true), false);
  const exhausted = fixture({ muxMessage: bc168, muxOperation: 'store', muxFailures: 2 });
  const failure = await run(exhausted, ['--rerun-on-fail']); assert.notEqual(failure.code, 0); returned(exhausted);
  assert.equal(failure.summary.shards[0].attempts[0].infraFailure, true);
  assert.equal(exhausted.events().filter(event => event.op === 'store').length, 2, 'only one fallback');
  assert.equal(exhausted.events().filter(event => event.op === 'run').length, 0);
  const started = fixture({ postStartFailure: true, postStartMessage: bc168, remoteExit: 0 });
  const recovered = await run(started); ok(recovered); returned(started);
  assert.equal(started.events().filter(event => event.op === 'run').length, 1, 'finished command recovered from receipt without replay');
  assert.equal(recovered.summary.shards[0].attempts[0].sshDropRecovered, true);
  assert.ok(started.events().some(event => event.op === 'result'));
  console.log('PASS BC-168 verbatim mux diagnostics, one independent fallback, degraded-run receipts and no command replay');
}

async function readbackAdmissionScenarios() {
  const f = fixture();
  const saved = await run(f, ['--artifact', 'build/result.txt', '--artifact-fetch', 'manifest'], 'mkdir -p build && printf retained > build/result.txt');
  ok(saved); returned(f);
  const manifestFile = saved.summary.shards[0].attempts[0].artifactManifest;
  const foreignLock = path.join(f.shared, 'locks', 'devbox-cn-light.d'), foreignInfo = 'by\tfixture-foreign\npid\t1\n';
  fs.mkdirSync(foreignLock); fs.writeFileSync(path.join(foreignLock, 'info'), foreignInfo);
  fs.writeFileSync(path.join(f.dir, 'config.json'), JSON.stringify({ ...f.config, readbackBarrier: true }));
  const children = [];
  const start = name => {
    const out = path.join(f.dir, name + '.txt');
    const child = spawn(process.execPath, [script, 'fetch-artifact', '--manifest', manifestFile, '--name', 'build/result.txt', '--out', out], { env: f.env, stdio: ['ignore', 'pipe', 'pipe'] });
    const record = { child, out, stdout: '', stderr: '', done: false };
    child.stdout.on('data', bytes => { record.stdout += bytes; }); child.stderr.on('data', bytes => { record.stderr += bytes; });
    record.closed = new Promise(resolve => child.once('close', code => { record.done = true; resolve(code); }));
    children.push(record); return record;
  };
  const wait = async predicate => {
    const deadline = Date.now() + 60000;
    while (!predicate()) { assert.ok(Date.now() < deadline, children.map(child => child.stdout + child.stderr).join('\n')); await sleep(25); }
  };
  const starts = () => f.events().filter(event => event.op === 'readback-start');
  const release = pid => fs.writeFileSync(path.join(f.dir, 'release-readback-' + pid), '');
  const readbackDir = path.join(f.shared, 'devbox-readbacks', '192.0.2.1');
  fs.mkdirSync(readbackDir, { recursive: true });
  fs.writeFileSync(path.join(readbackDir, 'dead.json'), JSON.stringify({ id: 'dead', pid: 2147483647, hostname: os.hostname() }));
  try {
    const first = start('first'); await wait(() => starts().length === 1 || first.done);
    assert.equal(starts().length, 1, first.stdout + first.stderr);
    assert.equal(fs.existsSync(path.join(readbackDir, 'dead.json')), false, 'dead local readback holder is reclaimed');
    const second = start('second'); await wait(() => starts().length === 2 || second.done);
    assert.equal(starts().length, 2, second.stdout + second.stderr);
    const permits = () => fs.readdirSync(readbackDir).filter(name => name.endsWith('.json'));
    assert.equal(permits().length, 2);
    const third = start('third'); await wait(() => third.stderr.includes('readback waiting') || third.done);
    assert.match(third.stderr, /readback waiting.*limit=2/);
    assert.equal(starts().length, 2, 'third readback waits while both fallback permits are held');
    assert.equal(permits().length, 2);
    const waiting = start('cancelled-waiter'); await wait(() => waiting.stderr.includes('readback waiting') || waiting.done);
    assert.match(waiting.stderr, /readback waiting/); waiting.child.kill('SIGTERM');
    assert.notEqual(await waiting.closed, 0); assert.equal(fs.existsSync(waiting.out), false); assert.equal(permits().length, 2);
    release(starts()[0].pid); assert.equal(await first.closed, 0, first.stdout + first.stderr);
    await wait(() => starts().length === 3 || third.done);
    assert.equal(starts().length, 3, third.stdout + third.stderr);
    for (const event of starts()) release(event.pid);
    for (const child of [second, third]) assert.equal(await child.closed, 0, child.stdout + child.stderr);
    for (const child of [first, second, third]) {
      assert.equal(fs.readFileSync(child.out, 'utf8'), 'retained');
      const receipt = JSON.parse(child.stdout.trim().split('\n').at(-1));
      assert.deepEqual(JSON.parse(fs.readFileSync(receipt.receiptFile)), receipt);
      assert.equal(receipt.readbackAdmission, 'bounded-no-slot'); assert.equal(receipt.readbackLimit, 2);
      assert.equal(receipt.exit, 0); assert.equal(receipt.host, '192.0.2.1');
    }
    assert.deepEqual(permits(), []);
    assert.equal(f.events().filter(event => event.op === 'take' && event.slot.includes('light')).length, 0, 'readbacks never take another host slot');
    assert.equal(fs.readFileSync(path.join(foreignLock, 'info'), 'utf8'), foreignInfo);
    const before = starts().length;
    fs.writeFileSync(path.join(f.dir, 'config.json'), JSON.stringify({ ...f.config, readbackDiskGiB: 52 }));
    const denied = start('disk-denied');
    assert.notEqual(await denied.closed, 0); assert.match(denied.stderr, /disk floor/);
    assert.equal(starts().length, before); assert.equal(fs.existsSync(denied.out), false); assert.deepEqual(permits(), []);
    fs.writeFileSync(path.join(f.dir, 'config.json'), JSON.stringify(f.config));
    const reservations = path.join(f.shared, 'devbox-reservations', '192.0.2.1.json');
    fs.mkdirSync(path.dirname(reservations), { recursive: true });
    fs.writeFileSync(reservations, JSON.stringify([[Date.now() / 1000, 1, 1, 48]]));
    const reserved = start('reserved-disk'); assert.notEqual(await reserved.closed, 0);
    assert.match(reserved.stderr, /disk floor/); assert.equal(fs.existsSync(reserved.out), false); assert.deepEqual(permits(), []);
    fs.unlinkSync(reservations);
    fs.writeFileSync(path.join(f.dir, 'config.json'), JSON.stringify({ ...f.config, readbackBarrier: true }));
    const cancellable = start('cancellable'); await wait(() => starts().length === before + 1 || cancellable.done);
    assert.equal(starts().length, before + 1); cancellable.child.kill('SIGTERM');
    assert.notEqual(await cancellable.closed, 0); assert.equal(fs.existsSync(cancellable.out), false); assert.deepEqual(permits(), []);
  } finally {
    for (const event of starts()) release(event.pid);
    for (const record of children) if (!record.done) record.child.kill('SIGTERM');
    await Promise.all(children.map(record => record.closed)); fs.rmSync(foreignLock, { recursive: true });
  }
  returned(f);
  fs.writeFileSync(path.join(f.dir, 'config.json'), JSON.stringify(f.config));
  // Exercise the repository's actual controller; take must not receive the
  // placement-file flag that is supported only by wait-pool.
  f.env.RES_COMMAND = fileURLToPath(new URL('../res/res', import.meta.url));
  const actualOut = path.join(f.dir, 'actual-controller.txt');
  const actual = spawnSync(process.execPath, [script, 'fetch-artifact', '--manifest', manifestFile, '--name', 'build/result.txt', '--out', actualOut], { env: f.env, encoding: 'utf8', timeout: 60000 });
  assert.equal(actual.status, 0, actual.stdout + actual.stderr);
  assert.equal(JSON.parse(actual.stdout.trim().split('\n').at(-1)).readbackAdmission, 'light-slot');
  assert.deepEqual(fs.readdirSync(path.join(f.shared, 'locks')), []);
  console.log('PASS busy host light slot uses two bounded readbacks; third waits; disk floor and cancellation release permits');
}

async function treePlacementScenarios() {
  const f = fixture({ canonical: true, preferSlot: true, diskCosts: true, inputPlacement: true, treeFree: { primary: 80, secondary: 160 } });
  fs.appendFileSync(path.join(f.shared, 'resources.tsv'), 'devbox-cn-5\tremote\topen\t-\tfirst alice@192.0.2.1 caps=node\n');
  const secondary = path.join(f.dir, 'secondary');
  fs.writeFileSync(path.join(f.shared, 'machine.conf'), `DEVBOX_TREE_PLACEMENT.192.0.2.1=1\nDEVBOX_EXTRA_ROOTS.192.0.2.1=${secondary}\n`);
  const first = await run(f, ['--prefer-host', '192.0.2.1']); ok(first); returned(f);
  const cold = first.summary.shards[0].attempts[0];
  assert.equal(cold.treeRoot, secondary); assert.equal(cold.treeState, 'cold-new');
  assert.equal(cold.placementScores.length, 2);
  assert.equal(cold.phaseTimings.treeRoot, secondary);
  assert.ok(cold.phaseTimings.substeps.sourceTransferIn.treePlacement >= 0);
  fs.mkdirSync(path.join(cold.workspace, 'build'), { recursive: true });
  fs.writeFileSync(path.join(cold.workspace, 'build', 'warm-cache'), 'keep');
  f.config.treeFree = { primary: 400, secondary: 60 }; fs.writeFileSync(path.join(f.dir, 'config.json'), JSON.stringify(f.config));
  const reused = await run(f, ['--prefer-host', '192.0.2.1', '--warm-cost', '300s']); ok(reused); returned(f);
  const warm = reused.summary.shards[0].attempts[0];
  assert.equal(warm.treeRoot, secondary); assert.equal(warm.treeState, 'warm'); assert.deepEqual(warm.placementScores, []);
  assert.equal(warm.inputPlan.slots[cold.slot].warm, true, 'a registered secondary workspace is still a warm input');
  assert.equal(warm.diskCosts[cold.slot], 0); assert.equal(warm.treeAffinity.slot, cold.slot);
  assert.equal(fs.readFileSync(path.join(warm.workspace, 'build/warm-cache'), 'utf8'), 'keep');
  const explicit = await run(f, ['--prefer-slot', 'devbox-cn-5', '--prefer-host', '192.0.2.1']); ok(explicit); returned(f);
  assert.equal(explicit.summary.shards[0].slot, 'devbox-cn-5');
  const newest = await run(f, ['--prefer-host', '192.0.2.1']); ok(newest); returned(f);
  assert.equal(newest.summary.shards[0].slot, 'devbox-cn-5');
  const wait = f.events().filter(event => event.op === 'acquire-call').at(-1);
  assert.ok(wait.args.includes('--prefer-slot')); assert.equal(wait.args[wait.args.indexOf('--prefer-slot') + 1], 'devbox-cn-5');
  assert.equal(wait.args[0], 'wait-pool');
  const occupied = path.join(f.shared, 'locks/devbox-cn-5.d'); fs.mkdirSync(occupied); fs.writeFileSync(path.join(occupied, 'info'), 'by\tfixture-foreign\npid\t1\n');
  const fallback = await run(f, ['--prefer-host', '192.0.2.1']); ok(fallback);
  assert.equal(fallback.summary.shards[0].slot, 'devbox-cn-1');
  fs.rmSync(occupied, { recursive: true }); returned(f);
  const primary = JSON.parse(fs.readFileSync(path.join(f.shared, 'devbox-hosts.json')))['192.0.2.1'].root;
  const map = JSON.parse(fs.readFileSync(path.join(primary, 'wt-map.json')));
  assert.equal(Object.values(map.slots[cold.slot])[0].treeRoot, secondary);
  assert.ok(fs.existsSync(path.join(primary, 'repos/fixture')) && fs.existsSync(path.join(primary, 'shared')) && fs.existsSync(path.join(primary, 'runs')));
  assert.deepEqual(fs.readdirSync(secondary), ['wt']);
  console.log('PASS fake SSH placement, score receipts, existing-tree reuse, warm cache, newest warm slot hint and primary-only shared state');

  const legacy = fixture({ preferSlot: true, diskCosts: true, assertLegacyWire: true, legacyScripts: remoteScripts });
  ok(await run(legacy)); returned(legacy);
  fs.writeFileSync(path.join(legacy.shared, 'machine.conf'), 'DEVBOX_TREE_PLACEMENT.192.0.2.1=0\nDEVBOX_EXTRA_ROOTS.192.0.2.1=/unused/root\n');
  ok(await run(legacy)); returned(legacy);
  assert.ok(!legacy.events().some(event => ['tree-list', 'tree-place'].includes(event.op)));
  console.log('PASS absent/disabled config sends identical legacy Python SSH commands and no treeConfig payload');
}

async function submodulePinScenarios() {
  const f = fixture(), pins = makeSubmoduleFixture(path.join(f.dir, 'pin-refresh'));
  f.repo = pins.repo;
  git(pins.repo, 'config', '--file', '.gitmodules', 'submodule.engine.url', 'git@unreachable.invalid:fleet/engine.git');
  git(path.join(pins.repo, 'engine'), 'config', '--file', '.gitmodules', 'submodule.nested.url', '../leaf.git');
  git(path.join(pins.repo, 'engine'), 'commit', '-qam', 'canonical nested origin');
  git(pins.repo, 'commit', '-qam', 'canonical engine origin');
  const initialCommand = 'test "$(cat engine/version)" = local-engine && test "$(cat engine/nested/payload)" = leaf';
  const registry = path.join(f.shared, 'resources.tsv');
  fs.writeFileSync(registry, fs.readFileSync(registry, 'utf8').replaceAll('bob@192.0.2.2', 'alice@192.0.2.1'));
  const args = ['--submodules', '--shards', '2'];
  async function runOnBothSlots(phase, command) {
    // A fast warm shard can return its slot before the second shard acquires.
    // Keep both leases until both commands have checked their pins.
    const prefix = "'" + path.join(f.dir, phase).replaceAll("'", "'\\''") + "'";
    const rendezvous = `touch ${prefix}-{shard} && i=0; while [ ! -f ${prefix}-1 ] || [ ! -f ${prefix}-2 ]; do i=$((i+1)); [ "$i" -lt 600 ] || exit 9; sleep 0.05; done`;
    const result = await run(f, args, `${command} && { ${rendezvous}; }`);
    ok(result); returned(f);
    assert.equal(new Set(result.summary.shards.map(shard => shard.slot)).size, 2);
    return result;
  }
  await runOnBothSlots('initial', initialCommand);
  const roots = f.events().filter(event => event.op === 'checkout').map(event => event.workspace);
  assert.equal(new Set(roots).size, 2);
  const sources = [path.join(pins.repo, 'engine'), path.join(pins.repo, 'engine/nested')];
  const stores = new Map();
  for (const [index, root] of roots.entries()) {
    for (const relative of ['engine', 'engine/nested']) {
      const repo = path.join(root, relative);
      const alt = git(repo, 'rev-parse', '--path-format=absolute', '--git-path', 'objects/info/alternates');
      const store = path.dirname(fs.readFileSync(alt, 'utf8').trim());
      stores.set(relative, store);
      // Keep the old pin usable while replaying both generations of legacy clones.
      git(repo, 'repack', '-a', '-d');
      if (!index) fs.unlinkSync(alt);
      else {
        const stale = path.join(f.dir, 'stale-' + relative.replaceAll('/', '-'));
        git(f.dir, 'clone', '--mirror', store, stale);
        fs.writeFileSync(alt, path.join(stale, 'objects') + '\n');
      }
    }
  }
  function advance(value) {
    fs.writeFileSync(path.join(sources[1], 'payload'), value);
    git(sources[1], 'commit', '-qam', value);
    fs.writeFileSync(path.join(sources[0], 'version'), value);
    git(sources[0], 'commit', '-qam', value);
    git(pins.repo, 'commit', '-qam', value);
    return `test "$(git rev-parse HEAD)" = ${git(pins.repo, 'rev-parse', 'HEAD')} && test "$(git -C engine rev-parse HEAD)" = ${git(sources[0], 'rev-parse', 'HEAD')} && test "$(git -C engine/nested rev-parse HEAD)" = ${git(sources[1], 'rev-parse', 'HEAD')} && test "$(cat engine/version)" = ${value} && test "$(cat engine/nested/payload)" = ${value}`;
  }
  const command = advance('cached-pin');
  for (const [index, relative] of ['engine', 'engine/nested'].entries()) {
    const pin = git(sources[index], 'rev-parse', 'HEAD');
    git(f.dir, '--git-dir=' + stores.get(relative), 'fetch', '--no-write-fetch-head', sources[index], pin + ':refs/devbox-run/' + pin);
    for (const root of roots) assert.throws(() => git(path.join(root, relative), 'cat-file', '-e', pin + '^{commit}'));
  }
  const cached = await runOnBothSlots('cached', command);
  assert.ok(cached.summary.shards.every(shard => !(shard.attempts[0].submoduleBundleBytes || 0)), 'cached store pins need no bundle upload');
  for (const root of roots) for (const [index, relative] of ['engine', 'engine/nested'].entries()) {
    assert.equal(git(path.join(root, relative), 'rev-parse', 'HEAD'), git(sources[index], 'rev-parse', 'HEAD'));
  }
  const updates = f.events().filter(event => event.op === 'submodule').length;
  ok(await run(f, args, command)); returned(f);
  assert.equal(f.events().filter(event => event.op === 'submodule').length, updates, 'clean same-pin reuse stays upload/checkout-free');
  // The caller origin can change from SSH to a local mirror without splitting stores.
  git(sources[0], 'remote', 'set-url', 'origin', path.join(f.dir, 'local-mirror'));
  const mirrored = await run(f, args, command); ok(mirrored); returned(f);
  assert.ok(mirrored.summary.shards.every(shard => !(shard.attempts[0].submoduleBundleBytes || 0)));
  assert.equal(f.events().filter(event => event.op === 'submodule').length, updates);
  const moduleRoot = path.dirname([...stores.values()][0]);
  const primary = JSON.parse(fs.readFileSync(path.join(f.shared, 'devbox-hosts.json')))['192.0.2.1'].root;
  assert.equal(fs.realpathSync(moduleRoot), fs.realpathSync(path.join(primary, 'repos/submodules')), 'both real cases feed the primary-root store, not a slot-local cache');
  assert.equal(fs.readdirSync(moduleRoot, { withFileTypes: true }).filter(entry => entry.isDirectory()).length, 2);
  const canonical = await storeIdentity(sources[0], undefined, undefined, 'git@unreachable.invalid:fleet/engine.git');
  assert.equal(path.basename(stores.get('engine')), canonical);
  assert.equal(await storeIdentity(sources[0], undefined, undefined, 'ssh://git@UNREACHABLE.invalid/fleet/engine.git'), canonical);
  assert.equal(submoduleOrigin('../leaf.git', 'git@unreachable.invalid:fleet/engine.git', pins.repo), 'git@unreachable.invalid:fleet/leaf.git');
  assert.equal(submoduleOrigin('../leaf.git', 'ssh://git@unreachable.invalid/fleet/engine.git', pins.repo), 'ssh://git@unreachable.invalid/fleet/leaf.git');
  assert.equal(submoduleOrigin('../leaf.git', '/fixtures/engine.git', pins.repo), '/fixtures/leaf.git');
  assert.equal(submoduleOrigin('../leaf.git', undefined, '/fixtures/engine'), '/fixtures/leaf.git');
  assert.equal(path.basename(stores.get('engine/nested')), await storeIdentity(sources[1], undefined, undefined, 'git@unreachable.invalid:fleet/leaf.git'));
  const uploaded = await run(f, args, advance('uploaded-pin')); ok(uploaded); returned(f);
  assert.ok(uploaded.summary.shards.some(shard => shard.attempts[0].submoduleBundleBytes > 0), 'new pins still use the bundle path');
  const data = { root:primary, slot:path.basename(roots[0]), slotRepository:JSON.parse(fs.readFileSync(path.join(roots[0],'.devbox-run.json'))).repository,
    workspace: roots[0], parent: '', relative: 'engine', name: 'engine', repository: stores.get('engine'), commit: 'f'.repeat(40) };
  const invoke = () => spawnSync('python3', ['-c', remoteScripts.submodule, Buffer.from(JSON.stringify(data)).toString('base64')], { env: f.env, encoding: 'utf8' });
  const before = git(path.join(roots[0], 'engine'), 'rev-parse', 'HEAD');
  const absent = invoke();
  assert.notEqual(absent.status, 0); assert.match(absent.stderr, /submodule store missing pin/);
  assert.equal(git(path.join(roots[0], 'engine'), 'rev-parse', 'HEAD'), before);
  advance('retry-pin');
  data.commit = git(sources[0], 'rev-parse', 'HEAD');
  git(f.dir, '--git-dir=' + data.repository, 'fetch', '--no-write-fetch-head', sources[0], data.commit + ':refs/devbox-run/' + data.commit);
  git(roots[0], 'fetch', '--no-recurse-submodules', '--no-write-fetch-head', pins.repo, 'HEAD');
  git(roots[0], 'reset', '--hard', git(pins.repo, 'rev-parse', 'HEAD'));
  const clone = path.join(roots[0], 'engine');
  const refLock = git(clone, 'rev-parse', '--path-format=absolute', '--git-path', 'refs/devbox-run/' + data.commit + '.lock');
  fs.mkdirSync(path.dirname(refLock), { recursive: true }); fs.writeFileSync(refLock, 'fixture contention');
  const failed = invoke();
  assert.notEqual(failed.status, 0); assert.match(failed.stderr, /submodule slot pin import failed/);
  assert.equal(git(clone, 'rev-parse', 'HEAD'), before);
  fs.unlinkSync(refLock);
  assert.equal(invoke().status, 0, 'retry after ref contention imports/checks out the pin');
  assert.equal(invoke().status, 0, 'repeated import is idempotent');
  f.config.moduleVerifyMissing = 'once';
  fs.writeFileSync(path.join(f.dir, 'config.json'), JSON.stringify(f.config));
  const recovered = await run(f, ['--submodules'], advance('refeed-pin')); ok(recovered); returned(f);
  assert.equal(recovered.summary.shards[0].attempts[0].submoduleFullRefeeds, 1);
  const blocked = fixture({ moduleVerifyMissing: 'always' });
  const blockedPins = makeSubmoduleFixture(path.join(blocked.dir, 'modules')); blocked.repo = blockedPins.repo;
  const missing = await run(blocked, ['--submodules'], blockedPins.command);
  assert.notEqual(missing.code, 0); returned(blocked);
  assert.match(missing.stdout + missing.stderr, /submodule store missing pin after full refeed/);
  assert.equal(missing.summary.shards[0].attempts[0].submoduleFullRefeeds, 1);
  assert.equal(blocked.events().filter(event => event.op === 'bundle').length, 3, 'parent, module, then one full module refeed');
  assert.ok(!blocked.events().some(event => ['submodule', 'run'].includes(event.op)), 'unverified store never reaches checkout or command');
  console.log('PASS cached and newly bundled nested pins refresh two legacy slot clones offline; canonical declarations survive mirror origins and relative nested URLs');
  console.log('PASS missing store and failed slot import diagnostics preserve HEAD; retry and duplicate succeed');
  console.log('PASS post-feed missing pin replays one full bundle; persistent failure never starts checkout or command');
}

async function dynamicProbeScenarios() {
  const host = '192.0.2.1';
  for (const pinned of [false, true]) {
    const f = fixture({ dynamic: true, canonical: true });
    const cache = path.join(f.shared, 'devbox-hosts.json');
    const root = path.join(f.dir, 'registered', 'devbox-run');
    const registry = path.join(f.shared, 'resources.tsv');
    if (pinned) fs.writeFileSync(registry, fs.readFileSync(registry, 'utf8').trimEnd() + ` root=${root}\n`);
    const stale = { root: path.join(f.dir, 'old', 'devbox-run'), user: 'alice', cores: 8,
      freeGiB: 90, probedAt: new Date(Date.now() - 3601000).toISOString() };
    fs.writeFileSync(cache, JSON.stringify({ [host]: stale }));
    const facts = () => JSON.parse(fs.readFileSync(cache))[host];
    const metrics = path.join(f.shared, 'devbox-metrics', `${host}.json`);
    fs.mkdirSync(path.dirname(metrics));
    fs.writeFileSync(metrics, JSON.stringify({ at: Date.now()/1000, cores: 8, load5: 1, memAvailableGiB: 24, freeGiB: 100 }));
    const row = readRegistry(f.shared, 'devbox-cn')[0];
    assert.equal(row.root, pinned ? root : stale.root);
    assert.equal(row.registeredRoot, pinned ? root : null);
    const probes = () => f.events().filter(event => event.op === 'probe');
    const first = await run(f); ok(first); returned(f);
    const order = f.events().map(event => event.op);
    assert.ok(order.includes('probe') && order.indexOf('probe') < order.indexOf('take'), 'refresh stale facts before admission even with fresh metrics');
    assert.equal(probes().length, 1);
    assert.ok(Date.parse(facts().probedAt) > Date.parse(stale.probedAt));
    assert.equal(facts().root, pinned ? root : path.join(f.dir, 'remote', host, 'data00', 'alice', 'devbox-run'));

    const fresh = facts();
    ok(await run(f)); returned(f);
    assert.equal(probes().length, 1, 'fresh facts avoid a new hardware probe');

    fs.writeFileSync(cache, JSON.stringify({ [host]: { ...fresh, probedAt: stale.probedAt } }));
    fs.writeFileSync(f.env.DEVBOX_FIXTURE, JSON.stringify({ ...f.config, probeFailure: true }));
    const failedRefresh = await run(f); ok(failedRefresh); returned(f);
    assert.match(failedRefresh.stderr, /refresh unavailable, retaining last-known facts/);
    assert.equal(probes().length, 2);
    assert.equal(facts().probedAt, stale.probedAt, 'failure does not extend fact freshness');
    assert.equal(facts().cores, fresh.cores);
    assert.equal(facts().root, fresh.root);
    assert.ok(facts().retryProbeAfter > Date.now());
    ok(await run(f)); returned(f);
    assert.equal(probes().length, 2, 'new run honors failure backoff');
  }
  console.log('PASS dynamic runner: hourly hardware refresh with fresh admission metrics, registered/cache roots, failure fallback and backoff');
}

async function registryScopeScenarios() {
  for (const pool of ['devbox-cn', 'devbox-cn-light']) {
    const f = fixture({ dynamic: true, canonical: true });
    const linux = '192.0.2.1', darwin = 'mac-mini.fixture.local', oppositeHost = '192.0.2.2';
    const opposite = pool === 'devbox-cn' ? 'devbox-cn-light-2' : 'devbox-cn-2';
    fs.appendFileSync(path.join(f.shared, 'resources.tsv'), [
      `mini2-exec-1\tremote\topen\t-\tmini@${darwin} os=darwin`,
      `devbox-host-mac\tremote\tnever\t-\tmini@${darwin} os=darwin`,
      `${opposite}\tremote\topen\t-\tbob@${oppositeHost} caps=node`,
      '',
    ].join('\n'));
    // Replace only this fixture's catalog command. A mixed old/incorrect res
    // still reaches the real runner, with every SSH operation recorded by the shim.
    f.runner = path.join(f.dir, 'devbox-run.mjs');
    fs.copyFileSync(script, f.runner);
    fs.symlinkSync(path.join(path.dirname(script), 'lib'), path.join(f.dir, 'lib'), 'dir');
    fs.mkdirSync(path.join(f.dir, 'res'));
    fs.symlinkSync(path.join(path.dirname(script), 'res', 'devbox_disk.py'), path.join(f.dir, 'res', 'devbox_disk.py'));
    const extra = [
      { slot: 'mini2-exec-1', kind: 'remote', policy: 'open', dynamic: true, host: darwin, user: 'mini', target: `mini@${darwin}` },
      { slot: 'heavy-build', kind: 'slot', policy: 'open', dynamic: true, host: darwin, user: 'mini', target: `mini@${darwin}` },
      { slot: 'devbox-cn-mac-1', kind: 'remote', policy: 'open', dynamic: true, host: darwin, user: 'mini', target: `mini@${darwin}` },
      { slot: 'devbox-cn-first-1', kind: 'remote', policy: 'open', dynamic: true, host: '192.0.2.3', user: 'nobody', target: 'nobody@192.0.2.3' },
      { slot: opposite, kind: 'remote', policy: 'open', dynamic: true, host: oppositeHost, user: 'bob', target: `bob@${oppositeHost}` },
    ].map(row => ({ ...row, caps: [], resolverOnly: false }));
    fs.writeFileSync(path.join(f.dir, 'res', 'res'), `#!${process.execPath}
const args=process.argv.slice(2);
const result=require('node:child_process').spawnSync(${JSON.stringify(f.config.realRes)},args,{encoding:'utf8'});
process.stderr.write(result.stderr || '');
if(result.status===0 && args[0]==='devbox-registry') console.log(JSON.stringify([...JSON.parse(result.stdout),...${JSON.stringify(extra)}]));
else process.stdout.write(result.stdout || '');
process.exit(result.status ?? 1);
`, { mode: 0o755 });
    const result = await run(f, ['--pool', pool]); ok(result); returned(f);
    assert.equal(result.summary.shards[0].host, linux);
    const events = f.events();
    assert.ok(events.some(event => event.op === 'probe' && event.host === linux));
    assert.ok(events.every(event => !event.host || event.host === linux), 'foreign pool, Darwin and mismapped targets see no SSH');
  }
  console.log('PASS both runner pools ignore mixed-catalog foreign rows before probing or running');
}

async function dynamicScenarios() {
  const f = fixture({ dynamic: true });
  const r = await run(f, ['--cores', '2', '--mem-gib', '4']); ok(r); returned(f);
  assert.match(r.summary.shards[0].slot, /^devbox-cn-first-[1-9]\d*$/);
  assert.equal(r.summary.shards[0].attempts[0].cpus, 2);
  assert.equal(readRegistry(f.shared, 'devbox-cn-light').some(row => row.slot === r.summary.shards[0].slot), true);
  const cold = fixture({ dynamic: true, ioMetrics: { load1: 0, io_some_avg10: 0, io_some_avg60: 0, io_full_avg10: 0 } });
  const protectedRun = await run(cold, ['--profile', 'browser-cold', '--cores', '1']);
  ok(protectedRun); returned(cold);
  assert.equal(protectedRun.summary.profile, 'browser-cold');
  assert.equal(protectedRun.summary.shards[0].attempts[0].profile, 'browser-cold');
  const legacy = fixture();
  const refused = await run(legacy, ['--profile', 'browser-cold']);
  assert.notEqual(refused.code, 0);
  assert.match(refused.stdout + refused.stderr, /requires matching res pool admission|no open slot/);
  assert.ok(legacy.events().every(event => event.op !== 'take' && event.op !== 'run'));
  const profileArgs = ['--project', 'fixture', '--task', 'cold', '--repo', cold.repo, '--profile', 'browser-cold'];
  for (const args of [['--shards', 'auto'], ['--workers', '1'], ['--pool', 'devbox-cn-light'], ['--parent-slot', 'devbox-cn-1'], ['--profile', 'browser-cold']])
    assert.throws(() => parseArgs([...profileArgs, ...args, '--', 'true']), /--profile/);
  const auto = fixture({ dynamic:true });
  ok(await run(auto,['--shards','auto'])); returned(auto);
  const prewarm = fixture({ dynamic:true });
  ok(await run(prewarm, ['prewarm','--host','192.0.2.1'])); returned(prewarm);
  const gc = fixture({ dynamic:true }); const initial=await run(gc); ok(initial); returned(gc);
  const ws=workspace(gc,'192.0.2.1',initial.summary.shards[0].slot), meta=path.join(ws,'.devbox-run.json');
  const record=JSON.parse(fs.readFileSync(meta)); record.lastUsed-=8*86400;fs.writeFileSync(meta,JSON.stringify(record));
  ok(await run(gc,['gc','--host','192.0.2.1'])); assert.ok(!fs.existsSync(ws)); returned(gc);
  const pending=fixture({dynamic:true,badCleanup:true}); const interrupted=await run(pending);assert.equal(interrupted.code,70);
  const lease=interrupted.summary.shards[0].slot;
  assert.match(lease,/^devbox-cn-first-/);assert.ok(fs.existsSync(path.join(pending.shared,'locks',lease+'.d')));
  assert.equal(readRegistry(pending.shared,'devbox-cn').some(row=>row.slot===lease),true);
  const source=fs.readFileSync(path.join(pending.shared,'locks',lease+'.d','info'),'utf8');assert.match(source,/remote_cleanup_required/);
  const backup=path.join(pending.shared,'resources.tsv.pre-dynamic');
  fs.writeFileSync(backup,'devbox-cn-1\tremote\topen\t-\talice@192.0.2.1 caps=node\n');
  execFileSync(process.execPath,[fileURLToPath(new URL('../devbox-host-migrate.mjs',import.meta.url)),'--registry',path.join(pending.shared,'resources.tsv'),'--rollback'],{encoding:'utf8'});
  assert.equal(readRegistry(pending.shared,'devbox-cn').find(row=>row.slot===lease)?.resolverOnly,true);
  const reject=spawnSync(pending.config.realRes,['take',lease,'--by','rollback-test','--project','fixture','--for','test','--pid',String(process.pid)],{env:pending.env,encoding:'utf8'});
  assert.equal(reject.status,3);
  console.log('PASS dynamic runner: actual allocator, opaque IDs, reservation CPU budget, prewarm, GC and retained cleanup');
}

async function lfsSlotScenario() {
  const f = fixture(), bytes = Buffer.alloc(200000, 'lfs content ');
  const oid = createHash('sha256').update(bytes).digest('hex');
  fs.writeFileSync(path.join(f.repo, '.gitattributes'), '*.bin filter=lfs\n');
  fs.writeFileSync(path.join(f.repo, 'model.bin'), `version https://git-lfs.github.com/spec/v1\noid sha256:${oid}\nsize ${bytes.length}\n`);
  git(f.repo, 'add', '.'); git(f.repo, 'commit', '-qm', 'LFS pointer');
  fs.writeFileSync(path.join(f.repo, 'model.bin'), bytes);
  const command = `python3 -c "import hashlib;print('OID',hashlib.sha256(open('model.bin','rb').read()).hexdigest())"`;
  for (const sentFiles of [1, 0]) {
    const result = await run(f, ['--ref', 'worktree'], command); ok(result); returned(f);
    assert.ok(result.stdout.includes('OID ' + oid), 'the command reads the content');
    assert.deepEqual(result.summary.shards[0].attempts[0].lfs, { files: 1, bytes: bytes.length, sentFiles, sentBytes: sentFiles * bytes.length });
    assert.match(result.stdout, sentFiles ? /LFS content: 0 files kept .* 1 sent/ : /LFS content: 1 files kept .* 0 sent/);
  }
  assert.equal(f.events().filter(event => event.op === 'lfs').length, 1);
  assert.equal(f.events().filter(event => event.op === 'patch').length, 0);
  // The runner reads the content line and the JSON records from one checkout, and warns about a filling quarantine.
  const ws = workspace(f), nested = path.join(ws, 'deps/a'), store = path.join(ws, '../../../../nested-quarantine');
  fs.mkdirSync(nested, { recursive: true }); git(nested, 'init', '-q'); fs.writeFileSync(path.join(nested, 'only'), 'unique'); git(nested, 'add', '.'); git(nested, 'commit', '-qm', 'unique');
  fs.mkdirSync(store, { mode: 0o700 });
  for (let i = 0; i < 6; i++) { fs.mkdirSync(path.join(store, `old-${i}/payload`), { recursive: true }); fs.writeFileSync(path.join(store, `old-${i}/source.json`), '{"bytes":1}'); }
  const pin = ['--ref', 'worktree', '--exclude-host', '192.0.2.2'];
  const both = await run(f, pin, command + ' && test ! -e deps'); ok(both); returned(f);
  const attempt = both.summary.shards[0].attempts[0];
  assert.equal(attempt.lfs.sentFiles, 0); assert.deepEqual(attempt.nestedRepositories.map(row => row.action), ['quarantined']);
  assert.ok(attempt.slotHygiene.untracked.length); assert.match(both.stdout, /WARNING: .*nested-quarantine on 192\.0\.2\.1 is over half full: 7 of 12 entries/);
  // Marked dirty, repaired, and used again without sending the content a second time.
  const left = path.join(ws, 'left'); fs.mkdirSync(left); fs.writeFileSync(path.join(left, 'a'), 'a'); fs.symlinkSync(path.join(f.repo, '.git'), path.join(left, '.git'));
  const refused = await run(f, pin); assert.notEqual(refused.code, 0); assert.equal(refused.summary.shards[0].attempts[0].dirtySlot.total, 1);
  fs.unlinkSync(path.join(left, '.git'));
  const repaired = spawnSync(process.execPath, [script, 'repair-slot', '--slot', 'devbox-cn-1'], { env: f.env, encoding: 'utf8' });
  assert.equal(repaired.status, 0, repaired.stdout + repaired.stderr); assert.match(repaired.stdout, /over half full/);
  const after = await run(f, pin, command); ok(after); returned(f); assert.ok(after.stdout.includes('OID ' + oid));
  assert.equal(after.summary.shards[0].attempts[0].lfs.sentFiles, 0); assert.equal(f.events().filter(event => event.op === 'lfs').length, 1);
  console.log('PASS runner sends LFS content to a slot once and records what it kept');
}

async function reviewRegressions() {
  for(const mode of ['success','retirement-failure','acquisition-failure']) {
    const retirementFailure=mode==='retirement-failure', retirementAcquireFailure=mode==='acquisition-failure';
    const f=fixture({dynamic:true});
    const saved=await run(f,['--artifact','build/result.txt','--artifact-fetch','manifest'],'mkdir -p build && printf retained > build/result.txt');ok(saved);returned(f);
    const receipt=JSON.parse(fs.readFileSync(saved.summary.shards[0].attempts[0].artifactManifest));
    fs.writeFileSync(path.join(f.dir,'config.json'),JSON.stringify({...f.config,retirementRace:true,retirementFailure,retirementAcquireFailure}));
    const retired=spawnSync(process.execPath,[script,'retire-artifacts','--receipt',receipt.run,'--host',receipt.host],{env:f.env,encoding:'utf8',timeout:30000});
    assert.equal(retired.status,mode==='success'?0:1,retired.stdout+retired.stderr);
    if(retirementFailure)assert.match(retired.stderr,/fixture retirement failure/);
    const returnedLease=f.events().filter(e=>e.op==='return'&&e.by?.startsWith('artifact-retire-')).at(-1);
    assert.equal(returnedLease?.slot,'devbox-cn-first-2','new ordinal returned on success and failure');
    assert.ok(fs.existsSync(path.join(f.shared,'locks','devbox-cn-first-1.d')),'rival hold preserved');
    assert.ok(!fs.existsSync(path.join(f.shared,'locks','devbox-cn-first-2.d')),'retirement hold released');
    const release=spawnSync(f.config.realRes,['return','devbox-cn-first-1','--by','fixture-retirement-rival'],{env:f.env,encoding:'utf8'});
    assert.equal(release.status,0,release.stderr);returned(f);
  }
  const f=fixture({dynamic:true});
  const saved=await run(f,['--artifact','build/result.txt','--artifact-fetch','manifest'],'mkdir -p build && printf retained > build/result.txt');ok(saved);returned(f);
  const manifest=saved.summary.shards[0].attempts[0].artifactManifest, lease='devbox-cn-first-22';
  const owner={slot:lease,by:'fixture-readback-holder',pid:String(process.pid),host:os.hostname(),start:String(Math.floor(Date.now()/1000)-1000)};
  const dir=path.join(f.shared,'locks',lease+'.d');fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir,'info'),Object.entries({...owner,claim_kind:'HEAVY',claim_cores:'1',claim_mem:'1',claim_disk:'20'}).map(([k,v])=>k+'\t'+v+'\n').join(''));
  fs.mkdirSync(path.join(f.shared,'devbox-reservations'),{recursive:true});
  fs.writeFileSync(path.join(f.shared,'devbox-reservations','192.0.2.1.json'),JSON.stringify([[Date.now()/1000-1000,1,1,20,owner]]));
  fs.writeFileSync(path.join(f.shared,'machine.conf'),'DEVBOX_MAX_CLAIMS=1\n');
  fs.writeFileSync(path.join(f.dir,'config.json'),JSON.stringify({...f.config,readbackDiskGiB:60}));
  const out=path.join(f.dir,'readback.txt');
  const refused=spawnSync(process.execPath,[script,'fetch-artifact','--manifest',manifest,'--name','build/result.txt','--out',out],{env:f.env,encoding:'utf8',timeout:30000});
  assert.equal(refused.status,1,refused.stdout+refused.stderr);assert.match(refused.stderr,/disk floor/);
  assert.ok(!fs.existsSync(out),'persistent reservations prevent artifact publication below disk floor');
  assert.ok(fs.existsSync(dir),'active foreign dynamic holder preserved');fs.rmSync(dir,{recursive:true});
  console.log('PASS review regressions: newly allocated retirement IDs returned on success/failure; old active dynamic reservations enforce readback disk floor');
}

async function parentSlotScenario() {
  const f = fixture(), slot = 'devbox-cn-2', by = 'package-wrapper';
  const lock = path.join(f.shared, 'locks', `${slot}.d`), handoff = path.join(f.dir, 'handoff');
  fs.mkdirSync(lock);
  const info = path.join(lock, 'info');
  const fields = { by, pid: process.pid, host: os.hostname(), project: 'fixture' };
  const writeHold = task => fs.writeFileSync(info, Object.entries({ ...fields, task }).map(([k,v]) => `${k}\t${v}\n`).join(''));
  const flags = ['--parent-slot', slot, '--parent-by', by, '--handoff-file', handoff];
  writeHold('other-task');
  const rejected = await run(f, flags);
  assert.match(rejected.stderr, /parent slot is not held by this wrapper for this task/);
  assert.ok(fs.existsSync(info));
  assert.ok(!fs.existsSync(handoff));

  writeHold('scenario');
  const placed = await run(f, flags, 'test -f source.txt');
  ok(placed);
  assert.equal(placed.summary.shards[0].slot, slot);
  assert.ok(fs.existsSync(handoff));
  assert.ok(!f.events().some(e => e.op === 'acquire-call'), 'no second admission');
  assert.ok(f.events().some(e => e.op === 'return' && e.slot === slot && e.by === by));
  returned(f);
}

async function toolchainScenarios() {
  const clang = { path: '/opt/llvm/bin/clang++', version: 'clang version 14.0.6' };
  const f = fixture({ realPlacement: true, toolchains: { '192.0.2.2': clang } });
  const tsv = path.join(f.shared, 'resources.tsv');
  fs.writeFileSync(tsv, fs.readFileSync(tsv, 'utf8').replace('first alice@192.0.2.1 caps=node', 'first alice@192.0.2.1 caps=node,cxx'));
  ok(await run(f, ['--need', 'cxx', '--prefer-host', '192.0.2.1']));
  assert.deepEqual(f.events().filter(event => event.op === 'run').map(event => event.host), ['192.0.2.2'], 'incapable preferred host is skipped');
  const fact = slot => JSON.parse(execFileSync(f.config.realRes, ['slot-host', slot], { env: f.env }));
  assert.ok(!fact('devbox-cn-1').caps.includes('cxx'), 'registry text cannot fake probe-derived cxx');
  assert.deepEqual(fact('devbox-cn-2').tools['clang++'], clang);
  assert.ok(fact('devbox-cn-2').caps.includes('cxx'));
  ok(await run(f, ['--pool', 'devbox-cn-light', '--need', 'cxx']));
  assert.equal(f.events().filter(event => event.op === 'toolchains').length, 2, 'fresh host facts reused by light pool');
  const cache = path.join(f.shared, 'devbox-toolchains.json');
  const facts = JSON.parse(fs.readFileSync(cache, 'utf8'));
  facts['192.0.2.2'].probedAt -= 3601;
  fs.writeFileSync(cache, JSON.stringify(facts));
  assert.ok(!fact('devbox-cn-2').caps.includes('cxx'), 'expired observation cannot place cxx work');
  returned(f);

  const failing = fixture();
  const compiler = `printf '%s\\n' 'not ok 1 - native test setup' "  error: 'spawnSync clang++ ENOENT'" 'ok 2 - pure JS' '1..2' '# fail 1'`;
  const infra = await run(failing, [], compiler + '; exit 1');
  assert.equal(infra.code, 1, infra.stdout + infra.stderr);
  const typed = { code: 'ENOENT', tools: ['clang++'] };
  for (const result of [infra.summary, infra.summary.shards[0], infra.summary.shards[0].attempts[0]]) {
    assert.equal(result.outcome, 'infra');
    assert.equal(result.reason, 'missing-toolchain');
    assert.deepEqual(result.toolchain, typed);
  }
  const mixed = await run(failing, [], compiler + "; printf '%s\\n' 'not ok 3 - assertion failed'; exit 1");
  assert.equal(mixed.summary.outcome, 'command-failed');
  const success = await run(failing, [], compiler);
  assert.equal(success.summary.outcome, 'success');
  returned(failing);
  console.log('PASS observed compiler placement and typed missing-toolchain results');
}

async function employeeDiskReserveScenarios() {
  const reserve = "printf '%s\\n' 'DEVBOX_INFRA employee_disk_reserve' >&2; exit 75";
  const outcome = result => result.summary.shards[0].attempts;
  const first = '192.0.2.1', second = '192.0.2.2';
  const recovered = fixture();
  const pass = await run(recovered, [], `case "$PWD" in */devbox-cn-1) ${reserve};; esac; exit 0`);
  ok(pass);
  assert.equal(pass.summary.outcome, 'success');
  assert.equal(pass.summary.shards[0].flaky, false);
  assert.deepEqual(outcome(pass).map(row => [row.host, row.outcome, row.reason]), [
    [first, 'infra', 'employee_disk_reserve'], [second, 'success', undefined],
  ]);
  const events = recovered.events();
  assert.ok(events.findIndex(e => e.op === 'return' && e.slot === 'devbox-cn-1') <
    events.findIndex(e => e.op === 'take' && e.slot === 'devbox-cn-2'));
  returned(recovered);

  const repeated = fixture();
  const blocked = await run(repeated, ['--rerun-on-fail'], reserve);
  assert.equal(blocked.code, 75, blocked.stdout + blocked.stderr);
  assert.deepEqual(outcome(blocked).map(row => row.host), [first, second]);
  for (const row of [blocked.summary, blocked.summary.shards[0], ...outcome(blocked)]) {
    assert.equal(row.outcome, 'infra');
    assert.equal(row.reason, 'employee_disk_reserve');
  }
  returned(repeated);

  const unavailable = fixture();
  fs.mkdirSync(path.join(unavailable.shared, 'locks', 'devbox-cn-2.d'));
  fs.writeFileSync(path.join(unavailable.shared, 'locks', 'devbox-cn-2.d', 'info'), 'by\tother\npid\t1\n');
  const noRetry = await run(unavailable, [], reserve);
  assert.equal(noRetry.code, 75, noRetry.stdout + noRetry.stderr);
  assert.equal(noRetry.summary.reason, 'employee_disk_reserve');
  assert.deepEqual(unavailable.events().filter(e => e.op === 'run').map(row => row.host), [first]);
  assert.deepEqual(fs.readdirSync(path.join(unavailable.shared, 'locks')), ['devbox-cn-2.d']);

  const product = fixture();
  const fail = await run(product, ['--rerun-on-fail'], `case "$PWD" in */devbox-cn-1) ${reserve};; esac; exit 9`);
  assert.equal(fail.code, 9, fail.stdout + fail.stderr);
  assert.equal(fail.summary.outcome, 'command-failed');
  assert.deepEqual(outcome(fail).map(row => row.host), [first, second]);
  returned(product);

  const untyped = fixture();
  const unclassified = await run(untyped, [], "printf '%s\\n' 'HTTP 507 employee_storage_limit' >&2; exit 75");
  assert.equal(unclassified.code, 75);
  assert.equal(unclassified.summary.outcome, 'command-failed');
  assert.equal(outcome(unclassified).length, 1);
  returned(untyped);
  console.log('PASS employee reserve INFRA classification, one alternate, and ordinary failure controls');
}

async function diskGcBudgetScenarios() {
  const f = fixture({ diskGc: { free: 56, reclaim: 2 } });
  const allowed = await run(f, ['--disk-gib', '2'], 'echo product-started');
  ok(allowed); returned(f);
  assert.match(allowed.stdout, /opportunistic disk GC skipped.*free=56\.000 GiB needed=55\.000 GiB/);
  assert.match(allowed.stdout, /product-started/);
  assert.ok(!f.events().some(event => event.op === 'inventory'));

  const requiredArgs = ['--disk-gib', '4'];
  const reclaimed = await run(f, requiredArgs, 'echo product-started');
  ok(reclaimed); returned(f);
  const jobs = () => f.events().filter(event => event.op === 'gc-job').map(event => event.tree);
  assert.deepEqual(jobs(), ['id-111111111111', 'id-222222222222'], 'oldest first; no maintenance once enough space is verified');
  assert.deepEqual(reclaimed.summary.shards[0].attempts[0].diskGc, {
    host: '192.0.2.1', neededGiB: 57, freeGiB: 58, budgetSec: 180, status: 'reclaimed',
  });
  fs.unlinkSync(path.join(f.dir, 'gc-reclaimed'));
  const cached = await run(f, requiredArgs);
  ok(cached); returned(f);
  assert.match(cached.stdout, /recently checked: uncommitted edits/);
  assert.deepEqual(jobs().slice(2), ['id-222222222222'], 'new invocation does not re-lease a recently dirty tree');
  fs.unlinkSync(path.join(f.dir, 'gc-reclaimed'));
  f.config.diskGc.dirtyLastUsed = 11;
  fs.writeFileSync(path.join(f.dir, 'config.json'), JSON.stringify(f.config));
  ok(await run(f, requiredArgs)); returned(f);
  assert.deepEqual(jobs().slice(3), ['id-111111111111', 'id-222222222222'], 'reuse invalidates the dirty skip hint');

  const stalled = fixture({ diskGc: { free: 56, stall: true } });
  stalled.runner = path.join(stalled.dir, 'devbox-run.mjs');
  fs.symlinkSync(path.join(path.dirname(script), 'lib'), path.join(stalled.dir, 'lib'), 'dir');
  fs.symlinkSync(path.join(path.dirname(script), 'res'), path.join(stalled.dir, 'res'), 'dir');
  fs.writeFileSync(stalled.runner, fs.readFileSync(script, 'utf8')
    .replace('const requiredGcBudgetMs = 180000;', 'const requiredGcBudgetMs = 10000;')
    .replace('const gcRecoveryReserveMs = 45000;', 'const gcRecoveryReserveMs = 3000;'));
  const timedOut = await run(stalled, [...requiredArgs, '--queue-timeout', '0.1'], 'echo must-not-start');
  assert.equal(timedOut.code, 72, timedOut.stdout + timedOut.stderr); returned(stalled);
  const attempt = timedOut.summary.shards[0].attempts[0];
  assert.equal(attempt.diskGc.status, 'timed-out');
  assert.equal(attempt.expiredBudget, undefined);
  assert.match(attempt.error, /required disk GC budget exhausted on 192\.0\.2\.1: free=56\.000 GiB needed=57\.000 GiB/);
  assert.match(timedOut.stdout, /"exit":124,"signal":"SIGTERM","timedOut":true/);
  assert.doesNotMatch(timedOut.stdout, /must-not-start/);
  const events = stalled.events(), job = events.find(event => event.op === 'gc-job');
  const cleanup = events.findIndex(event => event.op === 'cleanup' && event.control === job.control);
  assert.ok(cleanup > events.indexOf(job) && cleanup < events.findIndex(event => event.op === 'return' && event.slot === job.slot));
  console.log('PASS devbox disk GC skips fitting requests, orders and remembers dirty trees, and reports its own timeout after cleanup');
}

async function scenarios() {
  const only = process.env.DEVBOX_TEST_CASE;
  if (!only || only === 'nested-residue') { await nestedResidueScenarios(); if (only) return; }
  if (!only || only === 'project-origin') { await projectOriginScenarios(); if (only) return; }
  if (!only || only === 'disk-gc-budget') { await diskGcBudgetScenarios(); if (only) return; }
  if (!only || only === 'employee-disk-reserve') { await employeeDiskReserveScenarios(); if (only) return; }
  if (!only || only === 'toolchains') { await toolchainScenarios(); if (only) return; }
  if (!only || only === 'parent-slot') { await parentSlotScenario(); if (only) return; }
  if (!only || only === 'lfs-slot') { await lfsSlotScenario(); if (only) return; }
  if (!only || only === 'cli-entry') { await cliEntryScenarios(); if (only) return; }
  if (!only || only === 'workers') { await workerScenarios(); if (only) return; }
  if (!only || only === 'dynamic-review') { await reviewRegressions(); if (only) return; }
  if (!only || only === 'input-root-alias') { await inputRootAliasScenario(); if (only) return; }
  if (!only || only === 'dynamic-probe') { await dynamicProbeScenarios(); if (only) return; }
  if (!only || only === 'registry-scope') { await registryScopeScenarios(); if (only) return; }
  if (!only || only === 'dynamic') { await dynamicScenarios(); if (only) return; }
  if (!only || only === 'tmpdir') {
    const f = fixture();
    const command = 'node -e '+JSON.stringify("const fs=require('fs'); const p=process.env.TMPDIR; if(!/^\\/tmp\\/dr-[a-z0-9_]{8}$/.test(p))process.exit(5); if((fs.statSync(p).mode&511)!==448)process.exit(6); fs.mkdirSync(p+'/nested'); fs.writeFileSync(p+'/nested/output','temp'); fs.symlinkSync(process.cwd(),p+'/workspace-link');");
    ok(await run(f, ['--env','TMPDIR=/a/very/long/ambient/tmpdir'], command)); returned(f);
    const controls=f.events().filter(event=>event.op==='run').map(event=>event.control);
    for (const control of controls) {
      const record=JSON.parse(fs.readFileSync(path.join(control,'tmpdir.json')));
      assert.equal(record.run,path.basename(control));
      assert.ok(!fs.existsSync(record.path),'owned TMPDIR removed after command');
    }
    assert.ok(fs.existsSync(workspace(f)),'workspace symlink target preserved');
    console.log('PASS short 0700 TMPDIR overrides ambient/explicit values and guarded cleanup preserves symlink targets');
    if (only === 'tmpdir') return;
  }
  if (!only || only === 'repo-identity-mismatch') {
    await repositoryIdentityMismatchScenario();
    if (only) return;
  }
  if (!only || only === 'shallow-snapshot') {
    await shallowSnapshotScenarios();
    await shallowSnapshotSubmoduleScenarios();
    if (only) return;
  }
  if (only === 'submodule-pin') { await submodulePinScenarios(); return; }
  if (!only) await submodulePinScenarios();
  if (only === 'trees') { await treePlacementScenarios(); return; }
  if (only === 'readback') { await artifactDirectScenarios(); await artifactResumeScenarios(); return; }
  if (only === 'artifact-direct') { await artifactDirectScenarios(); return; }
  if (only === 'overhead') { await overheadScenarios(); return; }
  if (only === 'concurrency') { await resProgressScenarios(); await projectCommandScenarios(); return; }
  if (only === 'budget') { await budgetScenarios(); return; }
  if (!only || only === 'upload-budget') { await uploadBudgetScenarios(); if (only) return; }
  if (only === 'stop-shards') { await stopShardScenarios(); return; }
  if (only === 'stop-cleanup') { await stopCleanupScenarios(); return; }
  if (only === 'cleanup-pending') { await cleanupPendingScenarios(); return; }
  if (!only) { await budgetScenarios(); await stopShardScenarios(); await stopCleanupScenarios(); await cleanupPendingScenarios(); }
  if (!only) await overheadScenarios();
  const perf = { 'project-commands':projectCommandScenarios, 'seed-allows':seedAllowanceScenarios, 'archive-cache':archiveCacheScenarios, 'run-data': dataCleanupScenarios, mux: muxScenarios, 'readback-admission': readbackAdmissionScenarios, affinity:affinityScopeScenarios, 'dead-slot':deadSlotScenarios, inputs:inputScenarios,hygiene:hygieneScenarios,credentials: credentialScenarios, 'packed-module': packedModuleRecovery, receipt: receiptScenarios, 'res-progress': resProgressScenarios, cpu: cpuScenarios, auto: autoScenarios, units: unitScenarios, prewarm: prewarmScenarios, metrics: metricScenarios, placement: placementScenarios, 'ssh-drop': sshDropScenarios };
  const baseline = ['baseline-core', 'baseline-config', 'baseline-warm', 'baseline-placement', 'baseline-artifacts', 'baseline-cleanup', 'baseline-gc', 'baseline-ssh'];
  if (only && !['baseline', 'bundle', 'ownership', ...baseline, ...Object.keys(perf)].includes(only)) throw Error('unknown devbox fixture case');
  for (const [name, scenario] of Object.entries(perf)) if (!only || only === name) await scenario();
  if (!only || only === 'baseline' || only === 'bundle') await bundleRecovery();
  if (!only || only === 'baseline' || only === 'ownership') await stopOwnership();
  if (only && only !== 'baseline' && !baseline.includes(only)) return;
  const group = name => !only || only === 'baseline' || only === name;
  if (group('baseline-core')) {
  const roots = path.join(temp, 'root-probe'), data = path.join(roots, 'data00'), home = path.join(roots, 'home');
  fs.mkdirSync(data, { recursive: true }); fs.mkdirSync(home); fs.writeFileSync(path.join(roots, 'meminfo'), 'MemTotal: 33554432 kB\n');
  const probeSource = remoteScripts.probe.replace("pathlib.Path('/data00')", `pathlib.Path(${JSON.stringify(data)})`)
    .replace("pathlib.Path(os.path.expanduser('~'))", `pathlib.Path(${JSON.stringify(home)})`)
    .replace("'/proc/meminfo'", JSON.stringify(path.join(roots, 'meminfo')));
  const probe = root => JSON.parse(execFileSync('python3', ['-c', probeSource, Buffer.from(JSON.stringify({ user: 'alice', root })).toString('base64')], { encoding: 'utf8' }));
  const registered = path.join(roots, 'registered');
  assert.equal(probe(registered).root, registered);
  assert.equal(probe().root, path.join(data, 'home/alice/devbox-run'));
  fs.rmSync(path.join(data, 'home/alice'), { recursive: true }); fs.writeFileSync(path.join(data, 'home/alice'), 'unusable directory');
  assert.equal(probe().root, path.join(data, 'alice/devbox-run'));
  fs.rmSync(path.join(data, 'alice'), { recursive: true }); fs.writeFileSync(path.join(data, 'alice'), 'unusable directory');
  assert.equal(probe().root, path.join(home, 'devbox-run'));
  console.log('PASS actual root probe: data-disk home, data-disk account, writable home fallback');

  const bootstrapHome = path.join(temp, 'bootstrap'); fs.mkdirSync(path.join(bootstrapHome, '.local/node/bin'), { recursive: true });
  fs.writeFileSync(path.join(bootstrapHome, '.local/node/bin/node'), '#!/bin/sh\necho fixture-node\n', { mode: 0o755 });
  const renderShell = env => renderCommandShell({ env, command: 'printf "%s:" "$BOOTSTRAP_VALUE"; node' }).replaceAll('$HOME', bootstrapHome);
  assert.equal(execFileSync('/bin/bash', ['-c', renderShell({ BOOTSTRAP_VALUE: 'fallback' })], { encoding: 'utf8' }).trim(), 'fallback:fixture-node');
  fs.writeFileSync(path.join(bootstrapHome, 'devbox-env.sh'), `export PATH="${bootstrapHome}/.local/node/bin:$PATH"\nexport BOOTSTRAP_VALUE=profile\n`);
  assert.equal(execFileSync('/bin/bash', ['-c', renderShell({})], { encoding: 'utf8' }).trim(), 'profile:fixture-node');
  assert.equal(execFileSync('/bin/bash', ['-c', renderShell({ BOOTSTRAP_VALUE: 'explicit' })], { encoding: 'utf8' }).trim(), 'explicit:fixture-node');
  console.log('PASS actual command shell: toolchain bootstrap, local Node fallback and explicit env precedence');

  const f = fixture();
  const linked = path.join(f.dir, 'nested', 'second');
  git(f.repo, 'worktree', 'add', '--detach', linked);
  for (const origin of [null, '../upstream.git']) {
    if (origin) git(f.repo, 'remote', 'add', 'origin', origin);
    assert.equal(await storeIdentity(f.repo), await storeIdentity(linked));
  }
  const rows = readRegistry(f.shared, 'devbox-cn'); assert.deepEqual(rows.map(r => r.user), ['alice', 'bob']);
  assert.equal(rows.length, 2); assert.deepEqual(parseArgs(['--project', 'p', '--task', 't', '--repo', f.repo, '--need', 'node,vesdk-android', '--', 'true']).need, ['node', 'vesdk-android']);
  for (const [name, source] of Object.entries(remoteScripts)) execFileSync('python3', ['-c', 'import ast,sys;ast.parse(sys.stdin.read())'], { input: source });
  const r = await run(f, ['--shards', '2', '--env', 'BUILD_FLAG=1']); ok(r);
  assert.match(r.stdout, /^1\/2$/m); assert.match(r.stdout, /^2\/2$/m);
  assert.equal(new Set(r.summary.shards.map(s => s.slot)).size, 2);
  assert.equal(new Set(f.events().filter(e => e.op === 'take').map(e => e.pid)).size, 2);
  for (const h of Object.values(JSON.parse(fs.readFileSync(path.join(f.shared, 'devbox-hosts.json'))))) { assert.equal(h.fs, '/data00'); assert.ok(h.probedAt); }
  for (const event of f.events().filter(e => e.op === 'run')) { assert.ok(event.env.GRADLE_USER_HOME.endsWith('/shared/gradle')); assert.equal(event.env.CCACHE_MAXSIZE, '20G'); }
  returned(f); console.log('PASS sharding, holder PIDs, registry users/policies, root schema, shared cache exports and Python syntax');

  const sameBox = fixture();
  const registry = path.join(sameBox.shared, 'resources.tsv');
  fs.writeFileSync(registry, fs.readFileSync(registry, 'utf8').replaceAll('bob@192.0.2.2', 'alice@192.0.2.1'));
  ok(await run(sameBox, ['--shards', '2'], 'mkdir -p build && echo {shard} > build/result && sleep .3'));
  const common1 = git(workspace(sameBox), 'rev-parse', '--git-common-dir');
  const common2 = git(workspace(sameBox, '192.0.2.1', 'devbox-cn-2'), 'rev-parse', '--git-common-dir');
  assert.equal(common1, common2); assert.equal(sameBox.events().filter(e => e.op === 'probe').length, 1); returned(sameBox);
  console.log('PASS same-box shards share one object store and one root probe');

  const pinned = makeSubmoduleFixture(path.join(sameBox.dir, 'unpushed'));
  const build = await run(sameBox, ['--project', 'game', '--repo', pinned.repo, '--submodules', '--shards', '2'], pinned.command);
  ok(build);
  assert.equal(new Set(build.summary.shards.map(s => s.slot)).size, 2);
  const repeat = await run(sameBox, ['--project', 'game', '--repo', pinned.other, '--submodules'], pinned.command); ok(repeat);
  const second = repeat.summary.shards[0].attempts[0];
  assert.ok(build.summary.shards.every(s => s.attempts[0].repository === second.repository));
  assert.equal(second.bundleBytes || 0, 0); assert.equal(second.submoduleBundleBytes || 0, 0);
  const moduleDir = path.join(path.dirname(path.dirname(second.repository)), 'submodules');
  assert.equal(fs.readdirSync(moduleDir, { withFileTypes: true }).filter(f => f.isDirectory()).length, 2, 'one engine store and one leaf store');
  returned(sameBox);
  console.log('PASS two worktrees, unpushed app and recursive module pins, two slots, warm bundle reuse');

  }
  if (group('baseline-config')) {
  const npm = fixture();
  fs.writeFileSync(path.join(npm.repo, '.npmrc'), 'registry=https://registry.example.invalid/\n');
  git(npm.repo, 'add', '.npmrc'); git(npm.repo, 'commit', '-qm', 'registry only');
  ok(await run(npm, ['--exclude-host', '192.0.2.2', '--exclude-slot', 'devbox-cn-2']));
  assert.ok(npm.events().some(e => e.op === 'acquire-call' && e.args.includes('--exclude-slot') && e.args.includes('--exclude-host')));
  for (const name of ['.npmrc', '.yarnrc', 'project.conf']) {
    fs.writeFileSync(path.join(npm.repo, name), '//host/:_authToken=synthetic-fixture-value\n');
    git(npm.repo, 'add', name);
    fs.writeFileSync(path.join(npm.repo, name), '# working copy is clean\n');
    const result = await run(npm, ['--ref', 'worktree']);
    {
      assert.equal(result.code, 1);
      assert.ok(result.stderr.includes(name) && result.stderr.toLowerCase().includes('_authtoken') && !result.stderr.includes('synthetic-fixture-value'));
    }
    git(npm.repo, 'reset', '--hard', 'HEAD');
    if (name !== '.npmrc') fs.rmSync(path.join(npm.repo, name), {force:true});
  }
  fs.writeFileSync(path.join(npm.repo, '.npmrc'), '_auth=synthetic-fixture-value\n');
  git(npm.repo, 'commit', '-qam', 'private synthetic config');
  git(npm.repo, 'rm', '.npmrc'); git(npm.repo, 'commit', '-qm', 'remove it');
  const history = await run(npm); assert.equal(history.code, 1); assert.match(history.stderr, /_auth/); returned(npm);
  console.log('PASS registry-only npm config, staged and historical content checks, pool exclusion flags');

  }
  if (group('baseline-warm')) {
  const pointers = fixture();
  fs.writeFileSync(path.join(pointers.repo, 'intentional.pointer'), 'version https://git-lfs.github.com/spec/v1\noid sha256:' + '1'.repeat(64) + '\nsize 0\n');
  git(pointers.repo, 'add', 'intentional.pointer'); git(pointers.repo, 'commit', '-qm', 'intentional pointer fixture');
  const deniedPointer = await run(pointers, ['--ref', 'worktree']);
  assert.equal(deniedPointer.code, 1);
  assert.match(deniedPointer.stderr, /unhydrated Git LFS pointer/);
  assert.deepEqual(pointers.events(), [], 'worktree pointer refusal precedes network/lease operations');
  const checkPointer = "grep -qx 'version https://git-lfs.github.com/spec/v1' intentional.pointer";
  const exactRefPointer = await run(pointers, ['--ref', 'HEAD'], checkPointer); ok(exactRefPointer); returned(pointers);
  assert.equal(exactRefPointer.summary.allowLfsPointers, false);
  assert.equal(exactRefPointer.summary.lfsPointers.count, 1);
  assert.match(exactRefPointer.stderr, /Git LFS pointer text in HEAD/);
  const allowedPointer = await run(pointers, ['--ref', 'worktree', '--allow-lfs-pointers'], checkPointer);
  ok(allowedPointer);
  assert.equal(allowedPointer.summary.allowLfsPointers, true);
  assert.equal(allowedPointer.summary.lfsPointers.count, 1);
  assert.deepEqual(allowedPointer.summary.lfsPointers.paths, ['intentional.pointer']);
  returned(pointers);
  console.log('PASS worktree LFS pointers refused before transfer; exact refs warn and explicit opt-out is recorded');
  const warm = fixture({ dataDisk: false });
  const defaultPointerPolicy = await run(warm, [], 'mkdir -p build && echo retained > build/cache');
  ok(defaultPointerPolicy);
  assert.equal(defaultPointerPolicy.summary.allowLfsPointers, false);
  const ws = workspace(warm); const initialMtime = fs.statSync(path.join(ws, 'source.txt')).mtimeMs;
  const rootDir = JSON.parse(fs.readFileSync(path.join(warm.shared, 'devbox-hosts.json')))['192.0.2.1'].root;
  const legacyRepo = path.join(rootDir, 'repos', 'old-project', 'source');
  fs.mkdirSync(path.dirname(legacyRepo), { recursive: true });
  git(warm.repo, 'clone', '--bare', warm.repo, legacyRepo);
  const firstBundle = warm.events().filter(e => e.op === 'bundle').length;
  ok(await run(warm, [], 'test -f build/cache'));
  assert.equal(warm.events().filter(e => e.op === 'bundle').length, firstBundle, 'same commit sends no bundle');
  assert.equal(fs.statSync(path.join(ws, 'source.txt')).mtimeMs, initialMtime, 'unchanged tracked file keeps mtime');
  fs.writeFileSync(path.join(warm.repo, 'next.txt'), 'next\n'); git(warm.repo, 'add', '.'); git(warm.repo, 'commit', '-qm', 'next');
  const next = await run(warm, [], 'test -f build/cache && test -f next.txt'); ok(next);
  assert.ok(next.summary.shards[0].attempts[0].bundleBytes > 0);
  assert.equal(fs.readdirSync(path.join(JSON.parse(fs.readFileSync(path.join(warm.shared, 'devbox-hosts.json')))['192.0.2.1'].root, 'repos/fixture')).length, 2, 'one repo plus flock file');
  const migrated = await run(warm, ['--project', 'old-project']); ok(migrated);
  assert.equal(migrated.summary.shards[0].attempts[0].repository, legacyRepo, 'reuse verified legacy store after advancing HEAD');
  fs.writeFileSync(path.join(warm.repo, 'source.txt'), 'overlay\n'); fs.writeFileSync(path.join(warm.repo, 'extra.txt'), 'extra\n');
  ok(await run(warm, ['--ref', 'worktree'], 'test "$(cat source.txt)" = overlay && test -f extra.txt && test -f build/cache'));
  fs.writeFileSync(path.join(warm.repo, 'staged.txt'), 'staged addition\n');
  git(warm.repo, 'add', 'staged.txt');
  for (let i = 0; i < 2; i++) ok(await run(warm, ['--ref', 'worktree'], 'test -f staged.txt && test -f build/cache'));
  fs.unlinkSync(path.join(warm.repo, 'extra.txt'));
  ok(await run(warm, [], 'test "$(cat source.txt)" = first && test ! -e extra.txt && test ! -e staged.txt && test -f build/cache'));
  assert.equal(warm.events().filter(e => e.op === 'probe').length, 1);
  assert.ok(warm.events().filter(e => e.op === 'acquire-call').some(e => e.args[0] === 'take'));
  returned(warm); console.log('PASS incremental bundles, shared object store, warm worktrees/mtime, overlay removal, affinity, home-disk root');

  }
  if (group('baseline-placement')) {
  {
    const f = fixture({ liveHelp: true }); const r = await run(f, ['--need', 'node,vesdk-android', '--exclude-host', '192.0.2.9']); ok(r);
    assert.ok(f.events().some(e => e.op === 'acquire-call' && e.args.includes('--need') && e.args.includes('--exclude-host')), 'flags read from `res help` when `wait-pool --help` is rejected');
    const g = fixture({ noHelp: true }); const bad = await run(g, ['--need', 'node']);
    assert.equal(bad.code, 2, 'failed flag probe fails closed');
    assert.ok(!g.events().some(e => e.op === 'acquire-call'), 'no slot acquired when the flag probe fails');
  }
  for (const legacy of [false, true]) {
    const f = fixture({ legacy }); const r = await run(f, ['--need', 'node,vesdk-android']); ok(r);
    assert.equal(r.summary.shards[0].host, '192.0.2.2');
    assert.equal(f.events().some(e => e.op === 'acquire-call' && e.args.includes('--need')), !legacy);
    returned(f);
  }
  const slotPreference = fixture({ preferSlot: true });
  ok(await run(slotPreference)); ok(await run(slotPreference)); returned(slotPreference);
  assert.ok(slotPreference.events().some(e => e.op === 'acquire-call' && e.args.includes('--prefer-slot')));
  assert.ok(!slotPreference.events().some(e => e.op === 'acquire-call' && e.args[0] === 'take'));
  for (const uploadRetry of ['Broken pipe', 'Corrupted MAC', 'message authentication code incorrect']) {
    const f = fixture({ uploadRetry }); const r = await run(f); ok(r);
    assert.equal(f.events().filter(e => e.op === 'bundle').length, 2); returned(f);
  }
  const disk = fixture({ diskFailHost: '192.0.2.1' }); const diskRun = await run(disk); ok(diskRun);
  assert.equal(diskRun.summary.shards[0].attempts[0].exit, 72);
  assert.equal(diskRun.summary.shards[0].host, '192.0.2.2'); returned(disk);
  const filled = fixture({ diskAfterUpload: '192.0.2.1' }); const filledRun = await run(filled); ok(filledRun);
  assert.equal(filledRun.summary.shards[0].attempts[0].exit, 72);
  assert.ok(!filled.events().some(e => e.op === 'run' && e.host === '192.0.2.1')); returned(filled);
  const launcher=fixture({launcherDiskHost:'192.0.2.1'});
  const launchRetry=await run(launcher,['--rerun-on-fail']); ok(launchRetry); returned(launcher);
  assert.equal(launchRetry.summary.shards[0].attempts[0].diskGuard,true);
  assert.equal(launchRetry.summary.shards[0].host,'192.0.2.2'); assert.equal(launchRetry.summary.shards[0].flaky,false);
  const command72=fixture(); const commandExit=await run(command72,[],'exit 72');
  assert.equal(commandExit.code,72); assert.equal(commandExit.summary.shards[0].attempts[0].diskGuard,undefined); returned(command72);
  console.log('PASS capability and slot preference passthrough/legacy filtering, fresh upload retry, disk guard alternate-slot retry');

  }
  if (group('baseline-artifacts')) {
  for (const allow of [false, true]) {
    const f = fixture({ failHost: '192.0.2.1' }); const r = await run(f, ['--rerun-on-fail', ...(allow ? ['--allow-flaky'] : [])]);
    assert.equal(r.code, allow ? 0 : 7); assert.equal(r.summary.shards[0].flaky, true);
    const history = JSON.parse(fs.readFileSync(path.join(f.shared, 'flaky-log.jsonl')));
    assert.deepEqual(history.hosts, ['192.0.2.1', '192.0.2.2']); assert.equal(history.commandHash.length, 64); returned(f);
  }
  const gate = fixture();
  fs.appendFileSync(path.join(gate.repo, '.gitignore'), '.data/\n');
  git(gate.repo, 'commit', '-qam', 'ignore gate outputs');
  gate.outputDirectory = path.join(gate.repo, '.data/web-regression', Date.now() + '-' + process.pid, 'attempt-1');
  const gateRun = await run(gate, ['--artifact', '.data/web-regression-results/*.json', '--watch-pid', String(process.pid)],
    'mkdir -p .data/web-regression-results && echo "{}" > .data/web-regression-results/sample.json');
  ok(gateRun); returned(gate);
  assert.ok(fs.statSync(gateRun.summary.shards[0].attempts[0].artifact).size > 0);
  const masker = path.join(path.dirname(script), 'mask-logs.mjs');
  const gateLogs = fs.readdirSync(gate.outputDirectory, { recursive: true }).filter(file => file.endsWith('.log'));
  assert.ok(gateLogs.length);
  for (const log of gateLogs) {
    const mask = spawnSync(process.execPath, [masker, '--force', path.join(gate.outputDirectory, log)], { env: gate.env });
    assert.equal(mask.status, 0, mask.stderr.toString());
  }
  const nightly = fixture();
  const name = '.data/w464-nightly-result.json';
  const savedNightly = await run(nightly, ['--artifact', name, '--artifact-fetch', 'manifest'],
    'mkdir -p .data && echo "{}" > .data/w464-nightly-result.json');
  ok(savedNightly);
  const resultFile = path.join(nightly.dir, 'result-web-1-1-' + savedNightly.summary.runId + '.out');
  const fetch = spawnSync(process.execPath, [script, 'fetch-artifact', '--manifest', savedNightly.summary.shards[0].attempts[0].artifactManifest,
    '--name', name, '--out', resultFile, '--timeout', '5'], { env: nightly.env });
  assert.equal(fetch.status, 0, fetch.stderr.toString());
  assert.equal(spawnSync(process.execPath, [masker, '--force', resultFile], { env: nightly.env }).status, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(resultFile)), {});
  returned(nightly);
  const artifact = fixture(); const a = await run(artifact, ['--artifact', 'build/*.txt'], 'mkdir -p build && echo evidence > build/result.txt'); ok(a);
  assert.equal(execFileSync('tar', ['-xOf', a.summary.shards[0].attempts[0].artifact, 'build/result.txt'], { encoding: 'utf8' }).trim(), 'evidence');
  const measured = a.summary.shards[0].attempts[0].phaseTimings;
  assert.equal(Object.values(measured.seconds).reduce((sum, seconds) => sum + seconds, 0), measured.totalSec);
  assert.ok(Object.values(measured.seconds).every(seconds => Number.isFinite(seconds) && seconds >= 0));
  assert.ok(measured.seconds.sourceTransferIn > 0 && measured.seconds.remoteCommand > 0 && measured.seconds.cleanup > 0);
  assert.ok(measured.seconds.artifactCollection > 0, 'remote artifact collection receipt');
  assert.ok(measured.bytesIn > 0 && measured.bytesOut >= fs.statSync(a.summary.shards[0].attempts[0].artifact).size);
  assert.match(a.stdout, /attempt phases .*artifactCollection=.*bytesIn=\d+ bytesOut=\d+/);
  const large = fixture();
  const ranged = await run(large, ['--artifact', 'build/large.bin', '--artifact-streams', '4'], 'mkdir -p build && dd if=/dev/zero of=build/large.bin bs=1048576 count=64 2>/dev/null'); ok(ranged); returned(large);
  const largeAttempt = ranged.summary.shards[0].attempts[0];
  assert.ok(largeAttempt.artifactTransport, largeAttempt.artifactIntegrityError || 'expected large artifact transport receipt');
  assert.equal(largeAttempt.artifactTransport.streams, 4);
  assert.ok(fs.statSync(largeAttempt.artifact).size >= 64 * 1048576);
  assert.equal(large.events().filter(event => event.op === 'artifact-range').length, 4);
  assert.equal(large.events().filter(event => event.op === 'artifact-release').length, 1);
  const retained = fixture({diskCosts:true});
  const saved = await run(retained, ['--artifact', 'build/result.txt', '--artifact-fetch', 'manifest'], 'mkdir -p build && printf retained > build/result.txt'); ok(saved); returned(retained);
  const savedAttempt = saved.summary.shards[0].attempts[0];
  assert.equal(savedAttempt.artifact, undefined);
  const manifest = JSON.parse(fs.readFileSync(savedAttempt.artifactManifest));
  assert.equal(manifest.artifacts[0].name, 'build/result.txt');
  assert.equal(manifest.artifacts[0].size, 8);
  const reuseRetained=await run(retained, [], 'printf reused > build/result.txt'); ok(reuseRetained); returned(retained);
  assert.equal(reuseRetained.summary.shards[0].attempts[0].diskCosts[manifest.slot],8/1024**3,'retained bytes remain in the warm slot disk reservation');
  const foreignLock = path.join(retained.shared, 'locks', manifest.slot + '.d');
  fs.mkdirSync(foreignLock);
  const foreignInfo = 'by\tfixture-foreign\npid\t1\n';
  fs.writeFileSync(path.join(foreignLock, 'info'), foreignInfo);
  // Put the other host first to ensure input placement, not pool order, binds the fetch.
  const registryFile = path.join(retained.shared, 'resources.tsv');
  const registryLines = fs.readFileSync(registryFile, 'utf8').trim().split('\n');
  registryLines.sort((x, y) => Number(y.startsWith('devbox-cn-light-2\t')) - Number(x.startsWith('devbox-cn-light-2\t')));
  fs.writeFileSync(registryFile, registryLines.join('\n') + '\n');
  const pulled = path.join(retained.dir, 'pulled.txt');
  const fetched = spawnSync(process.execPath, [script, 'fetch-artifact', '--manifest', savedAttempt.artifactManifest, '--name', 'build/result.txt', '--out', pulled], { env: retained.env, encoding: 'utf8' });
  assert.equal(fetched.status, 0, fetched.stdout + fetched.stderr);
  assert.equal(fs.readFileSync(pulled, 'utf8'), 'retained');
  assert.equal(fs.readFileSync(path.join(foreignLock, 'info'), 'utf8'), foreignInfo);
  const fetchLease = retained.events().filter(event => event.op === 'acquire-call').at(-1);
  assert.equal(fetchLease.args[0], 'take'); assert.equal(fetchLease.args[1], 'devbox-cn-light');
  const readbackReceipt = JSON.parse(fetched.stdout.trim().split('\n').at(-1));
  assert.equal(readbackReceipt.readbackAdmission, 'light-slot');
  assert.deepEqual(JSON.parse(fs.readFileSync(readbackReceipt.receiptFile)), readbackReceipt);
  assert.ok(!fetchLease.args.includes('--placement-file'), 'exact slot take uses controller-supported flags');
  assert.ok(!fetchLease.args.some(arg => arg.startsWith('--exclude')));
  assert.equal(retained.events().filter(event => event.op === 'take').at(-1).slot, 'devbox-cn-light');
  assert.equal(retained.events().filter(event => event.op === 'fetch-artifact').at(-1).target, 'alice@192.0.2.1');
  const refused = spawnSync(process.execPath, [script, 'fetch-artifact', '--manifest', savedAttempt.artifactManifest, '--name', 'build/result.txt', '--out', pulled], { env: retained.env, encoding: 'utf8' });
  assert.notEqual(refused.status, 0); assert.equal(fs.readFileSync(pulled, 'utf8'), 'retained');
  fs.writeFileSync(path.join(retained.dir, 'config.json'), JSON.stringify({ ...retained.config, cancelAcquire: true }));
  const cancelledOut = path.join(retained.dir, 'cancelled.txt');
  const cancelledFetch = spawnSync(process.execPath, [script, 'fetch-artifact', '--manifest', savedAttempt.artifactManifest, '--name', 'build/result.txt', '--out', cancelledOut], { env: retained.env, encoding: 'utf8' });
  assert.notEqual(cancelledFetch.status, 0);
  assert.equal(fs.existsSync(cancelledOut), false);
  assert.equal(fs.readFileSync(path.join(foreignLock, 'info'), 'utf8'), foreignInfo);
  assert.deepEqual(fs.readdirSync(path.join(retained.shared, 'locks')), [manifest.slot + '.d']);
  fs.rmSync(foreignLock, { recursive: true }); returned(retained);
  fs.writeFileSync(path.join(retained.dir,'config.json'),JSON.stringify({...retained.config,badFetch:true,returnFailure:true}));
  const tempBefore=fs.readdirSync(os.tmpdir()).filter(name=>name.startsWith('devbox-artifact-fetch-')).sort();
  const failedFetch=spawnSync(process.execPath,[script,'fetch-artifact','--manifest',savedAttempt.artifactManifest,'--name','build/result.txt','--out',path.join(retained.dir,'failed.txt')],{env:retained.env,encoding:'utf8'});
  assert.notEqual(failedFetch.status,0); assert.match(failedFetch.stderr,/fixture primary readback failure/);
  assert.match(failedFetch.stderr,/artifact cleanup:.*lease return failure/);
  assert.deepEqual(fs.readdirSync(os.tmpdir()).filter(name=>name.startsWith('devbox-artifact-fetch-')).sort(),tempBefore);
  fs.writeFileSync(path.join(retained.dir,'config.json'),JSON.stringify(retained.config));
  for(const lock of fs.readdirSync(path.join(retained.shared,'locks'))){
    const info=fs.readFileSync(path.join(retained.shared,'locks',lock,'info'),'utf8');
    const by=/^by\t([^\n]+)/m.exec(info)[1];
    const returnedLease=spawnSync('res',['return',lock.slice(0,-2),'--by',by],{env:retained.env,encoding:'utf8'});
    assert.equal(returnedLease.status,0,returnedLease.stdout+returnedLease.stderr);
  }
  const retired=spawnSync(process.execPath,[script,'retire-artifacts','--receipt',manifest.run,'--host',manifest.host],{env:retained.env,encoding:'utf8'});
  assert.equal(retired.status,0,retired.stdout+retired.stderr); assert.match(retired.stdout,/"remainingBytes": 0/); returned(retained);
  const failedCommand=fixture();
  const noRetention=await run(failedCommand,['--artifact','build/result.txt','--artifact-fetch','manifest'],'mkdir -p build && printf failed > build/result.txt; exit 7');
  assert.equal(noRetention.code,7); assert.equal(failedCommand.events().filter(event=>event.op==='artifacts').length,1);
  const failedAttempt=noRetention.summary.shards[0].attempts[0];
  assert.equal(failedAttempt.artifactFetchFallback,'all');
  assert.equal(failedAttempt.artifactManifest,undefined); assert.equal(failedAttempt.artifactsRetained,undefined);
  assert.ok(failedAttempt.artifact,'failed manifest-mode attempts fall back to normal readback instead of losing artifacts');
  assert.equal(execFileSync('tar',['-xOf',failedAttempt.artifact,'build/result.txt'],{encoding:'utf8'}),'failed');
  const failedRoot=JSON.parse(fs.readFileSync(path.join(failedCommand.shared,'devbox-hosts.json')))['192.0.2.1'].root;
  assert.ok(fs.readdirSync(path.join(failedRoot,'runs')).every(run=>!fs.existsSync(path.join(failedRoot,'runs',run,'artifacts'))),'failed manifest mode leaves no retained payload directory');
  returned(failedCommand);
  const withRetention=await run(failedCommand,['--artifact','build/result.txt','--artifact-fetch','manifest','--retain-on-fail'],'mkdir -p build && printf failed > build/result.txt; exit 7');
  assert.equal(withRetention.code,7); assert.ok(withRetention.summary.shards[0].attempts[0].artifactManifest);
  const failedManifest=JSON.parse(fs.readFileSync(withRetention.summary.shards[0].attempts[0].artifactManifest));
  assert.equal(fs.readFileSync(path.join(failedManifest.control,'artifacts/build/result.txt'),'utf8'),'failed','explicit manifest-mode failure retention preserves the copied payload');
  returned(failedCommand);

  await artifactDirectScenarios();
  await artifactResumeScenarios();

  let failedArtifact = fixture({ badArtifact: true }); assert.equal((await run(failedArtifact, ['--artifact', '*.txt'])).code, 0); returned(failedArtifact);
  const left = await run(failedArtifact = fixture({ badArtifact: true }), ['--artifact', '*.txt', '--fetch-timeout', '30']);
  assert.equal(left.code, 0); assert.match(left.stdout + left.stderr, /artifacts not retained; files remain on devbox-cn-\d+/);
  assert.equal(left.summary.shards[0].attempts[0].artifactExit, 66);
  assert.deepEqual(left.summary.shards[0].attempts[0].artifactsLeft.patterns, ['*.txt']); returned(failedArtifact);
  await assert.rejects(run(fixture(), ['--fetch-timeout', '0']).then(r => { if (r.code) throw Error('rejected'); }), /rejected/);
  const failure = fixture(); assert.equal((await run(failure, [], 'exit 9')).code, 9); returned(failure);
  console.log('PASS flaky exit policy/history, artifact contents, artifact and command failure release');

  }
  if (group('baseline-cleanup')) {
  await dataCleanupScenarios();
  const signal = fixture(); const s = await run(signal, [], 'sleep 60 & wait', events => events.some(e => e.op === 'group'));
  assert.equal(s.code, 143); returned(signal);
  for (const e of signal.events().filter(e => e.op === 'group')) assert.throws(() => process.kill(-e.pid, 0), /ESRCH/);
  const events = signal.events(); assert.ok(events.findIndex(e => e.op === 'group-gone') < events.findIndex(e => e.op === 'return'));
  const timed = fixture(); assert.equal((await run(timed, ['--timeout', '0.035'], 'sleep 60')).code, 124); returned(timed);
  const acquisition = fixture({ cancelAcquire: true }); assert.equal((await run(acquisition)).code, 143); returned(acquisition);
  const blocked = fixture({ badCleanup: true }); const b = await run(blocked);
  assert.equal(b.code, 70); assert.equal(b.summary.shards[0].attempts[0].cleanupUnconfirmed, true);
  assert.equal(blocked.events().filter(e => e.op === 'return').length, 0);
  console.log('PASS SIGTERM process-group cleanup/order, timeout, interrupted acquisition recovery, unconfirmed cleanup retains hold');

  }
  if (group('baseline-gc')) {
  const gc = fixture(); ok(await run(gc, [], 'mkdir -p build && echo cache > build/output'));
  const oldWs = workspace(gc); const meta = path.join(oldWs, '.devbox-run.json'); const record = JSON.parse(fs.readFileSync(meta)); record.lastUsed -= 8 * 86400; fs.writeFileSync(meta, JSON.stringify(record));
  const foreign = path.join(gc.shared, 'locks/devbox-cn-1.d'); fs.mkdirSync(foreign); fs.writeFileSync(path.join(foreign, 'info'), 'by\tother-fixture\npid\t1\n');
  ok(await run(gc, ['gc', '--host', '192.0.2.1'])); assert.ok(fs.existsSync(oldWs), 'GC preserves a leased old worktree'); fs.rmSync(foreign, { recursive: true });
  const g = await run(gc, ['gc', '--host', '192.0.2.1']); ok(g); assert.ok(!fs.existsSync(oldWs)); assert.match(g.stdout, /reclaimedGiB=/); returned(gc);
  assert.ok(gc.events().some(e => e.op === 'docker-prune'));
  const invalid = fixture(); fs.writeFileSync(path.join(invalid.repo, '.env'), 'fixture');
  const rejected = await run(invalid, ['--ref', 'worktree']); assert.equal(rejected.code, 1); assert.equal(invalid.events().length, 0);
  const historical = fixture(); fs.mkdirSync(path.join(historical.repo, 'config'));
  fs.writeFileSync(path.join(historical.repo, 'config', '.Env.old'), 'fixture');
  git(historical.repo, 'add', '.'); git(historical.repo, 'commit', '-qm', 'archived fixture');
  git(historical.repo, 'rm', 'config/.Env.old'); git(historical.repo, 'commit', '-qm', 'remove fixture');
  assert.match((await run(historical)).stderr, /bundle history contains credential-related paths/);
  assert.equal(historical.events().length, 0, 'reject historical paths before acquiring a slot');
  const redaction = fixture(); const redacted = await run(redaction, [], 'printf api_; sleep .02; printf "token=FAKE_DEVBOX_TOKEN_123\\n"; printf \'storePassword "FAKE_DEVBOX_PASSWORD_456"\\n\''); ok(redacted);
  assert.ok(!redacted.stdout.includes('FAKE_DEVBOX_'));
  assert.ok(!fs.readFileSync(redacted.summary.shards[0].log, 'utf8').includes('FAKE_DEVBOX_'));
  assert.match(redacted.stdout, /log-redaction files=1 masked=0/); returned(redaction);
  console.log('PASS leased stale-worktree GC and source-only snapshot guard');

  }
  if (group('baseline-ssh')) {
  for (const authMessage of ['Permission denied (gssapi-with-mic)', 'Connection closed by 192.0.2.1 port 22']) {
    const f = fixture({ authFailures: 1, authMessage }); const r = await run(f); ok(r);
    assert.equal(f.events().filter(e => e.op === 'probe').length, 2); returned(f);
  }
  const exhausted = fixture({ authFailures: 4 }); const exhaustedRun = await run(exhausted, ['--rerun-on-fail']);
  assert.equal(exhaustedRun.code, 255); assert.equal(exhaustedRun.summary.shards[0].attempts[0].infraFailure, true);
  assert.equal(exhausted.events().filter(e => e.op === 'probe').length, 4); returned(exhausted);
  await placementScenarios();
  console.log('PASS jittered SSH establishment retries, bounded infra failure, no replay after remote start, no ControlMaster');
  }
}

async function repositoryIdentityMismatchScenario() {
  const f = fixture({ canonical: true });
  const wrongOrigin = 'https://fixture-user@example.invalid/wrong.git?fixture=query';
  const expectedOrigin = 'https://example.invalid/expected.git';
  const repoId = await storeIdentity(f.repo, undefined, undefined, expectedOrigin);
  const runRepoId = await storeIdentity(f.repo, undefined, undefined, wrongOrigin);
  const file = 'fixture.properties';
  const key = 'ACCESS_KEY';
  const marker = 'fixtureValue123456789';
  git(f.repo, 'config', 'remote.origin.url', wrongOrigin);
  fs.writeFileSync(path.join(f.repo, file), `${key}=${marker}\n`);
  git(f.repo, 'add', file);
  git(f.repo, 'commit', '-qm', 'synthetic config');

  // Isolate the scanner's bundled allowlist without changing the live entries.
  const layout = path.join(f.dir, 'runner');
  const scripts = path.join(layout, 'scripts');
  const lib = path.join(scripts, 'lib');
  fs.mkdirSync(lib, { recursive: true });
  f.runner = path.join(scripts, 'devbox-run.mjs');
  fs.copyFileSync(script, f.runner);
  fs.symlinkSync(path.join(path.dirname(script), 'res'), path.join(scripts, 'res'), 'dir');
  const originalLib = path.join(path.dirname(script), 'lib');
  for (const name of fs.readdirSync(originalLib)) {
    const from = path.join(originalLib, name), to = path.join(lib, name);
    if (name === 'devbox-transfer-check.mjs') fs.copyFileSync(from, to);
    else fs.symlinkSync(from, to);
  }
  const references = path.join(layout, 'references');
  fs.mkdirSync(references);
  fs.writeFileSync(path.join(references, 'devbox-run.md'), [
    '<!-- devbox-nonsecret-allow -->', '```json',
    JSON.stringify([{ repoId, path: file, key, reason: 'Synthetic public fixture' }]),
    '```', '<!-- /devbox-nonsecret-allow -->',
  ].join('\n'));

  const refused = await run(f, ['--ref', 'HEAD']);
  assert.equal(refused.code, 1, refused.stdout + refused.stderr);
  assert.ok(refused.stderr.includes(`repo identity mismatch: allow entry is for ${repoId}; this run is ${runRepoId} with origin "example.invalid/wrong"`), refused.stderr);
  assert.match(refused.stderr, /Fix the clone's origin/);
  for (const value of ['fixture-user', 'fixture=query', marker]) assert.ok(!refused.stderr.includes(value));
  assert.deepEqual(f.events(), [], 'gate refuses before any remote operation');

  git(f.repo, 'config', 'remote.origin.url', expectedOrigin);
  ok(await run(f, ['--ref', 'HEAD']));
  returned(f);
  console.log('PASS repo identity mismatch reports the allow entry and the normalized origin');
}

async function cliEntryScenarios() {
  const f = fixture(), directoryAlias = path.join(f.dir, 'runner-alias'), fileAlias = path.join(f.dir, 'devbox-run.mjs');
  fs.symlinkSync(path.dirname(script), directoryAlias, 'dir');
  fs.symlinkSync(script, fileAlias);
  const entries = [script, path.join(directoryAlias, path.basename(script)), fileAlias];
  for (const entry of entries) {
    const help = spawnSync(process.execPath, [entry, '--help'], { env: f.env, encoding: 'utf8' });
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /Usage: devbox-run\.mjs/, 'CLI help must run through file and directory aliases');
    f.runner = entry;
    const result = await run(f); ok(result);
    assert.ok(result.summary, 'successful aliased CLI run must write a summary');
    assert.equal(result.summary.shards[0].exit, 0);
    returned(f);
  }
  const imported = spawnSync(process.execPath, ['--input-type=module', '-e',
    `await import(${JSON.stringify(new URL('../devbox-run.mjs', import.meta.url).href)}); console.log('imported');`],
  { env: f.env, encoding: 'utf8' });
  assert.equal(imported.status, 0, imported.stderr);
  assert.equal(imported.stdout, 'imported\n', 'importing the runner must not invoke its CLI');
  console.log('PASS direct and aliased CLI entries write summaries; module import remains idle');
}

async function seedAllowanceScenarios() {
  const marker='fixtureValue123456789', key='ACCESS_KEY', otherKey='API_KEY';
  const make=()=>{
    const f=fixture();f.env.RES_COMMAND=fileURLToPath(new URL('../res/res',import.meta.url));
    const layout=path.join(f.dir,'runner'),scripts=path.join(layout,'scripts'),lib=path.join(scripts,'lib');
    fs.mkdirSync(lib,{recursive:true});fs.copyFileSync(script,path.join(scripts,'devbox-run.mjs'));
    // Exercise Node's realpath/argv mismatch on every host, not only macOS TMPDIR aliases.
    const alias=path.join(f.dir,'runner-alias');fs.symlinkSync(layout,alias,'dir');f.runner=path.join(alias,'scripts','devbox-run.mjs');
    fs.symlinkSync(path.join(path.dirname(script),'res'),path.join(scripts,'res'),'dir');
    for(const name of fs.readdirSync(path.join(path.dirname(script),'lib'))){
      const from=path.join(path.dirname(script),'lib',name),to=path.join(lib,name);
      if(name==='devbox-transfer-check.mjs')fs.copyFileSync(from,to);else fs.symlinkSync(from,to);
    }
    const refs=path.join(layout,'references');fs.mkdirSync(refs);
    f.seedDoc=path.join(refs,'devbox-run.md');
    f.writeAllows=entries=>fs.writeFileSync(f.seedDoc,['<!-- devbox-seed-allow -->','```json',JSON.stringify(entries),'```','<!-- /devbox-seed-allow -->'].join('\n'));
    return f;
  };
  const f=make(),file=path.join(f.dir,'fixture.properties');fs.writeFileSync(file,key+'='+marker+'\n');
  const firstHash=await fingerprint(file),entry={seedSha256:firstHash.hash,path:path.basename(file),key,count:1,reason:'Reviewed synthetic fixture'};
  const input=async seed=>`name=fixture,hash=${(await fingerprint(seed)).hash},rebuildable=yes,cost=1s,size=0.01,seed=${seed}`;
  f.writeAllows([entry]);const exact=await run(f,['--input',await input(file)],'true');ok(exact);returned(f);
  assert.ok(exact.summary,'successful reviewed seed run must write a summary');
  assert.equal(exact.summary.shards[0].attempts[0].seeds.length,1,'exact review applies to both seed checks');
  const refuse=async(name,entries,text)=>{
    const f=make(),file=path.join(f.dir,'fixture.properties');fs.writeFileSync(file,text);const actual=await fingerprint(file);
    f.writeAllows(entries(actual));const result=await run(f,['--input',await input(file)],'true');
    assert.equal(result.code,1,name);assert.match(result.stderr,/seed contents/);assert.ok(!result.stderr.includes(marker));
    assert.deepEqual(f.events(),[],name+' is refused before remote operations');returned(f);
  };
  await refuse('changed seed bytes',()=>[entry],key+'='+marker+'\n# changed\n');
  await refuse('extra observed count',actual=>[{...entry,seedSha256:actual.hash}],key+'='+marker+'\n'+key+'='+marker+'\n');
  await refuse('different detector key',actual=>[{...entry,seedSha256:actual.hash}],otherKey+'='+marker+'\n');
  await refuse('different key casing',actual=>[{...entry,seedSha256:actual.hash,key:key.toLowerCase()}],key+'='+marker+'\n');
  await refuse('different relative path',actual=>[{...entry,seedSha256:actual.hash,path:'other.properties'}],key+'='+marker+'\n');
  const wrongDigest=make(),wrongFile=path.join(wrongDigest.dir,'fixture.properties');fs.writeFileSync(wrongFile,key+'='+marker+'\n');wrongDigest.writeAllows([]);
  const wrong=await run(wrongDigest,['--input',`name=fixture,hash=${'0'.repeat(64)},rebuildable=yes,cost=1s,size=0.01,seed=${wrongFile}`],'true');
  assert.equal(wrong.code,1);assert.match(wrong.stderr,/seed contents/);assert.deepEqual(wrongDigest.events(),[],'existing contents-first refusal survives a mismatched caller digest');


  const directory=make(),seedDir=path.join(directory.dir,'tree'),relative='assets/fixture.properties';fs.mkdirSync(path.join(seedDir,'assets'),{recursive:true});
  fs.writeFileSync(path.join(seedDir,'.gitignore'),'assets/\n');fs.writeFileSync(path.join(seedDir,relative),key+'='+marker+'\n');
  const treeHash=await fingerprint(seedDir),treeEntry={...entry,seedSha256:treeHash.hash,path:relative};directory.writeAllows([treeEntry]);
  const tree=await run(directory,['--input',await input(seedDir)],'true');ok(tree);returned(directory);
  fs.writeFileSync(path.join(seedDir,'other.txt'),'changed tree bytes');
  const changed=await run(directory,['--input',await input(seedDir)],'true');assert.equal(changed.code,1);assert.match(changed.stderr,/seed contents/);returned(directory);
  // The secondary Git scan receives the same scoped review, even for an ignored file.
  // An unsupported parser remains a refusal, independent of normal finding allows.
  const malformed=make(),bad=path.join(malformed.dir,'bad.plist');fs.writeFileSync(bad,'bplist00fixture');
  const badHash=await fingerprint(bad);malformed.writeAllows([{...entry,seedSha256:badHash.hash,path:path.basename(bad)}]);
  const rejected=await run(malformed,['--input',await input(bad)],'true');assert.equal(rejected.code,1);assert.match(rejected.stderr,/binary plist seed/);assert.deepEqual(malformed.events(),[]);
  console.log('PASS exact seed review, changed bytes, count/key/path bounds, canonical tree pin, ignored file coverage and parser refusal');
}

async function shallowSnapshotScenarios() {
  const f = fixture();
  const full = f.repo;
  const previous = git(full, 'rev-parse', 'HEAD');
  fs.mkdirSync(path.join(full, 'lib'));
  fs.writeFileSync(path.join(full, 'source.txt'), 'second\n');
  fs.writeFileSync(path.join(full, 'lib', 'build.js'), 'console.log("fixture-built");\n');
  git(full, 'add', '.'); git(full, 'commit', '-qm', 'build input');
  const sourceCommit = git(full, 'rev-parse', 'HEAD');
  const tree = git(full, 'rev-parse', 'HEAD^{tree}');
  const command = 'node --check lib/build.js && test "$(node lib/build.js)" = fixture-built';
  const normal = await run(f, ['--ref', 'HEAD'], command + ` && git cat-file -e ${previous}^{commit}`);
  ok(normal);
  assert.equal(normal.summary.commit, sourceCommit);
  assert.equal(normal.summary.snapshotCommit, undefined);
  returned(f);

  const url = new URL('file://' + full).href;
  const shallow = path.join(f.dir, 'shallow');
  git(full, 'clone', '--depth', '1', '--sparse', url, shallow);
  assert.ok(!fs.existsSync(path.join(shallow, 'lib', 'build.js')), 'fixture excludes the build input from its sparse worktree');
  f.repo = shallow;
  const shallowCommand = command + ` && test "$(git rev-list --count HEAD)" = 1 && test "$(git rev-parse HEAD^{tree})" = ${tree}`;
  const shipped = await run(f, ['--ref', 'HEAD'], shallowCommand);
  ok(shipped);
  assert.equal(shipped.summary.sourceCommit, sourceCommit);
  assert.equal(shipped.summary.snapshotCommit, shipped.summary.commit);
  assert.notEqual(shipped.summary.snapshotCommit, sourceCommit);
  assert.equal(git(shallow, 'rev-parse', 'HEAD'), sourceCommit);
  const repeated = await run(f, ['--ref', 'HEAD'], shallowCommand);
  ok(repeated);
  assert.equal(repeated.summary.snapshotCommit, shipped.summary.snapshotCommit, 'snapshot commit is deterministic');
  fs.writeFileSync(path.join(shallow, 'source.txt'), 'patched\n');
  fs.writeFileSync(path.join(shallow, 'overlay.txt'), 'overlay\n');
  const overlay = await run(f, ['--ref', 'worktree'], shallowCommand + ' && grep -qx patched source.txt && grep -qx overlay overlay.txt');
  ok(overlay);
  returned(f);

  git(full, 'config', 'uploadpack.allowFilter', 'true');
  const blobless = path.join(f.dir, 'blobless');
  git(full, 'clone', '--no-checkout', '--filter=blob:none', url, blobless);
  f.repo = blobless;
  const before = f.events().length;
  const refused = await run(f, ['--ref', 'HEAD']);
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /snapshot tree.*3 missing objects/);
  const primaryHint = refused.stderr.indexOf('Fetch the missing object IDs');
  const fallbackHint = refused.stderr.indexOf('If the origin rejects object-ID fetches');
  assert.ok(primaryHint > -1 && fallbackHint > primaryHint, refused.stderr);
  assert.match(refused.stderr.slice(primaryHint, fallbackHint), /rev-list --objects --no-object-names --missing=print/);
  assert.ok(refused.stderr.slice(fallbackHint).includes(`git -C '${fs.realpathSync(blobless)}' fetch --refetch --no-filter --no-tags --no-recurse-submodules origin ${sourceCommit}`));
  assert.equal(f.events().length, before, 'an incomplete snapshot is refused before any remote operation');

  const missing = ref => git(blobless, 'rev-list', '--objects', '--no-object-names', '--missing=print', ref)
    .split('\n').filter(line => line.startsWith('?')).map(line => line.slice(1));
  git(blobless, 'fetch', '--no-write-fetch-head', '--no-tags', '--no-recurse-submodules', 'origin', ...missing(tree));
  assert.equal(missing('HEAD').length, 1, 'the earlier version of source.txt remains unhydrated');
  const hydrated = await run(f, ['--ref', 'HEAD'], shallowCommand);
  ok(hydrated);
  assert.equal(hydrated.summary.snapshotCommit, shipped.summary.snapshotCommit);
  returned(f);

  const beforeUnsafe = f.events().length;
  fs.writeFileSync(path.join(full, 'lib', '.env'), 'fixture-only\n');
  git(full, 'add', '.'); git(full, 'commit', '-qm', 'unsafe tree path');
  f.repo = path.join(f.dir, 'unsafe-shallow');
  git(full, 'clone', '--depth', '1', '--sparse', url, f.repo);
  assert.equal((await run(f, ['--ref', 'HEAD'])).code, 1);

  git(full, 'rm', 'lib/.env');
  fs.writeFileSync(path.join(full, 'lib', '.npmrc'), '//registry.example.invalid/:_authToken=${FIXTURE_NPM_TOKEN}\n');
  git(full, 'add', '.'); git(full, 'commit', '-qm', 'unsafe tree configuration');
  f.repo = path.join(f.dir, 'unsafe-npm-shallow');
  git(full, 'clone', '--depth', '1', '--sparse', url, f.repo);
  const npmRefused = await run(f, ['--ref', 'HEAD']);
  assert.equal(npmRefused.code, 1);
  assert.match(npmRefused.stderr, /lib\/\.npmrc/);
  assert.equal(f.events().length, beforeUnsafe, 'source checks include paths and configuration outside the sparse checkout');
  console.log('PASS shallow snapshot builds from the full sparse source tree, preserves worktree overlays, and records both commits');
  console.log('PASS blobless source needs only the selected tree hydrated, unsafe tree is refused, and normal history is preserved');
}

async function shallowSnapshotSubmoduleScenarios() {
  const f = fixture();
  const module = fixture().repo;
  const moduleParent = git(module, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(module, 'source.txt'), 'engine version\n');
  git(module, 'commit', '-qam', 'engine pin');
  const pin = git(module, 'rev-parse', 'HEAD');
  const full = f.repo;
  git(full, '-c', 'protocol.file.allow=always', 'submodule', 'add', new URL('file://' + module).href, 'engine');
  git(full, 'commit', '-qam', 'pin engine');
  const sourceCommit = git(full, 'rev-parse', 'HEAD');
  const url = new URL('file://' + full).href;
  const clone = (name, ...args) => {
    const repo = path.join(f.dir, name);
    git(full, 'clone', '--depth', '1', url, repo);
    git(repo, '-c', 'protocol.file.allow=always', 'submodule', 'update', '--init', ...args);
    return repo;
  };

  f.repo = clone('full-module');
  const shipped = await run(f, ['--ref', 'HEAD', '--submodules'],
    `test "$(git rev-parse HEAD:engine)" = ${pin} && test "$(git -C engine rev-parse HEAD)" = ${pin}`
    + ` && git -C engine cat-file -e ${moduleParent}^{commit} && grep -qx 'engine version' engine/source.txt`);
  ok(shipped);
  assert.equal(shipped.summary.sourceCommit, sourceCommit);
  assert.notEqual(shipped.summary.snapshotCommit, sourceCommit);
  returned(f);

  f.repo = clone('shallow-module', '--depth', '1');
  const shallowModule = fs.realpathSync(path.join(f.repo, 'engine'));
  assert.equal(git(shallowModule, 'rev-parse', '--is-shallow-repository'), 'true');
  const before = f.events().length;
  const refused = await run(f, ['--ref', 'HEAD', '--submodules']);
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /shallow submodule.*engine/);
  assert.ok(refused.stderr.includes(`git -C '${shallowModule}' fetch --unshallow`));
  assert.equal(f.events().length, before, 'shallow submodule is refused before remote operations');
  console.log('PASS shallow superproject snapshots preserve complete submodule history and diagnose shallow submodules');

  git(module, 'config', 'uploadpack.allowFilter', 'true');
  f.repo = path.join(f.dir, 'partial-module');
  git(full, 'clone', '--depth', '1', url, f.repo);
  const donor = path.join(f.repo, 'engine');
  const moduleUrl = new URL('file://' + module).href;
  git(f.repo, 'clone', '--no-checkout', '--filter=blob:none', moduleUrl, donor);
  const localOrigin = path.join(f.dir, 'partial-origin.git');
  git(f.repo, 'clone', '--bare', '--filter=blob:none', '--origin', 'upstream', moduleUrl, localOrigin);
  git(donor, 'remote', 'set-url', 'origin', '../../partial-origin.git');
  const inventory = (repo, gitDir) => ({
    config: fs.readFileSync(path.join(gitDir, 'config'), 'utf8'),
    refs: git(repo, 'show-ref'),
    packs: fs.readdirSync(path.join(gitDir, 'objects/pack')).sort(),
    missing: git(repo, '-c', 'protocol.allow=never', 'rev-list', '--objects', '--missing=print', pin)
      .split('\n').filter(line => line.startsWith('?')),
  });
  const donorInventory = () => inventory(donor, path.join(donor, '.git'));
  const originInventory = () => inventory(localOrigin, localOrigin);
  const checkout = donorInventory();
  const incomplete = originInventory();
  assert.ok(checkout.missing.length > 0, 'checkout must be an incomplete promisor donor');
  assert.deepEqual(incomplete.missing, checkout.missing, 'local origin must lack the same pinned objects');

  const beforeHydration = f.events().length;
  const localOriginAlias = path.join(f.dir, 'partial-origin-alias.git');
  fs.symlinkSync(localOrigin, localOriginAlias);
  for (const unavailable of [path.join(f.dir, 'unavailable.git'), localOriginAlias]) {
    git(localOrigin, 'remote', 'set-url', 'upstream', unavailable);
    const unreachable = originInventory();
    const hydrationFailed = await run(f, ['--ref', 'HEAD', '--submodules']);
    assert.equal(hydrationFailed.code, 1);
    assert.match(hydrationFailed.stderr, /partial clone donor has incomplete pinned objects.*Hydrate a task-owned full clone\/borrower/);
    assert.equal(f.events().length, beforeHydration, 'failed hydration is refused before any devbox operation');
    assert.deepEqual(donorInventory(), checkout);
    assert.deepEqual(originInventory(), unreachable);
  }

  git(localOrigin, 'remote', 'set-url', 'upstream', moduleUrl);
  const hydrated = await run(f, ['--ref', 'HEAD', '--submodules'],
    'test "$(git -C engine rev-parse HEAD)" = ' + pin + " && grep -qx 'engine version' engine/source.txt"
    + ' && test "$(git -C engine show ' + moduleParent + ':source.txt)" = first');
  ok(hydrated);
  assert.deepEqual(donorInventory(), checkout, 'hydration leaves the checkout unchanged');
  assert.deepEqual(originInventory(), incomplete, 'hydration leaves the local partial origin unchanged');
  returned(f);
  console.log('PASS pinned submodule follows a local partial origin, preserves history, and refuses unavailable and cyclic origins');
}

try { await scenarios(); } finally { fs.rmSync(temp, { recursive: true, force: true }); }
