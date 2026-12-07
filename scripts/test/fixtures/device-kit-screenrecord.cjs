// Fake-device recording supervisor. Its files live only in this suite's scratch dir.
const fs = require('node:fs');
const path = require('node:path');
const [file, seconds, lifetime] = process.argv.slice(2);
const state = () => JSON.parse(fs.readFileSync(process.env.FIXTURE_STATE));
const local = path.join(process.env.RES_DIR, path.basename(file));
const initial = state();
const pendingDir = path.join(process.env.RES_DIR, 'locks', 'screenrecord-pending');
const pending = fs.readdirSync(pendingDir).map(name => JSON.parse(fs.readFileSync(path.join(pendingDir, name))))
  .find(entry => entry.deviceFile === file && entry.status === 'PENDING');
if (!pending || JSON.parse(fs.readFileSync(pending.receiptPath)).status !== 'PENDING'
  || (fs.statSync(pending.receiptPath).mode & 0o777) !== 0o600) throw Error('durable pending receipt missing before recorder start');
const mp4 = Buffer.from('000000186674797069736f6d0000020069736f6d6d703432', 'hex');
if (initial.recordStartFile) fs.writeFileSync(initial.recordStartFile, file);
if (initial.recordPidFile) fs.writeFileSync(initial.recordPidFile, String(process.pid));
if (!initial.recordNoFile) fs.writeFileSync(local, initial.recordEmpty ? '' : mp4, { mode: 0o600 });
process.stdout.write(`START ${process.pid}\n`);
let done = false;
const start = Date.now(), deadline = start + Number(lifetime) * 1000;
const cleanup = () => {
  clearInterval(timer);
  const current = state();
  if (current.recordCleanupFailure) { process.stdout.write('REMOVE_FAILED\n'); return; }
  for (const suffix of ['', '.stop', '.finish']) fs.rmSync(local + suffix, { force: true });
  process.stdout.write('REMOVED\n');
};
const finish = () => {
  if (done) return;
  done = true;
  const current = state();
  if (current.recordBackgroundAtEnd) {
    fs.writeFileSync(process.env.FIXTURE_STATE, JSON.stringify({ ...current, background: true }));
  }
  process.stdout.write(`DONE ${current.recordExitCode ?? 0}\n`);
};
const timer = setInterval(() => {
  const s = state();
  if (fs.existsSync(local + '.stop') || !s.recordHold && Date.now() - start >= (s.recordHoldMs ?? Number(seconds) * 1000)) finish();
  if (done && fs.existsSync(local + '.finish') || Date.now() >= deadline) cleanup();
}, 25);
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.once(signal, cleanup);
