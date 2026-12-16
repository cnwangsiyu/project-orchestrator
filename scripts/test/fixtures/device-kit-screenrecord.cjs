// Fake-device recording supervisor. Its files live only in this suite's scratch dir.
const fs = require('node:fs');
const path = require('node:path');
const [file, , lifetime] = process.argv.slice(2);
const state = () => JSON.parse(fs.readFileSync(process.env.FIXTURE_STATE));
const local = path.join(process.env.RES_DIR, path.basename(file));
const initial = state();
const pendingDir = path.join(process.env.RES_DIR, 'locks', 'screenrecord-pending');
const pending = fs.readdirSync(pendingDir).map(name => JSON.parse(fs.readFileSync(path.join(pendingDir, name))))
  .find(entry => entry.deviceFile === file && entry.status === 'PENDING');
if (!pending || JSON.parse(fs.readFileSync(pending.receiptPath)).status !== 'PENDING'
  || (fs.statSync(pending.receiptPath).mode & 0o777) !== 0o600) throw Error('durable pending receipt missing before recorder start');
const ftyp = Buffer.from('000000186674797069736f6d0000020069736f6d6d703432', 'hex');
const moov = Buffer.from('000000086d6f6f76', 'hex');
const samples = { 'no-ftyp': Buffer.from('not a recording'), 'not-finalized': ftyp,
  truncated: Buffer.concat([ftyp, Buffer.from('000000206d646174', 'hex')]) };
const mp4 = samples[initial.recordFormat] ?? Buffer.concat([ftyp, moov]);
if (initial.recordPidFile) fs.writeFileSync(initial.recordPidFile, String(process.pid));
if (!initial.recordNoFile) fs.writeFileSync(local, initial.recordEmpty ? '' : mp4, { mode: 0o600 });
let done = false;
const deadline = performance.now() + Number(lifetime) * 1000;
const acknowledgement = () => {
  try { return fs.readFileSync(local + '.finish', 'utf8'); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
};
const cleanup = (ack = acknowledgement()) => {
  clearInterval(timer);
  if (state().recordCleanupFailure) { process.stdout.write('REMOVE_FAILED\n'); return; }
  for (const suffix of [...(ack === 'finish' ? [''] : []), '.stop', '.finish']) fs.rmSync(local + suffix, { force: true });
  process.stdout.write(fs.existsSync(local) ? 'PRESENT\n' : 'REMOVED\n');
};
const finish = () => {
  if (done) return;
  done = true;
  const current = state();
  if (current.recordBackgroundAtEnd) {
    const next = process.env.FIXTURE_STATE + '.' + process.pid;
    fs.writeFileSync(next, JSON.stringify({ ...current, background: true })); fs.renameSync(next, process.env.FIXTURE_STATE);
  }
  process.stdout.write(`DONE ${current.recordExitCode ?? 0}\n`);
};
const timer = setInterval(() => {
  if (!done && (fs.existsSync(local + '.stop') || !state().recordHold)) finish();
  // The mock control command creates the marker before filling it, just like adb.
  const ack = done && acknowledgement();
  if (ack === 'finish' || ack === 'keep' || performance.now() >= deadline) cleanup(ack);
}, 25);
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.once(signal, () => cleanup());
process.stdout.write(`START ${process.pid}\n`);
// A ready marker must not let the test kill us before the capture exists.
if (initial.recordStartFile) {
  const ready = initial.recordStartFile + '.' + process.pid;
  fs.writeFileSync(ready, file);
  fs.renameSync(ready, initial.recordStartFile);
}
// Fixtures that exercise a completed pull do not need to spend the requested
// capture time; the held scenarios still require an explicit stop to finish.
if (!initial.recordHold) finish();
