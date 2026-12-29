#!/usr/bin/env node
import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
// Hydrated LFS files stay in a slot between runs, and new files are written back at a shared, paced rate.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { snapshot, makeBundle, remoteScripts } from '../devbox-run.mjs';

const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'devbox-disk-')));
process.env.RULES_SHARED = path.join(temp, 'shared');
Object.assign(process.env, { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' });
delete process.env.GIT_CONFIG_COUNT; // On a devbox the runner's own LFS filter settings reach this process.
const git = (repo, ...args) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
  '-C', repo, ...args], { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
const raw = ['-c', 'filter.lfs.clean=', '-c', 'filter.lfs.process=', '-c', 'filter.lfs.required=false'];
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const pointer = bytes => `version https://git-lfs.github.com/spec/v1\noid sha256:${sha(bytes)}\nsize ${bytes.length}\n`;
const content = (seed, size = 300000) => Buffer.alloc(size, createHash('sha512').update(seed).digest());
const state = () => ({ children: new Set(), values: [] });
// What the store keeps depends on free disk space, so checkouts see a fixed size and not this machine's.
const disk = freeGiB => source => source.replace('ws,repo=slot_paths(d)', () =>
  `os.statvfs=lambda p: __import__('types').SimpleNamespace(f_bavail=${freeGiB},f_blocks=1024,f_frsize=2**30)\nws,repo=slot_paths(d)`);
const run = (op, data, input) => {
  const result = spawnSync('python3', ['-c', op === 'checkout' ? disk(500)(remoteScripts[op]) : remoteScripts[op], Buffer.from(JSON.stringify(data)).toString('base64')], { input, encoding: 'utf8' });
  assert.equal(result.status, 0, op + ': ' + result.stderr);
  return result.stdout.trim().split('\n').filter(Boolean);
};

const repo = path.join(temp, 'source');
fs.mkdirSync(repo); git(repo, 'init', '-q');
fs.writeFileSync(path.join(repo, '.gitattributes'), '*.bin filter=lfs\n');
const files = { 'one.bin': content('one'), 'two words.bin': content('two'), 'copy.bin': content('one') };
function commit(message) {
  for (const [name, bytes] of Object.entries(files)) fs.writeFileSync(path.join(repo, name), pointer(bytes));
  fs.writeFileSync(path.join(repo, 'code.txt'), message + '\n');
  git(repo, ...raw, 'add', '.'); git(repo, 'commit', '-qm', message);
  for (const [name, bytes] of Object.entries(files)) fs.writeFileSync(path.join(repo, name), bytes);
}
const take = (ref = 'worktree') => snapshot({ repo, ref, project: 'fixture', submodules: false },
  fs.mkdtempSync(path.join(temp, 'snapshot-')), state());

const root = path.join(temp, 'remote'), slot = 'devbox-cn-1';
const workspace = path.join(root, 'wt/fixture/id-1', slot), repository = path.join(root, 'repos/fixture/id-1');
let runs = 0;
// The runner's own order of remote steps, against a real slot on this machine.
async function deliver(transfer) {
  const control = path.join(root, 'runs', `00000000-0000-4000-8000-${String(++runs).padStart(12, '0')}`);
  fs.mkdirSync(control, { recursive: true });
  const data = { root, workspace, repository, slot, control, commit: transfer.commit, untracked: [], job: 'fixture/lfs', holder: 'fixture', runId: path.basename(control) };
  run('bundle', data, fs.readFileSync(await makeBundle(transfer, [], state())));
  const lines = run('checkout', { ...data, lfsFiles: transfer.lfsFiles });
  const missing = JSON.parse(lines.find(line => line.startsWith('DEVBOX_LFS='))?.slice(11) || '[]');
  if (transfer.patchFile) run('patch', data, fs.readFileSync(transfer.patchFile));
  if (missing.length) {
    const archive = execFileSync('tar', ['-C', path.join(transfer.temp, 'lfs'), '-czf', '-', ...new Set(missing)], { env: { ...process.env, COPYFILE_DISABLE: '1' } });
    run('lfs', { ...data, lfsFiles: transfer.lfsFiles.filter(file => missing.includes(file.oid)) }, archive);
  }
  return missing;
}
const inodes = () => Object.keys(files).sort().map(name => fs.statSync(path.join(workspace, name)).ino);
const kept = () => fs.readdirSync(path.join(git(workspace, 'rev-parse', '--absolute-git-dir').trim(), 'devbox-lfs')).sort();
const arrived = () => { for (const [name, bytes] of Object.entries(files)) assert.ok(fs.readFileSync(path.join(workspace, name)).equals(bytes), name); };

try {
  commit('first');
  fs.writeFileSync(path.join(repo, 'code.txt'), 'edited\n');
  const first = await take();
  assert.deepEqual(first.lfsFiles.map(file => file.path).sort(), Object.keys(files).sort());
  assert.ok(fs.statSync(first.patchFile).size < 1000, 'the patch holds the source edit only');
  assert.equal((await deliver(first)).length, 3, 'a new slot needs all content');
  arrived();
  assert.equal(fs.readFileSync(path.join(workspace, 'code.txt'), 'utf8'), 'edited\n');
  assert.equal(git(workspace, 'diff', '--name-only').trim(), '', 'the index holds the content, as after a binary patch');
  assert.deepEqual(git(workspace, 'diff', '--cached', '--name-only', '-z').split('\0').filter(Boolean).sort(), ['code.txt', ...Object.keys(files)].sort());

  commit('second');
  const before = inodes();
  assert.deepEqual(await deliver(await take()), []);
  arrived();
  assert.ok(inodes().filter(ino => before.includes(ino)).length >= 2, 'files moved back instead of being written again');
  assert.deepEqual(kept(), []);
  console.log('PASS unchanged hydrated LFS files are sent once and survive the next checkout by rename');

  const exact = await take('HEAD');
  assert.deepEqual(exact.lfsFiles, []);
  await deliver(exact);
  assert.equal(fs.readFileSync(path.join(workspace, 'one.bin'), 'utf8'), pointer(files['one.bin']), 'an exact ref still gets pointer text');
  assert.equal(git(workspace, 'status', '--porcelain').trim(), '');
  assert.deepEqual(kept(), [sha(files['one.bin']), sha(files['two words.bin'])].sort());
  assert.deepEqual(await deliver(await take()), []);
  arrived();
  console.log('PASS a run on an exact ref sees pointers, and the content is still there for the run after it');

  fs.writeFileSync(path.join(workspace, 'one.bin'), content('changed by a command'));
  fs.rmSync(path.join(workspace, 'copy.bin'));
  assert.deepEqual(new Set(await deliver(await take())), new Set([sha(files['one.bin'])]), 'only the changed content is sent');
  arrived();
  await deliver(await take('HEAD'));
  const store = path.join(git(workspace, 'rev-parse', '--absolute-git-dir').trim(), 'devbox-lfs');
  fs.writeFileSync(path.join(store, sha(files['one.bin'])), content('damaged'));
  assert.ok((await deliver(await take())).includes(sha(files['one.bin'])), 'damaged content is sent again');
  arrived();
  console.log('PASS content changed by a command or damaged in the store is never reused');

  files['two words.bin'] = content('new version');
  commit('third');
  fs.writeFileSync(path.join(repo, 'one.bin'), content('local edit'));
  const edited = await take();
  assert.ok(!edited.lfsFiles.some(file => file.path === 'one.bin'), 'edited content still travels in the patch');
  assert.deepEqual(await deliver(edited), [sha(files['two words.bin'])]);
  assert.ok(fs.readFileSync(path.join(workspace, 'one.bin')).equals(content('local edit')));
  assert.ok(fs.readFileSync(path.join(workspace, 'two words.bin')).equals(files['two words.bin']));
  console.log('PASS a new version is sent alone, and a local edit of an LFS file still arrives');

  // From here on: the same slot, with interrupted preparations, repositories left by a job, and repairs.
  files['models/m.bin'] = content('model');
  fs.mkdirSync(path.join(repo, 'models')); commit('fourth');
  const current = await take(), oids = [...new Set(Object.values(files).map(sha))];
  await deliver(current); arrived();
  const lfsStore = path.join(git(workspace, 'rev-parse', '--absolute-git-dir').trim(), 'devbox-lfs');
  assert.deepEqual(kept(), [sha(content('two'))], 'only the replaced version waits for its expiry'); fs.rmSync(path.join(lfsStore, sha(content('two'))));
  const attempt = (extra, change = disk(500)) => {
    const control = path.join(root, 'runs', `00000000-0000-4000-8000-${String(++runs).padStart(12, '0')}`); fs.mkdirSync(control);
    const source = change(remoteScripts.checkout); assert.notEqual(source, remoteScripts.checkout, 'the fault was injected');
    const data = { root, workspace, repository, slot, control, commit: current.commit, untracked: [], modules: [], job: 'fixture/lfs', holder: 'fixture', runId: path.basename(control), ...extra };
    return spawnSync('python3', ['-c', source, Buffer.from(JSON.stringify(data)).toString('base64')], { encoding: 'utf8' });
  };
  const available = () => new Set([...kept(), ...Object.keys(files).map(name => path.join(workspace, name)).filter(file => fs.existsSync(file)).map(file => sha(fs.readFileSync(file)))]);
  const faults = {
    'while files move aside': ['os.replace(ws/rel,keep/oid)', 'os.replace(ws/rel,keep/oid); os._exit(9)'],
    'after files moved aside': ["        planned={ws/item['parent']", "        os._exit(9)\n        planned={ws/item['parent']"],
    'after the reset': ['        nested_warn(ws)\n', '        os._exit(9)\n'],
    'while files move back': ['else: os.replace(source,target)', 'else: os.replace(source,target); os._exit(9)'],
    'before the index update': ['    if placed:\n', '    if placed: os._exit(9)\n    if placed:\n'],
  };
  for (const [name, [from, to]] of Object.entries(faults)) {
    const cut = attempt({ lfsFiles: current.lfsFiles }, source => { assert.ok(source.includes(from), name); return disk(500)(source.replace(from, () => to)); });
    assert.equal(cut.status, 9, name + ': ' + cut.stderr);
    for (const oid of oids) assert.ok(available().has(oid), `${name}: content is still in the slot`);
    assert.deepEqual(await deliver(current), [], name + ': nothing is sent again');
    arrived(); assert.deepEqual(kept(), []);
  }
  fs.writeFileSync(path.join(lfsStore, oids[0] + '.partial'), 'cut upload');
  for (const name of ['one.bin', 'copy.bin']) fs.writeFileSync(path.join(workspace, name), 'cut copy');
  assert.deepEqual([...new Set(await deliver(current))], [sha(files['one.bin'])]); arrived();
  console.log(`PASS ${Object.keys(faults).length} interruption points and a cut upload lose no LFS content, and the next run succeeds`);

  const nest = name => {
    const nested = path.join(workspace, name); fs.mkdirSync(nested, { recursive: true });
    git(nested, 'init', '-q'); fs.writeFileSync(path.join(nested, 'note'), 'unique'); git(nested, 'add', 'note'); git(nested, 'commit', '-qm', 'unique');
    return nested;
  };
  const records = result => result.stdout.split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line));
  const nestedRows = result => records(result).flatMap(record => record.nested || []);
  fs.writeFileSync(path.join(nest('vendor/dep'), 'large.bin'), files['one.bin']);
  nest('models'); // Beside a tracked LFS file: this directory belongs to the slot's own checkout.
  const mixed = attempt({ lfsFiles: current.lfsFiles }); assert.equal(mixed.status, 0, mixed.stderr);
  assert.deepEqual(nestedRows(mixed).map(row => [row.path, row.action]), [['vendor/dep', 'quarantined']]);
  assert.ok(mixed.stdout.split('\n').includes('DEVBOX_LFS=[]'), 'the content line stands beside the JSON records'); arrived();
  assert.ok(fs.readFileSync(path.join(nestedRows(mixed)[0].quarantine, 'payload/large.bin')).equals(files['one.bin']), 'an untracked copy stays with its repository');
  // When a commit drops that LFS file, the repository around it goes to quarantine and the content to the store.
  const model = sha(files['models/m.bin']); fs.rmSync(path.join(repo, 'models'), { recursive: true }); delete files['models/m.bin'];
  commit('fifth'); const dropped = await take();
  run('bundle', { root, workspace, repository, slot, control: path.join(root, 'runs', '00000000-0000-4000-8000-000000000001'), commit: dropped.commit }, fs.readFileSync(await makeBundle(dropped, [], state())));
  const around = attempt({ commit: dropped.commit, lfsFiles: dropped.lfsFiles }); assert.equal(around.status, 0, around.stderr);
  const [taken] = nestedRows(around); assert.equal(taken.path, 'models'); assert.equal(taken.action, 'quarantined');
  assert.ok(!fs.existsSync(path.join(taken.quarantine, 'payload/m.bin'))); assert.deepEqual(kept(), [model]); arrived();
  console.log('PASS the nested pass never takes a kept LFS file, and both kinds of output lines stand side by side');

  // A refused leftover fails the preparation after the files moved aside. Repair keeps them, even on a full disk.
  const blocked = path.join(workspace, 'blocked'); fs.mkdirSync(blocked); fs.writeFileSync(path.join(blocked, 'a'), 'a'); fs.symlinkSync(path.join(repo, '.git'), path.join(blocked, '.git'));
  const full = disk(1);
  const wanted = { commit: dropped.commit, lfsFiles: dropped.lfsFiles }, repairing = { repair: true, commit: undefined };
  const dirty = attempt({ ...wanted }); assert.equal(dirty.status, 1); assert.deepEqual(records(dirty).find(record => record.dirty).dirty.paths, ['blocked/']);
  const everything = [...new Set(Object.values(files).map(sha)), model].sort();
  assert.deepEqual(kept(), everything); assert.ok(!dirty.stdout.includes('DEVBOX_LFS='));
  assert.equal(attempt(repairing, full).status, 1); assert.deepEqual(kept(), everything, 'a failed repair keeps the content');
  fs.rmSync(path.join(blocked, '.git'));
  const repaired = attempt(repairing, full); assert.equal(repaired.status, 0, repaired.stderr);
  assert.deepEqual(kept(), everything); assert.equal(git(workspace, 'status', '--porcelain'), ''); assert.ok(!fs.existsSync(blocked));
  assert.deepEqual(await deliver(dropped), []); arrived();
  assert.equal(attempt(repairing, full).status, 0); assert.deepEqual(kept(), everything, 'repair of a hydrated checkout moves the content to the store');
  assert.deepEqual(await deliver(dropped), []); arrived();
  assert.equal(attempt({ commit: dropped.commit }, full).status, 0); assert.deepEqual(kept(), [], 'an ordinary run on a full disk still frees unneeded content');
  console.log('PASS a failed preparation and a repair keep LFS content, also below the disk limit');

  const python = 'import os,sys,json,pathlib,time,signal,subprocess\n' + fs.readFileSync(new URL('../lib/devbox_write_back.py', import.meta.url), 'utf8') + String.raw`
base=pathlib.Path(sys.argv[1]); tree=base/'tree'; (tree/'deep/er').mkdir(parents=True); (tree/'quiet').mkdir()
(tree/'deep/er/small').write_bytes(b'x'*5000); (tree/'big').write_bytes(b'x'*20*1048576); (tree/'empty').touch()
(tree/'quiet/file').write_bytes(b'x'*10); os.symlink(tree/'big',tree/'link'); os.mkfifo(tree/'fifo')
os.utime(tree/'quiet',(1,1)); now=time.time()
assert sorted((os.path.relpath(p,tree),n) for p,n in wb_changed(tree,now-60,now+1))==[('big',20*1048576),('deep/er/small',5000)]
assert not list(wb_changed(tree,now+1,now+2)) and not list(wb_changed(tree,now-60,now-50))
chunks=list(wb_chunks([('big',20*1048576),*[(str(i),1) for i in range(300)]]))
assert [size for _,size in chunks[:2]]==[WRITE_BACK_CHUNK]*2 and sum(size for _,size in chunks)==20*1048576+300
assert all(len(chunk)<=WRITE_BACK_FILES for chunk,_ in chunks)
print('scan and chunks')

# The rate covers all runs of a host, and each gets its share.
WRITE_BACK_SETTLED=0; calls=[]
def runner(name):
    here=base/name; here.mkdir(); (here/'data').write_bytes(b'x'*24*1048576)
    w=WriteBack(base,[here],sync=lambda fd,o,n,wait: calls.append((name,time.monotonic())) if wait else None,dirty=lambda:WRITE_BACK_DIRTY)
    w.since=0; return w
WRITE_BACK_RATE=80*1048576
runs=[runner('a'),runner('b')]; started=time.monotonic()
threads=[wb_threading.Thread(target=w.scan) for w in runs]; [t.start() for t in threads]; [t.join() for t in threads]
elapsed=time.monotonic()-started
assert elapsed>=.55, elapsed
order=[name for name,_ in calls]; assert sorted(order)==['a']*3+['b']*3 and order not in (['a']*3+['b']*3,['b']*3+['a']*3), order
assert all(w.stats['flushedBytes']==24*1048576 and w.stats['waitSec']>0 for w in runs)
print('shared rate')

# A killed holder frees its turn; a stuck one costs a bounded wait, and the files go to the kernel.
lock=base/'write-back'/(str(os.lstat(base).st_dev)+'.lock')
hold=lambda: subprocess.Popen([sys.executable,'-c','import fcntl,sys,time; f=open(sys.argv[1],"a"); fcntl.flock(f,2); print(1,flush=True); time.sleep(8)',str(lock)],stdout=subprocess.PIPE)
holder=hold(); holder.stdout.readline(); w=runner('c'); t=wb_threading.Thread(target=w.scan); t.start(); time.sleep(.2)
assert not w.stats['chunks']; holder.kill(); holder.wait(); t.join(5)
assert w.stats['flushedBytes']==24*1048576 and .1<w.stats['longestWaitSec']<3
WRITE_BACK_WAIT=.2; holder=hold(); holder.stdout.readline(); w=runner('d'); started=time.monotonic(); w.scan()
assert .6<=time.monotonic()-started<3 and w.stats['skippedBytes']==24*1048576 and not w.stats['chunks']
line=write_back_line(w.close()); assert 'host limit 80 MB/s' in line and 'left 24 MB to the kernel' in line, line
holder.kill(); holder.wait()
print('dead and stuck holders')

# Little dirty memory means no scan at all, and errors stay inside the thread.
w=WriteBack(base,[base/'missing'],dirty=lambda:0); w.start(); time.sleep(.05); assert w.close()['scanSec']==0
w=WriteBack(base,[tree],dirty=lambda:WRITE_BACK_DIRTY-1); waits=iter([False]*3+[True]); w.stopping.wait=lambda s: next(waits); w.run()
assert (w.stats['checks'],w.stats['scans'],w.stats['peakDirtyBytes'])==(3,0,WRITE_BACK_DIRTY-1), w.stats
def broken(): raise OSError('no meminfo')
w=WriteBack(base,[tree],dirty=broken); w.stopping.wait=lambda s: False; w.run(); assert 'no meminfo' in w.stats['error']
print('idle and errors')

# A slow scan of a large tree must not delay the next one past the kernel's own flush of what was written meanwhile.
for spent,longest in ((.1,2),(1,5),(6,10),(60,10)):
    w=WriteBack(base,[tree],dirty=lambda:WRITE_BACK_DIRTY); w.scan=lambda: spent; pauses=[]
    w.stopping.wait=lambda s: pauses.append(s) or len(pauses)>2; w.run()
    assert pauses==[2,longest,longest], (spent,pauses)
assert WRITE_BACK_PAUSE<=WRITE_BACK_AGE/2
print('pause after slow scans')
`;
  const unit = path.join(temp, 'write-back'); fs.mkdirSync(unit);
  const result = spawnSync('python3', ['-c', python, unit], { encoding: 'utf8', timeout: 30000 });
  assert.equal(result.status, 0, result.stderr);
  for (const name of result.stdout.trim().split('\n')) console.log('PASS paced write-back: ' + name);

  if (process.platform === 'linux') {
    const control = path.join(root, 'runs', '00000000-0000-4000-8000-ffffffffffff'); fs.mkdirSync(control);
    // The kernel, a sync by any other process and the pacing of an enclosing devbox-run can all write the burst
    // first. The host then has little unwritten data, so the fixture sets that number and writes the burst itself.
    const busy = remoteScripts.run.replace('def wb_dirty():\n', () => 'def wb_dirty():\n    return WRITE_BACK_DIRTY\n');
    assert.notEqual(busy, remoteScripts.run, 'the host always has unwritten data');
    const command = 'dd if=/dev/zero of=burst bs=1M count=40 2>/dev/null; sync burst; sleep 9';
    const supervised = spawnSync('python3', ['-c', busy, Buffer.from(JSON.stringify({ root, control, workspace,
      slot, seconds: 30, env: {}, command })).toString('base64')], { encoding: 'utf8', timeout: 40000 });
    if (/DEVBOX_LAUNCH_DISK_GUARD|employee_disk_reserve/.test(supervised.stderr)) console.log('SKIP supervised write-back: disk guard');
    else {
      assert.equal(supervised.status, 0, supervised.stderr);
      const receipt = JSON.parse(fs.readFileSync(path.join(control, 'done.json'))).runtimeResources.writeBack;
      assert.ok(receipt.flushedBytes >= 40 * 1048576 && receipt.scans && !receipt.error, JSON.stringify(receipt));
      assert.match(supervised.stderr, /paced write-back: host limit 120 MB\/s, wrote 4\d MB early/);
      console.log('PASS a supervised command reports its paced write-back in log and receipt');
    }
  }
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
