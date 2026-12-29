// A remote command is one argument of the remote shell. Linux limits one argument to 131,072 bytes, macOS does not,
// so check the size as well as the result.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import readWire from './fixtures/devbox-wire.cjs';
import { remoteCommand, remoteScripts } from '../devbox-run.mjs';

const MAX_ARG = 131072, bytes = text => Buffer.byteLength(text);
const shell = command => spawnSync('/bin/bash', ['-c', command], { encoding: 'utf8', timeout: 30000, maxBuffer: 8 << 20 });
const echo = "import sys, json, base64\nd=json.loads(base64.b64decode(sys.argv[1]))\ndef late(): return d['text']\nprint(late(), len(sys.argv), 'd' in globals(), __name__)\nsys.exit(d['code'])\n";

// A short command keeps the plain form that fixtures and process listings read.
const plain = remoteCommand('probe', echo, { text: "it's", code: 3 });
assert.ok(plain.startsWith("# devbox-run:probe\npython3 -c 'import sys, json, base64"));
let result = shell(plain); assert.equal(result.status, 3); assert.equal(result.stdout, "it's 2 True __main__\n");

// A long one is packed and behaves the same: arguments, globals, exit code, quoting and non-ASCII text.
const text = "it's 中文 " + 'x'.repeat(200_000), long = remoteCommand('probe', echo, { text, code: 7 });
assert.ok(long.startsWith('# devbox-run:probe\n')); assert.ok(bytes(long) < MAX_ARG, `${bytes(long)} bytes`);
result = shell(long); assert.equal(result.stderr, ''); assert.equal(result.status, 7); assert.equal(result.stdout, text + ' 2 True __main__\n');

// The case of 12-29: `run` carries a unit plan. Leave room for plans far longer than the 15 KB one that failed.
const units = Array.from({ length: 1200 }, (_, i) => `packages/${randomBytes(9).toString('hex')}/unit-${i}.test.ts`);
const job = remoteCommand('units', remoteScripts.units, { control: '/data/runs/x', command: 'node --test {}', units, execution: { mode: 'serial' } });
const run = remoteCommand('run', remoteScripts.run, { control: '/data/runs/x', workspace: '/data/wt/x', command: job, env: {}, seconds: 60 });
assert.ok(bytes(units.join('')) > 40_000); assert.ok(bytes(job) < MAX_ARG - 4096); assert.ok(bytes(run) < MAX_ARG - 4096, `${bytes(run)} bytes`);

// Too long even when packed: refuse with a clear reason before anything is sent.
assert.throws(() => remoteCommand('run', echo, { text: randomBytes(200_000).toString('hex') }), /too long for the remote shell: \d+ bytes after compression/);
// Every fake ssh reads both forms through one fixture; a private copy breaks as soon as its operation grows past the limit.
for (const [command, op, data] of [[plain, 'probe', { text: "it's", code: 3 }], [long, 'probe', { text, code: 7 }]]) {
  const read = readWire(command); assert.deepEqual([read.op, read.script, read.data], [op, echo, data]);
  assert.equal(readWire(read.rewrite(script => script)).script, echo);
  result = shell(read.rewrite(script => script.replace("return d['text']", "return 'it' + \"'s edited\"")));
  assert.equal(result.stderr, ''); assert.equal(result.stdout, "it's edited 2 True __main__\n"); assert.equal(result.status, data.code);
}
assert.equal(readWire(readWire(run).data.command).script, remoteScripts.units);
const here = new URL('./', import.meta.url), ownParser = "'([A-Za-z0-9+/=]" + "+)'$/";
assert.deepEqual(fs.readdirSync(here, { recursive: true }).filter(name => /\.[cm]?js$/.test(name)
  && fs.readFileSync(new URL(name, here), 'utf8').includes(ownParser)), ['fixtures/devbox-wire.cjs'], 'use fixtures/devbox-wire.cjs to read a devbox-run command');
console.log(`PASS long remote commands: plain when short, packed when long, ${bytes(run)} bytes for a ${units.length}-unit run`);
