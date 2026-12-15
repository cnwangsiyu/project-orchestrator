import '../lib/suite-direct-hint.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bits-job-fixtures-'));
const cli = fileURLToPath(new URL('../bits-job.mjs', import.meta.url));
const marker = 'SYNTHETIC_DO_NOT_PRINT';
try {
  fs.writeFileSync(path.join(root, 'bytedcli'), `#!/usr/bin/env node
const expected = ['--no-auto-upgrade','--json','bits','client','workflow','job','get','--job-id','123'];
if (JSON.stringify(process.argv.slice(2)) !== JSON.stringify(expected)) process.exit(97);
console.error(${JSON.stringify(marker)});
if (process.env.FIXTURE_STATUS === 'overflow') process.stdout.write('x'.repeat(9 * 2 ** 20));
else {
  process.exitCode = Number(process.env.FIXTURE_STATUS);
  process.stdout.write(process.env.FIXTURE_BODY);
}
`, { mode: 0o700 });
  const run = (body, { args = ['get', '123'], status = 0, noCli = false } = {}) => {
    const result = spawnSync(process.execPath, [cli, ...args], {
      encoding: 'utf8', timeout: 10_000,
      env: { ...process.env, PATH: noCli ? path.join(root, 'missing') : `${root}:${path.dirname(process.execPath)}:${process.env.PATH}`,
        FIXTURE_BODY: body, FIXTURE_STATUS: String(status) },
    });
    assert.ifError(result.error);
    assert.ok(!`${result.stdout}${result.stderr}`.includes(marker), 'subprocess marker escaped');
    return result;
  };
  const get = (job, args) => {
    const result = run(JSON.stringify(job), { args });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, '');
    return JSON.parse(result.stdout);
  };

  const job = JSON.parse('{"__proto__":{"status":"wrong"}}');
  Object.assign(job, {
    jobId: 123, status: 'failed', created_at: '2026-12-01T12:30:00Z', startTime: 1796128200,
    finishTime: '1796128300', projectBranch: 'refs/heads/release/1.2', projectCommit: 'a'.repeat(40), duration_ms: 100000,
    artifacts: [
      { name: 'fixture.ipa', download_url: `https://${marker}:fake@example.test/a/fixture.ipa?download=${marker}#${marker}`,
        signingInfo: marker, artifactKey: marker, ak: marker, sk: marker, metadata: { url: `https://example.test/${marker}` } },
      { name: { cookie: marker }, url: `file:///${marker}`, token: marker },
      { name: 'fixture.zip', url: `https://example.test/fixture.zip?cache=${marker}` },
    ],
    artifactUrl: `https://example.test/other.ipa?unlabeled=${marker}`,
    error: { code: 'BUILD_TIMEOUT', message: `build timed out: ${marker}`, authCookie: marker, causes: [{ secret: marker }] },
    error_summary: `unexpected diagnostic ${marker}`,
    TOKEN: marker, access_key: marker, s_k: marker, password: marker, credential: marker, unknown: { id: marker },
    branch: { cookie: marker }, duration: [marker], artifactName: `https://example.test/?${marker}`,
  });
  const expected = {
    jobId: 123, status: 'failed', created_at: '2026-12-01T12:30:00Z', startTime: 1796128200,
    finishTime: '1796128300', projectBranch: 'refs/heads/release/1.2', projectCommit: 'a'.repeat(40), duration_ms: 100000,
    artifacts: [{ name: 'fixture.ipa', download_url: 'https://example.test/a/fixture.ipa' },
      { name: 'fixture.zip', url: 'https://example.test/fixture.zip' }],
    artifactUrl: 'https://example.test/other.ipa', error: { code: 'BUILD_TIMEOUT', message: 'Build timed out' },
    error_summary: 'Build error (details withheld)',
  };
  assert.deepEqual(get(job), expected);
  assert.deepEqual(get({ ok: true, data: job, credential: marker }), expected);
  assert.deepEqual(get(job, ['get', '123', '--fields', 'status, job_id, artifacts, TOKEN,access_key,unknown,__proto__']),
    { jobId: 123, status: 'failed', artifacts: expected.artifacts });
  assert.deepEqual(get(job, ['get', '123', '--fields', 'credential,artifacts.url']), {});

  function failure(body, options, message) {
    const result = run(body, options);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, message);
  }
  failure(`truncated {"text":"${marker}"`, {}, /did not return valid JSON \(output withheld\)/);
  failure(JSON.stringify(job), { status: 42 }, /lookup failed \(output withheld\)/);
  failure(JSON.stringify({ ok: false, data: job, error: marker }), {}, /lookup failed \(output withheld\)/);
  failure(JSON.stringify({ token: marker }), {}, /did not return recognized job fields/);
  failure('null', {}, /did not return recognized job fields/);
  failure('', { status: 'overflow' }, /exceeded the capture limit/);
  failure('', { noCli: true }, /not available on PATH/);
  for (const args of [['get', '--help'], ['get', '9007199254740993'], ['get', '123', '--fields'], ['get', '123', '--nomask']]) {
    failure(JSON.stringify(job), { args }, /Usage:/);
  }
} finally { fs.rmSync(root, { recursive: true, force: true }); }
console.log('PASS safe BITS job projection, field selection and masked failures');
