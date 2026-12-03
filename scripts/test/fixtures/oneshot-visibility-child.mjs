import fs from 'node:fs';
import path from 'node:path';

const [dir] = process.argv.slice(2), parent = process.ppid;
let registered = false;
try {
  const events = fs.readFileSync(path.join(process.env.RULES_SHARED, 'worker-events.jsonl'), 'utf8');
  registered = events.trim().split('\n').map(JSON.parse).some(row => row.event === 'running' && row.pid === parent);
} catch {}
fs.writeFileSync(path.join(dir, 'ready.json'), JSON.stringify({ pid: process.pid, registered, noAutoUpgrade: process.env.BYTEDCLI_NO_AUTO_UPGRADE }));
const timer = setInterval(() => {
  // A killed wrapper cannot clean up its process group. Keep this fixture bounded.
  if (process.ppid !== parent) process.exit(0);
  const control = path.join(dir, 'exit-code');
  if (!fs.existsSync(control)) return;
  const code = Number(fs.readFileSync(control, 'utf8'));
  fs.writeFileSync(path.join(dir, 'codex-last.md'), code ? 'Synthetic failure.\n' : 'Synthetic success.\n');
  clearInterval(timer);
  process.exit(code);
}, 20);
setTimeout(() => process.exit(1), 60000).unref();
