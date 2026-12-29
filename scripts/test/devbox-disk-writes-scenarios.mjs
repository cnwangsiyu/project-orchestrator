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
const git = (repo, ...args) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
  '-C', repo, ...args], { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
const raw = ['-c', 'filter.lfs.clean=', '-c', 'filter.lfs.process=', '-c', 'filter.lfs.required=false'];
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const pointer = bytes => `version https://git-lfs.github.com/spec/v1\noid sha256:${sha(bytes)}\nsize ${bytes.length}\n`;
const content = (seed, size = 300000) => Buffer.alloc(size, createHash('sha512').update(seed).digest());
const state = () => ({ children: new Set(), values: [] });
const run = (op, data, input) => {
  const result = spawnSync('python3', ['-c', remoteScripts[op], Buffer.from(JSON.stringify(data)).toString('base64')], { input, encoding: 'utf8' });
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
def broken(): raise OSError('no meminfo')
w=WriteBack(base,[tree],dirty=broken); w.stopping.wait=lambda s: False; w.run(); assert 'no meminfo' in w.stats['error']
print('idle and errors')
`;
  const unit = path.join(temp, 'write-back'); fs.mkdirSync(unit);
  const result = spawnSync('python3', ['-c', python, unit], { encoding: 'utf8', timeout: 30000 });
  assert.equal(result.status, 0, result.stderr);
  for (const name of result.stdout.trim().split('\n')) console.log('PASS paced write-back: ' + name);

  if (process.platform === 'linux') {
    const control = path.join(root, 'runs', '00000000-0000-4000-8000-ffffffffffff'); fs.mkdirSync(control);
    const command = 'dd if=/dev/zero of=burst bs=1M count=200 2>/dev/null; sleep 9';
    const supervised = spawnSync('python3', ['-c', remoteScripts.run, Buffer.from(JSON.stringify({ root, control, workspace,
      slot, seconds: 30, env: {}, command })).toString('base64')], { encoding: 'utf8', timeout: 40000 });
    if (/DEVBOX_LAUNCH_DISK_GUARD|employee_disk_reserve/.test(supervised.stderr)) console.log('SKIP supervised write-back: disk guard');
    else {
      assert.equal(supervised.status, 0, supervised.stderr);
      const receipt = JSON.parse(fs.readFileSync(path.join(control, 'done.json'))).runtimeResources.writeBack;
      assert.ok(receipt.flushedBytes >= 200 * 1048576 && !receipt.error, JSON.stringify(receipt));
      assert.match(supervised.stderr, /paced write-back: host limit 120 MB\/s, wrote 20\d MB early/);
      console.log('PASS a supervised command reports its paced write-back in log and receipt');
    }
  }
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
