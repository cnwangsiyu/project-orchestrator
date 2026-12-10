import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execute } from '../devbox-run.mjs';
import { remote as mini2Remote } from '../mini2-run.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-path-'));
const originalPath = process.env.PATH;
const originalMarker = process.env.FIXTURE_MARKER;
try {
  const env = { PATH: '/usr/bin:/opt/homebrew/sbin:/bin:/opt/homebrew/sbin:/usr/bin', FIXTURE_MARKER: 'keep-me' };
  const result = await execute(process.execPath, ['-p', 'JSON.stringify([process.env.PATH, process.env.FIXTURE_MARKER])'], { env });
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), ['/opt/homebrew/bin:/usr/bin:/opt/homebrew/sbin:/bin:/usr/bin', 'keep-me']);
  assert.equal(env.PATH, '/usr/bin:/opt/homebrew/sbin:/bin:/opt/homebrew/sbin:/usr/bin');
  assert.equal(process.env.PATH, originalPath);
  console.log('ok   devbox local subprocess keeps the explicit env and only deduplicates Homebrew entries');

  // Stop at the local probe so this exercises Mini2's actual launcher without SSH.
  const probe = path.join(tmp, 'probe.txt');
  fs.writeFileSync(path.join(tmp, 'python3'), `#!/bin/sh\nprintf '%s\\n%s\\n' "$PATH" "$FIXTURE_MARKER" > "${probe}"\nexit 1\n`, { mode: 0o700 });
  const callerPath = `${tmp}:/opt/homebrew/bin:/opt/homebrew/sbin:/usr/bin:/bin:/opt/homebrew/bin`;
  process.env.PATH = callerPath;
  process.env.FIXTURE_MARKER = 'keep-me';
  await assert.rejects(mini2Remote('inspect', {}), { recoveryReason: 'host-unreachable' });
  assert.equal(fs.readFileSync(probe, 'utf8'), `${tmp}:/opt/homebrew/bin:/opt/homebrew/sbin:/usr/bin:/bin\nkeep-me\n`);
  assert.equal(process.env.PATH, callerPath);
  console.log('ok   Mini2 local link probe receives both Homebrew dirs without changing the parent env');
} finally {
  if (originalPath === undefined) delete process.env.PATH; else process.env.PATH = originalPath;
  if (originalMarker === undefined) delete process.env.FIXTURE_MARKER; else process.env.FIXTURE_MARKER = originalMarker;
  fs.rmSync(tmp, { recursive: true, force: true });
}
