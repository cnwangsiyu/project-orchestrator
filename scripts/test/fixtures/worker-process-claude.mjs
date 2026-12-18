import fs from 'node:fs';
import { spawnSync } from 'node:child_process';

const settings = JSON.parse(process.argv[process.argv.indexOf('--settings') + 1]);
const thread = process.argv[process.argv.indexOf('--session-id') + 1];
const result = spawnSync('/bin/bash', ['-c', '(exec /bin/sleep 60) </dev/null >/dev/null 2>&1 & printf %s "$!"'],
  { encoding: 'utf8', env: { ...process.env, ...settings.env } });
if (result.status !== 0) throw Error('Claude Bash fixture failed');
fs.writeFileSync('claude-fixture.json', JSON.stringify({ thread, settings, orphan: Number(result.stdout) }));
