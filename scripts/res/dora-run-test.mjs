import fs from 'node:fs';
import { checkIosIdcOptions } from './dora-ios-idc.mjs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { resolveTalkbackIdentity } from '../lib/worker-talkback.mjs';
import { expectedRegion } from './device-region.mjs';
import { command, DoraError, need } from './dora-common.mjs';
import { androidObservationSeconds, checkDoraAndroidAppUrl, coverageReferenceOptions, inspectProjectApk, evidencePath, idPattern } from './dora-project-actions.mjs';
import { doraProjectCli, taskDirectory } from './dora-project.mjs';
import { checkInstallTransport, doraLeaseCli } from './dora-ios-lease.mjs';
import { iosPreGrants } from './dora-ui.mjs';

const iosInstallOptions = ['transport', 'url-file', 'url-receipt'];

export function doraIdentity(options, env = process.env) {
  const context = Object.fromEntries(['by', 'project', 'task'].map(name =>
    [name, options[name] ?? env['RES_DEVICE_' + name.toUpperCase()]]));
  if (Object.values(context).some(value => !value)) {
    const worker = resolveTalkbackIdentity({ account: env.CODEX_WORKER_ACCOUNT, thread: env.CODEX_WORKER_THREAD, env });
    context.by ??= worker.name; context.project ??= worker.project; context.task ??= worker.task;
  }
  need(Object.values(context).every(value => idPattern.test(value ?? '') && !['.', '..'].includes(value)),
    'Dora requires the worker identity or --by, --project and --task');
  return context;
}

export async function artifactMetadata(artifact, platform, expected) {
  need(path.isAbsolute(artifact ?? '') && artifact.endsWith(platform === 'android' ? '.apk' : '.ipa'),
    'run-test requires an absolute APK or IPA path for the selected platform');
  const fd = fs.openSync(artifact, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  const digest = createHash('sha256');
  try {
    const info = fs.fstatSync(fd);
    need(info.isFile() && info.size > 0 && info.size <= 2 * 1024 ** 3, 'expected a bounded app artifact');
    for await (const chunk of fs.createReadStream('', { fd, autoClose: false })) digest.update(chunk);
  } finally { fs.closeSync(fd); }
  const sha256 = digest.digest('hex');
  need(!expected || sha256 === expected, 'artifact differs from the supplied SHA-256');
  if (platform === 'android') return { ...await inspectProjectApk(artifact), sha256 };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dora-inspect-'));
  try {
    const helper = fileURLToPath(new URL('./dora-ios-ipa.py', import.meta.url));
    const result = await command('/usr/bin/python3', ['-I', helper, artifact, path.join(dir, 'app.ipa'), sha256],
      'Dora IPA metadata', { timeout: 90_000 });
    need(result.code === 0, 'IPA metadata could not be verified');
    return { ...JSON.parse(result.output), sha256 };
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

export function tapOptions(value) {
  const coordinates = /^(\d+),(\d+)$/.exec(value);
  if (coordinates) return { x: coordinates[1], y: coordinates[2] };
  const selector = /^(id|text|desc):(.+)$/.exec(value);
  need(selector, '--tap requires X,Y or id:VALUE, text:VALUE, desc:VALUE');
  return { ['element-' + selector[1]]: selector[2] };
}

export async function doraRunTest(id, args, deps) {
  const { root, inspect = artifactMetadata } = deps;
  const names = ['by', 'project', 'task', 'artifact', 'bundle', 'sha256', 'name', 'model', 'os', 'sdk', 'idc', 'prefer-idc',
    'minutes', 'task-dir', 'tap', 'screenshot', 'record', 'record-out', 'approved-card', 'coverage-reference', 'coverage-reference-sha',
    'log-out', 'anr-out', 'observe-seconds', 'accept-prompts', 'cold-starts', 'url', 'region-check', 'expect-region', 'pre-grant', ...iosInstallOptions];
  const opts = {}, urls = [];
  for (let i = 0; i < args.length;) {
    const flag = args[i++], name = flag?.slice(2);
    if (flag === '--region-check') {
      need(!opts[name], 'duplicate --region-check');
      opts[name] = true;
      continue;
    }
    const value = args[i++];
    need(flag?.startsWith('--') && names.includes(name) && !Object.hasOwn(opts, name)
      && typeof value === 'string' && value.length && !/[\x00-\x1f\x7f]/.test(value), 'invalid Dora run-test option');
    if (name === 'url') urls.push(value);
    else opts[name] = value;
  }
  need(opts['expect-region'] === undefined || opts['region-check'], '--expect-region requires --region-check in run-test');
  let expected;
  try { expected = expectedRegion(opts['expect-region']); } catch (error) { throw new DoraError(error.message); }
  const platform = id === 'dora-android' ? 'android' : 'ios';
  need(platform === 'ios' || opts['pre-grant'] === undefined, '--pre-grant is Dora iOS only');
  iosPreGrants(opts['pre-grant']);
  need(platform === 'android' || opts.sdk === undefined, '--sdk is Android only; use --os for iOS');
  checkIosIdcOptions(opts, platform);
  const iosInstall = Object.fromEntries(iosInstallOptions.filter(name => Object.hasOwn(opts, name)).map(name => [name, opts[name]]));
  if (platform === 'ios') checkInstallTransport(iosInstall);
  else need(Object.keys(iosInstall).length === 0, '--transport, --url-file and --url-receipt are Dora iOS only');
  const coverageReference = coverageReferenceOptions(opts);
  need(platform === 'android' || !coverageReference, 'coverage references are Dora Android only');
  const context = doraIdentity(opts);
  const dir = deps.dir ?? taskDirectory(root, context, { supplied: opts['task-dir'] ?? process.env.CODEX_WORKER_TASK_DIR });
  const cold = opts['cold-starts'];
  const acceptPrompts = opts['accept-prompts'];
  need(acceptPrompts === undefined || platform === 'android' && cold === undefined && ['true', 'false'].includes(acceptPrompts),
    '--accept-prompts true|false applies only to ordinary Dora Android launch');
  need(cold !== undefined || !urls.length, '--url requires --cold-starts');
  if (cold !== undefined) {
    need(platform === 'android' && /^(?:[1-9]|10)$/.test(cold) && androidObservationSeconds(opts['observe-seconds']),
      '--cold-starts requires Dora Android, 1..10 launches and --observe-seconds 0..60');
    need(!opts.tap && !opts.screenshot && !opts.record && !opts['record-out'] && !opts['log-out'] && !opts['anr-out'],
      'Dora cold starts produce their own read-only evidence and do not accept input, recording or evidence overrides');
    need(urls.length <= 3, 'Dora cold starts allow up to three --url values');
    for (const url of urls) checkDoraAndroidAppUrl(url);
  }
  const iosObserve = platform === 'ios' && opts['observe-seconds'];
  if (iosObserve) need(/^(?:[1-9]\d?|[12]\d\d|300)$/.test(iosObserve), 'Dora iOS observation requires 1..300 seconds');
  need(platform === 'android' || !opts['log-out'] && !opts['anr-out'], 'Dora launch evidence requires an Android output path');
  const evidence = Object.fromEntries((platform === 'ios' ? [] : ['log-out', 'anr-out', 'observe-seconds']).filter(key => opts[key]).map(key => [key, opts[key]]));
  if (cold === undefined && Object.keys(evidence).length) {
    need(platform === 'android' && (evidence['log-out'] || evidence['anr-out']) && !opts.tap && !opts.screenshot && !opts.record,
      'Dora launch evidence requires an Android output path and no input or recording options');
    need(!evidence['anr-out'] || opts['approved-card'], 'Dora ANR evidence requires an Android marker exception card');
    for (const key of ['log-out', 'anr-out']) if (evidence[key]) evidencePath(dir, evidence[key]);
  }
  const metadata = await inspect(opts.artifact, platform, opts.sha256);
  need(!opts.bundle || opts.bundle === metadata.bundle, 'artifact bundle differs from --bundle');
  need(!opts.name || opts.name === metadata.name, 'artifact name differs from --name');
  const tap = opts.tap && tapOptions(opts.tap);
  if (opts.screenshot) evidencePath(dir, opts.screenshot);
  if (opts.record && platform === 'ios') return { status: 'UNSUPPORTED', device: id, reason: 'Dora iOS recording is unsupported; no lease acquired' };
  if (opts.record) need(/^\d+$/.test(opts.record) && Number(opts.record) >= 1 && Number(opts.record) <= 300,
    '--record requires 1..300 seconds');
  const capture = opts.record && evidencePath(dir, opts['record-out'] ?? path.join(dir, `dora-${randomUUID()}.mp4`));
  const leaseArgs = Object.entries({ ...context, idc: opts.idc, 'prefer-idc': opts['prefer-idc'], 'task-dir': dir, minutes: opts.minutes ?? '30', model: opts.model,
    ...(platform === 'android' ? { sdk: opts.sdk, os: opts.os } : { os: opts.os }),
    ...(platform === 'ios' ? {
      ready: path.join(dir, `dora-${randomUUID()}-ready.json`), receipt: path.join(dir, `dora-${randomUUID()}-receipt.json`) } : {}),
  }).filter(([, value]) => value !== undefined).flatMap(([name, value]) => ['--' + name, value]);
  let step = 'lease', failedIteration, region;
  const actions = [];
  const operate = async execute => {
    const run = async (verb, options, links, iteration) => {
      step = verb;
      failedIteration = iteration;
      const result = await execute(verb, options, links);
      need(!result?.status || result.status === 'PASS', result?.failure ?? `${verb} did not pass`);
      actions.push({ action: verb, ...result, ...(iteration && { iteration }) });
      return result;
    };
    const card = platform === 'android' && opts['approved-card'];
    const install = await run('install', { bundle: metadata.bundle, artifact: opts.artifact, sha256: metadata.sha256,
      ...(platform === 'android' ? { name: metadata.name } : iosInstall), ...(card && { 'approved-card': card }),
      ...(coverageReference && { 'coverage-reference': coverageReference.artifact, 'coverage-reference-sha': coverageReference.sha256 }) });
    const exception = install?.markerException;
    need(!evidence['anr-out'] || exception, 'Dora ANR evidence requires the card-pinned marker exception');
    const checkRegion = async iteration => {
      if (!opts['region-check']) return;
      const { bundle, verdict, expectedRegion, fields } = await run('region', { bundle: metadata.bundle,
        ...(platform === 'ios' && { 'launch-only': true }), ...(expected && { 'expect-region': expected }),
        ...(exception && { 'approved-card': card }) }, undefined, iteration);
      region = { device: id, bundle, verdict, expectedRegion, fields };
    };
    if (cold !== undefined) {
      const prefix = path.join(dir, `dora-cold-${randomUUID()}`);
      for (let iteration = 1; iteration <= Number(cold); iteration++) {
        await run('cold-start', { bundle: metadata.bundle, ...(exception && { 'approved-card': card }),
          out: `${prefix}-${String(iteration).padStart(2, '0')}`, 'observe-seconds': opts['observe-seconds'] }, urls, iteration);
        await checkRegion(iteration);
      }
      step = 'cleanup';
      return;
    }
    need(!exception || (!tap && !opts.screenshot && !capture), 'Dora marker exception run-test allows only install and launch');
    const iosRegion = platform === 'ios' && opts['region-check'];
    const launch = { bundle: metadata.bundle, ...(exception && { 'approved-card': card }), ...evidence,
      ...(acceptPrompts !== undefined && { 'accept-prompts': acceptPrompts }), ...(opts['pre-grant'] && { 'pre-grant': opts['pre-grant'] }),
      ...(iosRegion && { 'region-check': true }), ...(iosObserve && { 'observe-seconds': iosObserve }) };
    const first = await run('launch', launch);
    if (iosRegion && install?.install?.unattendedMarker === 'TTK_UNATTENDED_TEST'
        && first.capture?.markers?.region?.loggedIn === false
        && first.alerts?.some(grant => ['local-network', 'wireless-data'].includes(grant.permission))) {
      const stop = await run('terminate', { bundle: metadata.bundle });
      need(stop.running === false, 'Dora iOS retry requires verified process absence');
      await run('launch', { ...launch, 'region-retry': true });
    }
    await checkRegion();
    if (platform === 'ios') await run('get-current-app', { bundle: metadata.bundle });
    if (tap) await run('tap', { bundle: metadata.bundle, ...tap });
    if (tap && iosObserve) await run('alert', { bundle: metadata.bundle, accept: 'true', 'observe-seconds': iosObserve });
    if (opts.screenshot) await run('screenshot', { bundle: metadata.bundle, out: opts.screenshot,
      ...(platform === 'ios' && { optional: 'true' }) });
    if (capture) await run('record', { bundle: metadata.bundle, seconds: opts.record, out: capture });
    if (platform === 'android' && !exception) await run('terminate', { bundle: metadata.bundle });
    step = 'cleanup';
  };
  const leaseCli = deps.leaseCli ?? (platform === 'android' ? doraProjectCli : doraLeaseCli);
  const result = await leaseCli('dora-lease', leaseArgs, { ...deps, operate });
  return { ...result, device: id, bundle: metadata.bundle, artifactSha256: metadata.sha256, actions, ...(region && { region }),
    ...(result.status !== 'PASS' && { failedStep: step, ...(failedIteration && { failedIteration }) }) };
}
