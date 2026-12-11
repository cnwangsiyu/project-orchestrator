import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { rebuildVakHistory } from '../devbox-vak-history.mjs';
import { inputKey, manifest, placement } from '../lib/devbox-inputs.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'devbox-vak-history-'));
const git = (args, input) => execFileSync('git', args, { cwd: dir, input });
const rev = spec => git(['rev-parse', '--verify', spec]).toString().trim();
try {
  const source = 'apps/app-ui/src/vibe/VibeScreen.tsx';
  const write = (file, value) => fs.writeFileSync(path.join(dir, file), value);
  git(['init', '-q']);
  fs.mkdirSync(path.join(dir, path.dirname(source)), { recursive: true });
  const commitSource = value => {
    write(source, value);
    git(['add', '--', source]);
    git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', value]);
    return rev('HEAD');
  };
  const pinned = commitSource('historical');
  const specs = [pinned, `${pinned}^{tree}`, ...['apps', 'apps/app-ui', 'apps/app-ui/src', 'apps/app-ui/src/vibe', source].map(file => `${pinned}:${file}`)];
  const original = git(['pack-objects', '--stdout'], specs.map(rev).sort().join('\n') + '\n');
  const hash = createHash('sha256').update(original).digest('hex');
  const gitArchive = { hash, bytes: original.length };
  const plan = { gitFixtures: [{ commit: pinned, source, reference: 'origin/main' }], gitArchive };
  git(['update-ref', 'refs/remotes/origin/main', commitSource('newer')]);

  const target = path.join(dir, 'restored.pack');
  const declaration = rebuildVakHistory(dir, plan, target);
  assert.deepEqual(declaration, { name: 'vak-historical-git', hash, rebuildable: true, cost: '1s', size: original.length / 2**30, seed: target });
  assert.deepEqual(fs.readFileSync(target), original);
  assert.throws(() => rebuildVakHistory(dir, plan, target), { code: 'EEXIST' });
  const refused = path.join(dir, 'refused.pack');
  assert.throws(() => rebuildVakHistory(dir, { ...plan, gitArchive: { ...gitArchive, hash: 'b'.repeat(64) } }, refused), /does not match the plan SHA-256\/size/);
  assert.throws(() => rebuildVakHistory(dir, { ...plan, gitFixtures: [{ commit: 'a'.repeat(40), source }] }, refused), /object missing/);
  assert.throws(() => rebuildVakHistory(dir, { ...plan, gitFixtures: [{ commit: pinned, source: 'apps/app-ui/src/../other.ts' }] }, refused), /invalid VAK historical Git plan/);
  assert.ok(!fs.existsSync(refused));

  const inputs = manifest([declaration]);
  const rows = [{ slot: 'slot-warm', host: 'warm' }, { slot: 'slot-cold', host: 'cold' }];
  const indices = { warm: { inputs: { [inputKey(inputs[0])]: { verifiedAt: 100 } } } };
  const planRows = placement(rows, inputs, indices, {}, { now: 101 });
  assert.deepEqual(planRows.map(({ eligible, missing, rebuildSec }) => [eligible, missing, rebuildSec]),
    [[true, [], 0], [true, ['vak-historical-git'], 1]]);
} finally { fs.rmSync(dir, { recursive: true, force: true }); }
console.log('devbox VAK history scenarios: passed');
