// Input placement is local planning; res remains the lease and admission authority.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

const identifier = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,100}$/;
const digest = /^(?:none|[a-f0-9]{64})$/;
export function duration(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 86400) return value;
  const match = /^(\d+(?:\.\d+)?)(s|m|h)$/.exec(value || '');
  if (!match) throw Error('input cost must be a duration such as 45s or 27m');
  const seconds = Number(match[1]) * { s: 1, m: 60, h: 3600 }[match[2]];
  if (seconds > 86400) throw Error('input cost exceeds one day');
  return seconds;
}
export function parseInput(value) {
  if (typeof value === 'string') {
    const fields=value.split(/,(?=[a-zA-Z]+=)/).map(field=>field.slice(0,field.indexOf('=')));
    if(new Set(fields).size!==fields.length) throw Error('duplicate input field');
  }
  const raw = typeof value === 'string' ? Object.fromEntries(value.split(/,(?=[a-zA-Z]+=)/).map(field => {
    const at = field.indexOf('='); if (at < 1) throw Error('input needs key=value fields');
    return [field.slice(0, at), field.slice(at + 1)];
  })) : value;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).some(key => !['name','hash','archiveHash','rebuildable','cost','size','seed','path'].includes(key))) throw Error('invalid input manifest');
  const { name, hash, archiveHash, seed, path: inputPath } = raw;
  if (!identifier.test(name || '') || name.startsWith('warm.')) throw Error('invalid input name');
  if (!digest.test(hash || '')) throw Error('input hash needs sha256 or none');
  if (archiveHash !== undefined && (!/^[a-f0-9]{64}$/.test(archiveHash) || hash==='none' || seed === undefined || inputPath !== undefined)) throw Error('archiveHash requires a seed, SHA-256 and the runner cache path');
  if (!['yes','no',true,false].includes(raw.rebuildable)) throw Error('input rebuildable needs yes or no');
  const rebuildable = raw.rebuildable === 'yes' || raw.rebuildable === true;
  const costSec = duration(raw.cost), sizeGiB = Number(raw.size);
  if (!Number.isFinite(sizeGiB) || sizeGiB < 0 || sizeGiB > 65536) throw Error('input size needs non-negative GiB');
  if (seed !== undefined && (typeof seed !== 'string' || !seed.trim() || !rebuildable || hash === 'none' || sizeGiB <= 0)) throw Error('seeding requires rebuildable input and sha256');
  if (inputPath !== undefined && (typeof inputPath !== 'string' || !inputPath.startsWith('/') || inputPath.includes('\0') || inputPath.split('/').includes('..'))) throw Error('input path needs an absolute remote path');
  return { name, hash, rebuildable, costSec, sizeGiB, ...(archiveHash ? { archiveHash } : {}), ...(seed ? { seed } : {}), ...(inputPath ? { path: inputPath } : {}) };
}
export function manifest(values) {
  const inputs = values.map(parseInput);
  if (new Set(inputs.map(input => input.name)).size !== inputs.length) throw Error('duplicate input name');
  return inputs;
}
export const inputKey = input => `${input.name}+${input.hash}${input.archiveHash && input.archiveHash!==input.hash ? '+'+input.archiveHash : ''}`;
export function uniqueInputs(inputs) {
  const values=new Map();
  for(const input of inputs) {
    const key=input.archiveHash || inputKey(input), previous=values.get(key);
    values.set(key,previous ? {...previous,archiveBytes:Math.max(previous.archiveBytes || 0,input.archiveBytes || 0),
      costSec:Math.max(previous.costSec,input.costSec),sizeGiB:Math.max(previous.sizeGiB,input.sizeGiB)} : input);
  }
  return [...values.values()];
}
export const uploadProbeThreshold = 32 * 1024 * 1024;
const seedBytes = input => input.seedBytes ?? input.archiveBytes;
const transferSeconds = (bytes, MBps) => bytes / (MBps * 1e6);
const budgetSeconds = (bytes, MBps) => transferSeconds(bytes, MBps) * 1.25 + 15;

export function uploadEstimate(input, rate, now=Date.now()/1000) {
  const archiveBytes = seedBytes(input);
  if (!archiveBytes || !Number.isFinite(rate?.MBps) || rate.MBps<=0 || !Number.isFinite(rate.at) || now<rate.at || now-rate.at>900) return null;
  // Include connection, hashing and ordinary rate variation in the estimate.
  return { name: input.name, archiveBytes, MBps: rate.MBps, estimateSec: budgetSeconds(archiveBytes, rate.MBps) };
}
export function uploadSeconds(input, rate, now) {
  return uploadEstimate(input, rate, now)?.estimateSec ?? null;
}

// Opt-in callers size one cumulative preparation budget before taking a lease.
// Use the slowest fresh compatible-host rate; unmeasured hosts retain a 2 MB/s
// planning rate. The runner still probes cold hosts and verifies cached inputs.
export function preparationBudget(inputs, uploadRates = {}, { now = Date.now() / 1000 } = {}) {
  for (const input of inputs) {
    const bytes = seedBytes(input), cost = input.costSec ?? 0;
    if (bytes !== undefined && (!Number.isFinite(bytes) || bytes < 0)
      || !Number.isFinite(cost) || cost < 0) throw Error('invalid preparation budget inputs');
  }
  const fresh = rate => Number.isFinite(rate?.MBps) && rate.MBps > 0
    && Number.isFinite(rate.at) && now >= rate.at && now - rate.at <= 900;
  const samples = Object.values(uploadRates);
  const rates = samples.map(rate => fresh(rate) ? rate.MBps : 2);
  const MBps = rates.length ? Math.min(...rates) : 2;
  const cold = uniqueInputs(inputs);
  const archiveBytes = cold.reduce((sum, input) => sum + (seedBytes(input) || 0), 0);
  const estimateSec = cold.reduce((sum, input) => sum + Math.max(input.costSec || 0,
    seedBytes(input) ? budgetSeconds(seedBytes(input), MBps) : 0), 0);
  if (!Number.isFinite(archiveBytes) || archiveBytes < 0 || !Number.isFinite(estimateSec) || estimateSec < 0)
    throw Error('invalid preparation budget inputs');
  // 50% headroom beyond guarded upload/rebuild estimates, plus five minutes
  // for admission, source transfer and other preparation. Keep small probes at 20.
  const queueTimeoutMin = Math.max(20, Math.ceil((estimateSec * 1.5 + 300) / 60));
  if (queueTimeoutMin > 120)
    throw Error(`computed preparation budget ${queueTimeoutMin} min exceeds --queue-timeout limit 120 min; prewarm inputs first`);
  return { queueTimeoutMin, archiveBytes, MBps, estimateSec,
    rateSource: samples.length && samples.every(fresh) ? 'measured' : 'fallback',
    headroomFactor: 1.5, preparationSec: 300 };
}

export function describeUploadBudget({ name, archiveBytes, MBps, estimateSec, remainingSec, remainingBytes, plannedMBps = MBps }) {
  const seconds = Number.isFinite(estimateSec) ? `${Math.ceil(estimateSec)}s` : 'unbounded';
  const fit = Math.ceil(budgetSeconds(archiveBytes, plannedMBps) / 60);
  const suggested = Number.isFinite(fit) && fit <= 120 ? ` (at least ${fit} min for this archive alone)` : '';
  return `input ${name}: archive ${archiveBytes} bytes${remainingBytes === undefined ? '' : ` (${remainingBytes} bytes remaining)`}, measured ${Number(MBps.toPrecision(3))} MB/s, estimated ${seconds}, remaining budget ${Math.floor(remainingSec)}s; prewarm the archive or size --queue-timeout for the full archive at a sustained measured rate${suggested} plus other preparation`;
}

export function watchSeedUpload(archiveBytes, remaining, { now = () => performance.now(), plannedMBps } = {}) {
  let receiving = false, started, latest, checked, overSince;
  const samples = [];
  return {
    observe(progress) {
      receiving = progress.phase === 'receive-extract';
      if (!receiving) return;
      const at = now(), bytesReceived = progress.bytesReceived;
      started ??= at;
      if (latest && bytesReceived <= latest.bytesReceived) return;
      latest = { at, bytesReceived };
      samples.push(latest);
      while (samples[0].at < at - 30000) samples.shift();
    },
    check() {
      if (!receiving || !latest || latest.bytesReceived >= archiveBytes) return null;
      const elapsedSec = (latest.at - started) / 1000;
      let observedMBps;
      if (elapsedSec >= 20 && latest.bytesReceived >= archiveBytes * 0.1) {
        const first = samples[0], windowSec = (latest.at - first.at) / 1000;
        const recentMBps = windowSec >= 15 ? (latest.bytesReceived - first.bytesReceived) / 1e6 / windowSec : 0;
        observedMBps = Math.max(latest.bytesReceived / 1e6 / elapsedSec, recentMBps);
      }
      const remainingBytes = archiveBytes - latest.bytesReceived, remainingSec = remaining() / 1000;
      const quietSec = (now() - latest.at) / 1000;
      const stalled = quietSec >= Math.max(15, Math.min(60, (remainingSec + quietSec) / 4));
      const MBps = stalled ? observedMBps ?? plannedMBps : observedMBps;
      if (!MBps || (!stalled && (latest === checked || quietSec >= 5))) return null;
      // The full preflight margin is for planning, not proof of a live overrun.
      const estimateSec = transferSeconds(remainingBytes, MBps);
      if (!stalled) {
        checked = latest;
        if (estimateSec <= remainingSec) overSince = undefined;
        else overSince ??= latest.at;
        // Let at least one full reporting interval confirm a raw overrun so a
        // slowdown at startup doesn't win just as the recent rate is recovering.
        if (overSince === undefined || latest.at - overSince < 5000) return null;
      }
      return estimateSec > remainingSec ? { archiveBytes, MBps, estimateSec, remainingSec, remainingBytes } : null;
    },
  };
}
export const indexFile = (root, host) => path.join(root, 'devbox-inputs', `${host}.json`);
export function readIndex(root, host) {
  try {
    const value = JSON.parse(fs.readFileSync(indexFile(root, host), 'utf8'));
    if (value.version !== 1 || !value.inputs || typeof value.inputs !== 'object' || Array.isArray(value.inputs)) throw Error('invalid input index');
    return value;
  } catch (error) { if (error.code === 'ENOENT') return { version: 1, inputs: {} }; throw error; }
}
export function inputSettings(root) {
  const defaults = { enabled: true, ttlSec: 300, maxWaitSec: 2700, seedMaxSec: 300 };
  let text;
  try {
    const fd = fs.openSync(path.join(root, 'machine.conf'), fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    try { if (!fs.fstatSync(fd).isFile()) throw Error('machine.conf must be regular'); text = fs.readFileSync(fd,'utf8'); }
    finally { fs.closeSync(fd); }
  } catch (error) { if (error.code === 'ENOENT') return defaults; throw error; }
  if (!text.endsWith('\n')) throw Error('incomplete machine.conf');
  const names = { DEVBOX_REBUILD_PLACEMENT: 'enabled', DEVBOX_INPUT_TTL_SECONDS: 'ttlSec', DEVBOX_INPUT_WAIT_CAP_SECONDS: 'maxWaitSec', DEVBOX_INPUT_SEED_MAX_SECONDS: 'seedMaxSec' };
  const seen = new Set();
  for (const line of text.split('\n')) {
    const at = line.indexOf('='); const key = line.slice(0,at).trim(); if (!names[key]) continue;
    const value = line.slice(at+1).trim();
    if (seen.has(key) || !/^\d+$/.test(value) || (key === 'DEVBOX_REBUILD_PLACEMENT' ? Number(value)>1 : Number(value)<1 || Number(value)>86400)) throw Error(`invalid ${key}`);
    seen.add(key); defaults[names[key]] = key === 'DEVBOX_REBUILD_PLACEMENT' ? value === '1' : Number(value);
  }
  return defaults;
}
export function median(values) {
  const sorted = values.filter(value => Number.isFinite(value) && value >= 0).toSorted((a,b) => a-b);
  if (!sorted.length) return null;
  const middle = Math.floor(sorted.length/2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle-1]+sorted[middle])/2;
}
export function observedCost(input, history) {
  const samples = history?.inputs?.[inputKey(input)] || [];
  return samples.length >= 3 ? median(samples) : input.costSec;
}
export function warmCost(history, declared) {
  const cold = median(history?.cold || []), warm = median(history?.warm || []);
  if (declared !== undefined && ((history?.cold?.length || 0)<3 || (history?.warm?.length || 0)<3)) return declared;
  return cold !== null && warm !== null ? Math.max(0, cold - warm) : declared;
}
export function warmInput(project, repoId, affinity, costSec) {
  return { name: 'warm.' + createHash('sha256').update(JSON.stringify([project, repoId, affinity])).digest('hex'), hash: 'none', rebuildable: true, costSec, sizeGiB: 0, warm: true };
}
export function placement(rows, inputs, indices, history = {}, { now = Date.now()/1000, ttlSec = 300, maxWaitSec = 2700, holds = {}, durations = {}, uploadRates = {}, deadlineSec = Infinity } = {}) {
  return rows.map(row => {
    const missing = inputs.filter(input => {
      const entry = indices[row.host]?.inputs?.[inputKey(input) + (input.warm ? '+' + row.slot : '')];
      return !entry || !Number.isFinite(entry.verifiedAt) || entry.verifiedAt > now || now-entry.verifiedAt >= ttlSec;
    });
    const hardReasons = missing.filter(input => !input.rebuildable).map(input => `missing non-rebuildable input ${input.name}`);
    const hold = holds[row.slot];
    const measured = [Number(hold?.expected_sec), durations[row.slot], Number(hold?.durationSec)]
      .find(value => Number.isFinite(value) && value > 0);
    const elapsed = Math.max(0, now - Number(hold?.start || now));
    const waitSec = hold ? Math.min(maxWaitSec, measured > elapsed ? measured - elapsed : measured || 300) : 0;
    const cold = uniqueInputs(missing).map(input => ({ input, upload: uploadEstimate(input, uploadRates[row.host], now) }));
    const rebuildSec = cold.reduce((sum,{input,upload}) => sum+Math.max(observedCost(input,history),upload?.estimateSec || 0),0);
    const transferSec = cold.reduce((sum,{upload})=>sum+(upload?.estimateSec || 0),0);
    const uploadBudget = !hardReasons.length && transferSec>0 && waitSec+rebuildSec>=deadlineSec;
    if(uploadBudget) hardReasons.push(`seed upload estimate ${Math.ceil(waitSec+rebuildSec)}s exceeds remaining input budget ${Math.floor(deadlineSec)}s`);
    const warm = inputs.find(input => input.warm && !missing.includes(input));
    return { slot: row.slot, host: row.host, waitSec, rebuildSec, totalSec: waitSec+rebuildSec, eligible: !hardReasons.length, hardReasons, missing: missing.map(input => input.name),
      cachedSeed: inputs.some(input=>input.archiveHash && !missing.includes(input)), transferSec,
      ...(cold.some(({input,upload}) => seedBytes(input) >= uploadProbeThreshold && !upload) ? { unmeasuredUpload: true } : {}),
      ...(uploadBudget ? { uploadBudget: cold.flatMap(({upload}) => upload ? [{ ...upload, remainingSec: deadlineSec }] : []) } : {}),
      ...(hold && measured > 0 ? {holderStart: String(hold.start), holderDurationSec: measured} : {}),
      ...(warm ? {warm: true, coldRebuildSec: rebuildSec+observedCost(warm,history)} : {}) };
  });
}
// Directories hash sorted relative UTF-8 names, file sizes and bytes; files hash their bytes.
export async function fingerprint(file) {
  const hash = createHash('sha256'); let bytes = 0; const files=[];
  const collect = (target, relative = '') => {
    if (path.resolve(target).split(path.sep).some(part => /^(?:login|cookies?|sessions?|\.netrc|\.npmrc|\.pypirc|\.ssh|\.aws|\.kube|\.env(?:\..*)?|\.git)$/i.test(part) || /\.(?:pem|p12|pfx|key|keystore)$/i.test(part))) throw Error('input path contains private state');
    const stat=fs.lstatSync(target);
    if(stat.isSymbolicLink() || (!stat.isFile() && !stat.isDirectory())) throw Error('input must contain only regular files/directories');
    if(stat.isDirectory()) for(const name of fs.readdirSync(target)) collect(path.join(target,name),relative ? `${relative}/${name}` : name);
    else files.push({target,relative,size:stat.size});
  };
  collect(file);
  files.sort((a,b)=>Buffer.compare(Buffer.from(a.relative),Buffer.from(b.relative)));
  for(const item of files) {
    if(item.relative) hash.update(`${item.relative}\n${item.size}\n`);
    for await(const chunk of fs.createReadStream(item.target)){hash.update(chunk);bytes+=chunk.length;}
  }
  return {hash:hash.digest('hex'),bytes};
}

const archiveCachePython = `import contextlib, fcntl, re, stat, subprocess
ARCHIVE_STALE_SECONDS=86400
ARCHIVE_MAX_BYTES=20*1073741824
ARCHIVE_MAX_FILES=128
ARCHIVE_EVICT_LIMIT=16
def archive_store():
    if d.get('inputsMount'): check_inputs_disk()
    cache=safe(root/'inputs'/'.archive-cache')
    cache.mkdir(parents=True,exist_ok=True)
    if cache.stat().st_uid!=os.getuid(): raise RuntimeError('archive cache owner mismatch')
    return cache
@contextlib.contextmanager
def archive_lock():
    cache=archive_store()
    fd=os.open(cache/'.maintenance.lock',os.O_CREAT|os.O_RDWR|os.O_NOFOLLOW,0o600)
    try:
        if os.fstat(fd).st_uid!=os.getuid() or not stat.S_ISREG(os.fstat(fd).st_mode): raise RuntimeError('archive lock owner/type mismatch')
        fcntl.flock(fd,fcntl.LOCK_EX)
        yield cache
    finally: os.close(fd)
def archive_process_start(pid):
    try: return pathlib.Path('/proc/'+str(pid)+'/stat').read_text().rsplit(')',1)[1].split()[19]
    except FileNotFoundError: return None
def archive_upload_alive(record):
    pid=record.get('pid')
    if type(pid)!=int or pid<=0 or record.get('uid')!=os.getuid(): return True
    try: os.kill(pid,0)
    except ProcessLookupError: return False
    except PermissionError: return True
    current=archive_process_start(pid)
    return current is None or record.get('start') is None or current==record['start']
def archive_remove(entry):
    # Only exact runner-owned, non-symlink children; the shell refuses an empty path.
    cache=archive_store()
    if entry.parent!=cache or entry.is_symlink() or entry.lstat().st_uid!=os.getuid(): raise RuntimeError('archive removal owner/path mismatch')
    subprocess.run(['bash','-c','rm -rf -- "\${archive_entry:?}"'],env={**os.environ,'archive_entry':str(entry)},check=True)
def archive_references(cache):
    refs=set(); runs=root/'runs'
    if not runs.exists(): return refs
    if runs.is_symlink() or runs.stat().st_uid!=os.getuid(): return None
    for count,ctl in enumerate(runs.iterdir()):
        if count>=4096: return None
        if not ctl.is_dir(): continue
        if ctl.is_symlink() or ctl.stat().st_uid!=os.getuid(): return None
        file=ctl/'inputs.json'
        if not file.exists(): continue
        try:
            if file.is_symlink() or not file.is_file() or file.stat().st_uid!=os.getuid() or file.stat().st_size>1048576: return None
            paths=json.loads(file.read_text())
            if not isinstance(paths,dict) or not all(isinstance(p,str) for p in paths.values()): return None
            # Preparation, live and unknown runs remain protected. Only a valid,
            # completed supervisor receipt permits discarding its references.
            done=ctl/'done.json'; completed=False
            if done.is_file() and not done.is_symlink() and done.stat().st_uid==os.getuid() and done.stat().st_size<=1048576:
                receipt=json.loads(done.read_text())
                completed=receipt.get('run')==ctl.name and receipt.get('gone') is True
            if completed:
                for name in ('owner.json','group.json'):
                    identity=ctl/name
                    if not identity.exists(): continue
                    if identity.is_symlink() or identity.stat().st_size>1048576: return None
                    record=json.loads(identity.read_text())
                    if record.get('run')!=ctl.name: return None
                    if archive_upload_alive({**record,'uid':os.getuid()}): completed=False
            if not completed:
                refs.update(pathlib.Path(p) for p in paths.values() if pathlib.Path(p).parent==cache)
        except (OSError,ValueError,TypeError,AttributeError): return None
    return refs
def archive_maintain(cache,protected):
    now=time.time(); files=[]; removed=0; inspected=0
    for entry in cache.iterdir():
        inspected+=1
        if inspected>4096: return
        info=entry.lstat()
        if entry.is_symlink() or info.st_uid!=os.getuid(): continue
        age=now-info.st_mtime
        if entry.name.startswith('tmp') and entry.is_dir() and age>=ARCHIVE_STALE_SECONDS:
            owner=entry/'.upload-owner.json'
            if owner.exists():
                try:
                    if owner.is_symlink() or owner.stat().st_uid!=os.getuid() or owner.stat().st_size>4096: continue
                    if archive_upload_alive(json.loads(owner.read_text())): continue
                except (OSError,ValueError,TypeError,AttributeError): continue
            # Legacy interrupted staging had no marker; UID plus a full day's age is required.
            if removed<ARCHIVE_EVICT_LIMIT: archive_remove(entry); removed+=1
        elif re.fullmatch('[a-f0-9]{64}',entry.name) and stat.S_ISREG(info.st_mode): files.append((info.st_mtime,info.st_size,entry))
    refs=archive_references(cache)
    if refs is None: return
    refs.add(protected)
    total=sum(size for _,size,_ in files); count=len(files)
    for modified,size,entry in sorted(files):
        age=now-modified
        if removed>=ARCHIVE_EVICT_LIMIT: break
        if entry in refs or age<ARCHIVE_STALE_SECONDS: continue
        if age<7*86400 and total<=ARCHIVE_MAX_BYTES and count<=ARCHIVE_MAX_FILES: continue
        archive_remove(entry); removed+=1; total-=size; count-=1
`;

export const inputPython = `import hashlib
root=pathlib.Path(d['root'])
private={'login','cookies','cookie','session','sessions','.netrc','.npmrc','.pypirc','.ssh','.aws','.kube','.env','.git'}
def safe(p):
    p=pathlib.Path(p)
    if not p.is_absolute() or '..' in p.parts or any(part.lower() in private or part.lower().startswith('.env.') or part.lower().endswith(('.pem','.p12','.pfx','.key','.keystore')) for part in p.parts):
        raise RuntimeError('input path contains private state')
    # The workspace root itself may be a symlink (a relocated workspace); only refuse links below it.
    for parent in [p,*p.parents]:
        if parent==root: break
        if parent.is_symlink(): raise RuntimeError('input symlink refused: '+str(parent))
    return p
def fingerprint(p):
    h=hashlib.sha256(); size=0
    files=sorted(p.rglob('*'),key=lambda f:f.relative_to(p).as_posix()) if p.is_dir() else [p]
    for file in files:
        safe(file)
        if file.is_dir(): continue
        if not file.is_file(): raise RuntimeError('input contains special file')
        if p.is_dir(): h.update((file.relative_to(p).as_posix()+'\\n'+str(file.stat().st_size)+'\\n').encode())
        with file.open('rb') as stream:
            while True:
                chunk=stream.read(1048576)
                if not chunk: break
                h.update(chunk); size+=len(chunk)
    return h.hexdigest(),size
${archiveCachePython}
records=[]
with archive_lock():
    for item in d['inputs']:
        verification_started=time.monotonic()
        target=safe(item['path']); valid=target.exists(); size=0
        if valid and item.get('warm'):
            meta=target/'.devbox-run.json'
            metadata=json.loads(meta.read_text()) if meta.is_file() else {}
            valid=(metadata.get('affinity')==d['affinity'] or item.get('legacyAffinityAt') and metadata.get('lastUsed',1e30)<=item['legacyAffinityAt']+1 and
                   (not metadata.get('affinity') or d.get('legacyAffinity') and metadata.get('affinity')==d['legacyAffinity']))
        elif valid and item['hash']!='none':
            actual,size=fingerprint(target); valid=actual==item.get('archiveHash',item['hash'])
            if item.get('archiveHash'): valid=valid and target.is_file()
        elif valid:
            size=sum(f.stat().st_size for f in target.rglob('*') if f.is_file()) if target.is_dir() else target.stat().st_size
        if valid and not item.get('warm') and item['sizeGiB']>0:
            valid=size<=item['sizeGiB']*1073741824
        if valid and target.parent==archive_store():
            if target.stat().st_uid!=os.getuid(): raise RuntimeError('archive cache file owner mismatch')
            if not d.get('readOnly'): target.chmod(0o444); os.utime(target,None)
        records.append({'key':item['key'],'present':valid,'path':str(target),'bytes':size,'verificationSec':time.monotonic()-verification_started})
print(json.dumps(records))
`;
export const seedPython = inputPython.slice(0,inputPython.indexOf('records=[]')) + `import tarfile, tempfile, shutil
seed_progress={'phase':'receive-extract','bytesReceived':0,'readSec':0,'extractSec':0,'verifySec':0,'publishSec':0}
seed_last_report=0
def report_seed(force=False):
    global seed_last_report
    now=time.monotonic()
    if force or now-seed_last_report>=5:
        print('DEVBOX_INPUT_SEED='+json.dumps(seed_progress),file=sys.stderr,flush=True)
        seed_last_report=now
class SeedReader:
    def read(self,size=-1):
        started=time.monotonic()
        chunk=sys.stdin.buffer.read(size)
        seed_progress['readSec']+=time.monotonic()-started
        seed_progress['bytesReceived']+=len(chunk)
        report_seed()
        return chunk
root=pathlib.Path(d['root']); target=safe(d['path'])
if not target.is_relative_to(root/'inputs') or target.is_symlink(): raise RuntimeError('seed destination outside input store')
if d.get('inputsMount'): check_inputs_disk(d['sizeGiB'])
target.parent.mkdir(parents=True,exist_ok=True)
if d.get('archiveHash') and target.exists() and (not target.is_file() or target.stat().st_uid!=os.getuid()): raise RuntimeError('archive cache file owner/type mismatch')
with archive_lock() as cache:
    if d.get('archiveHash'):
        if target.parent!=cache: raise RuntimeError('archive destination mismatch')
        archive_maintain(cache,target)
    staging_directory=tempfile.TemporaryDirectory(dir=target.parent)
    staging=pathlib.Path(staging_directory.name)
    (staging/'.upload-owner.json').write_text(json.dumps({'pid':os.getpid(),'uid':os.getuid(),'start':archive_process_start(os.getpid())}))
with staging_directory:
    report_seed(True)
    with tarfile.open(fileobj=SeedReader(),mode='r|') as archive:
        for member in archive:
            parts=pathlib.PurePosixPath(member.name).parts
            if not parts or parts[0]!='content' or member.name.startswith('/') or '..' in parts or not (member.isfile() or member.isdir()):
                raise RuntimeError('seed archive member refused')
            started=time.monotonic(); read_before=seed_progress['readSec']
            archive.extract(member,staging)
            seed_progress['extractSec']+=max(0,time.monotonic()-started-(seed_progress['readSec']-read_before))
    seed_progress['phase']='verify'; report_seed(True)
    started=time.monotonic()
    actual,size=fingerprint(staging/'content')
    seed_progress['verifySec']+=time.monotonic()-started
    if actual!=d.get('archiveHash',d['hash']) or size>d['sizeGiB']*1073741824: raise RuntimeError('seed hash/size mismatch')
    if d.get('archiveHash'): (staging/'content').chmod(0o444)
    seed_progress['phase']='publish'; report_seed(True)
    started=time.monotonic()
    # BC-148: another shard may have seeded the same input meanwhile; an identical target is success.
    if target.exists():
        existing,_=fingerprint(target)
        if existing!=d.get('archiveHash',d['hash']):
            if not d.get('archiveHash') or not target.is_file(): raise RuntimeError('seed target exists with different content; use a new hash')
            # This is the runner-owned immutable file cache; replace a corrupt entry atomically.
            (staging/'content').replace(target)
    else:
        try: (staging/'content').rename(target)
        except OSError:
            existing,_=fingerprint(target)
            if existing!=d.get('archiveHash',d['hash']): raise
    seed_progress['publishSec']+=time.monotonic()-started
    seed_progress['phase']='complete'; report_seed(True)
`;

// Only bounded numeric telemetry from the runner's seed receiver reaches receipts.
export function seedProgress(line) {
  const match = /^DEVBOX_INPUT_SEED=(\{[^\n]*\})\s*$/.exec(line);
  if (!match) return null;
  try {
    const value = JSON.parse(match[1]);
    if (!['receive-extract', 'verify', 'publish', 'complete'].includes(value.phase)) return null;
    const record = { phase: value.phase };
    for (const key of ['bytesReceived', 'readSec', 'extractSec', 'verifySec', 'publishSec']) {
      if (!Number.isFinite(value[key]) || value[key] < 0) return null;
      record[key] = value[key];
    }
    return record;
  } catch { return null; }
}
