#!/usr/bin/env node
import { spawnSync } from 'node:child_process';

const usage = 'Usage: node scripts/bits-job.mjs get <jobId> [--fields a,b,c]';
const sensitive = /token|secret|passw(?:or)?d|cookie|auth|credential|key|sign|(?:^|[^a-z])(?:ak|sk)(?:[^a-z]|$)/i;
const fieldName = name => name.toLowerCase().replaceAll('_', '');
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function project(record, schema) {
  if (!object(record)) return;
  const entries = [];
  for (const [name, value] of Object.entries(record)) {
    if (sensitive.test(name)) continue;
    const clean = schema.get(fieldName(name))?.(value);
    if (clean !== undefined) entries.push([name, clean]);
  }
  if (entries.length) return Object.fromEntries(entries);
}

const schema = (...groups) => new Map(groups.flatMap(([names, clean]) => names.split(' ').map(name => [name, clean])));
const matches = pattern => value => typeof value === 'string' && pattern.test(value) ? value : undefined;
const number = value => Number.isFinite(value) && value >= 0 ? value : undefined;
const digits = matches(/^\d{1,20}$/);
const numeric = value => number(value) ?? digits(value);
const timestamp = value => numeric(value) ?? matches(/^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:?\d{2})?)?$/)(value);
const branch = matches(/^[\p{L}\p{N}._/-]{1,255}$/u);
const commit = matches(/^[a-f\d]{7,64}$/i);
const status = value => number(value) ?? matches(/^[a-z\d_-]{1,40}(?: [a-z\d_-]{1,20})?$/i)(value);
const artifactName = matches(/^[\p{L}\p{N}][\p{L}\p{N} ._()+-]{0,254}$/u);

function artifactUrl(value) {
  if (typeof value !== 'string' || !/^https?:\/\//i.test(value)) return;
  const url = URL.parse(value);
  if (url) return url.origin + url.pathname;
}

function list(values, clean) {
  if (!Array.isArray(values)) return;
  const result = values.map(clean).filter(value => value !== undefined);
  if (result.length || !values.length) return result;
}

// A summary is a fixed label, never an excerpt of the server's arbitrary text.
function errorSummary(value) {
  if (typeof value !== 'string' || !value.trim()) return;
  if (/\btim(?:e[ -]?out|ed out)\b/i.test(value)) return 'Build timed out';
  if (/\bpermission denied\b/i.test(value)) return 'Build permission denied';
  if (/\b(?:compilation|compile) failed\b/i.test(value)) return 'Compilation failed';
  return 'Build error (details withheld)';
}
const errorCode = value => numeric(value) ?? matches(/^[A-Z][A-Z\d_]{0,39}$/)(value);
const errorFields = schema(['code errorcode', errorCode], ['summary message', errorSummary]);
const artifactFields = schema(['name artifactname filename', artifactName], ['url artifacturl downloadurl', artifactUrl]);
const cleanArtifact = value => project(value, artifactFields);
const jobFields = schema(
  ['id jobid', numeric],
  ['status jobstatus statustext', status],
  ['created createdat createtime updated updatedat updatetime started startedat starttime finished finishedat finishtime ended endedat endtime completedat completetime', timestamp],
  ['branch projectbranch gitbranch', branch],
  ['commit commitid commitsha projectcommit gitcommit sha', commit],
  ['duration durationms durationseconds durationsec', numeric],
  ['artifactname', artifactName], ['artifacturl', artifactUrl],
  ['artifactnames', value => list(value, artifactName)], ['artifacturls', value => list(value, artifactUrl)],
  ['artifact artifacts', value => list(value, cleanArtifact) ?? cleanArtifact(value)],
  ['errorcode', errorCode], ['errorsummary errormessage errormsg', errorSummary],
  ['error', value => project(value, errorFields) ?? errorSummary(value)],
);

function fail(message) {
  console.error(`bits-job: ${message}`);
  process.exitCode = 1;
}

function main(args) {
  if (args.length === 1 && args[0] === '--help') { console.log(usage); return; }
  const [action, id, option, fields] = args;
  if (action !== 'get' || !digits(id) || Number(id) < 1 || !Number.isSafeInteger(Number(id)) ||
      (args.length !== 2 && !(args.length === 4 && option === '--fields' && fields.trim()))) {
    fail(usage);
    return;
  }
  const selected = fields && new Set(fields.split(',').map(name => name.trim())
    .filter(name => !sensitive.test(name)).map(fieldName));
  const result = spawnSync('bytedcli', ['--no-auto-upgrade', '--json', 'bits', 'client', 'workflow', 'job', 'get', '--job-id', id], {
    stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8', timeout: 60_000, killSignal: 'SIGKILL', maxBuffer: 8 * 2 ** 20,
  });
  // Only report locally generated diagnostics; error objects can contain subprocess output.
  if (result.error?.code === 'ENOENT') return fail('bytedcli is not available on PATH');
  if (result.error?.code === 'ETIMEDOUT') return fail('bytedcli timed out (output withheld)');
  if (result.error?.code === 'ENOBUFS') return fail('bytedcli output exceeded the capture limit (output withheld)');
  if (result.error || result.status !== 0) return fail('bytedcli job lookup failed (output withheld)');

  let reply;
  try { reply = JSON.parse(result.stdout); }
  catch { return fail('bytedcli did not return valid JSON (output withheld)'); }
  if (reply?.ok === false || reply?.success === false) return fail('bytedcli job lookup failed (output withheld)');
  const job = project(reply, jobFields) ?? project(reply?.data, jobFields);
  if (!job) return fail('bytedcli did not return recognized job fields (output withheld)');
  console.log(JSON.stringify(selected ? Object.fromEntries(Object.entries(job).filter(([name]) => selected.has(fieldName(name)))) : job, null, 2));
}

main(process.argv.slice(2));
