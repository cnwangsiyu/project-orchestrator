import fs from 'node:fs';
import { checkIosIdcOptions } from './dora-ios-idc.mjs';
import { sameProject } from '../lib/project-aliases.mjs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { doraIdentity } from './dora-run-test.mjs';
import { taskDirectory, withLeaseOwner, writeNew } from './dora-lease-common.mjs';
import { dora, need, safeMessage, occupiedCount } from './dora-common.mjs';

const cli = fileURLToPath(new URL('../device.mjs', import.meta.url));
const json = value => JSON.stringify(value, null, 2) + '\n';


export function startController(id, args, onReady, launch = spawn) {
  const child = launch(process.execPath, [cli, 'dora-lease', id, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
  let buffered = '', frame = '', final, readyRow, finishReady;
  const ready = new Promise(resolve => { finishReady = resolve; });
  child.stderr.resume(); // Native output is never forwarded as pool evidence.
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    buffered += chunk;
    if (buffered.length + frame.length > 1024 * 1024) { child.kill('SIGTERM'); return; }
    for (;;) {
      const end = buffered.indexOf('\n');
      if (end < 0) break;
      const line = buffered.slice(0, end); buffered = buffered.slice(end + 1);
      frame += line + '\n';
      let row; try { row = JSON.parse(frame); frame = ''; } catch { continue; }
      if (['LEASED', 'READY'].includes(row.status) && !readyRow) { readyRow = row; onReady(row); finishReady(row); }
      else final = row;
    }
  });
  const done = new Promise(resolve => {
    child.on('error', () => { finishReady(null); resolve({ status: 'FAILED', failure: 'Dora controller could not start' }); });
    child.on('close', code => { finishReady(null); resolve(final ?? { status: 'UNVERIFIED', exit: code }); });
  });
  return { ready, done, stop: () => { if (child.exitCode === null && !child.signalCode) child.kill('SIGTERM'); } };
}

export async function releasePoolSessions(sessions, context, deps) {
  const results = [];
  for (const session of sessions) {
    const owner = { ...context, by: session.by ?? context.by };
    try {
      const args = Object.entries(owner).flatMap(([name, value]) => ['--' + name, value]);
      const android = session.device === 'dora-android';
      const { doraProjectCli } = await import('./dora-project.mjs');
      const { doraLeaseCli } = await import('./dora-ios-lease.mjs');
      const handle = android ? session.generation : session.session;
      need(typeof handle === 'string', 'pool session is missing its lease handle');
      const run = deps.release ?? (android ? doraProjectCli : doraLeaseCli);
      const row = await run(android ? 'dora-release' : 'release', [...args, android ? '--lease' : '--session', handle],
        { ...deps, profile: deps.leaseProfiles?.[session.device] });
      results.push({ device: session.device, handle, ...row });
    } catch (error) {
      let receipt;
      try {
        const value = JSON.parse(fs.readFileSync(session.receipt, 'utf8'));
        if (['project', 'task', 'by'].every(name => value[name] === owner[name])) receipt = value;
      } catch { /* An absent final receipt remains unverified. */ }
      results.push(receipt ?? { status: 'UNVERIFIED', failure: safeMessage(error), receipt: session.receipt });
    }
  }
  return { status: results.every(row => row.cleanup?.release === 'generation absent'
    && !Object.values(row.cleanup).includes('UNVERIFIED')) ? 'PASS' : 'UNVERIFIED', results };
}

export async function doraPool(args, deps) {
  const opts = {};
  for (let i = 0; i < args.length; i++) {
    const name = args[i]?.slice(2);
    need(args[i]?.startsWith('--') && ['by', 'project', 'task', 'count', 'task-dir', 'platform', 'minutes', 'model', 'os', 'sdk', 'idc', 'prefer-idc', 'release-all'].includes(name)
      && !Object.hasOwn(opts, name), 'invalid Dora pool option');
    opts[name] = name === 'release-all' ? true : args[++i];
    need(opts[name] === true || typeof opts[name] === 'string' && opts[name].length && !/[\x00-\x1f]/.test(opts[name]), 'invalid Dora pool option value');
  }
  const context = doraIdentity(opts), dir = deps.dir ?? taskDirectory(deps.root, context, { supplied: opts['task-dir'] ?? process.env.CODEX_WORKER_TASK_DIR });
  if (opts['release-all']) {
    need(opts.idc === undefined && opts['prefer-idc'] === undefined, 'Dora IDC selectors require iOS pool acquisition');
    const sessions = [];
    for (const name of fs.readdirSync(dir).filter(name => /^dora-pool-[a-f0-9-]+\.json$/.test(name))) {
      const file = path.join(dir, name), stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.size > 64 * 1024) continue;
      const row = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (row.task === context.task && sameProject(row.project, context.project, deps.root)) {
        const owner = doraIdentity(row);
        sessions.push(...row.sessions.map(session => ({ ...session, by: owner.by })));
      }
    }
    return releasePoolSessions(sessions, context, deps);
  }
  need(['android', 'ios'].includes(opts.platform) && /^(?:[1-9]|10)$/.test(opts.count ?? ''), 'dora-pool requires --count 1..10 --platform android|ios');
  need(/^(?:[1-9]\d?|1\d\d|2[0-3]\d|240)$/.test(opts.minutes ?? '30'), 'Dora pool duration must be 1..240 minutes');
  need(opts.platform === 'android' || opts.sdk === undefined, '--sdk is Android only');
  checkIosIdcOptions(opts, opts.platform);
  const current = await occupiedCount(deps.call);
  if (current + Number(opts.count) > 10) return { status: 'QUOTA', current, limit: 10, requested: Number(opts.count) };
  const id = 'dora-' + opts.platform, sessions = [], controllers = [];
  const manifest = path.join(dir, `dora-pool-${randomUUID()}.json`);
  const save = () => {
    const temp = manifest + '.' + randomUUID();
    writeNew(temp, json({ ...context, sessions })); fs.renameSync(temp, manifest);
  };
  save();
  return withLeaseOwner('Dora pool owner exited or stopped', async running => {
    let stopped = false;
    const stop = () => { stopped = true; for (const controller of controllers) controller.stop(); };
    const monitor = setInterval(() => { try { running(); } catch { stop(); } }, 250);
    try {
      for (let index = 0; index < Number(opts.count); index++) {
        running();
        const values = { ...context, 'task-dir': dir, minutes: opts.minutes ?? '30', model: opts.model, os: opts.os,
          ...(opts.platform === 'android' ? { sdk: opts.sdk } : { idc: opts.idc, 'prefer-idc': opts['prefer-idc'],
            ready: path.join(dir, `dora-pool-ready-${randomUUID()}.json`),
            receipt: path.join(dir, `dora-pool-receipt-${randomUUID()}.json`) }) };
        const args = Object.entries(values).filter(([, value]) => value !== undefined).flatMap(([name, value]) => ['--' + name, value]);
        const controller = (deps.start ?? startController)(id, args, ready => { sessions.push({ ...ready, device: id }); save(); });
        controllers.push(controller);
        void controller.done.then(result => { if (result.status !== 'PASS') stop(); });
        const ready = await controller.ready;
        if (!ready) {
          const result = await controller.done;
          stop();
          const results = await Promise.all(controllers.map(controller => controller.done));
          const uncertain = results.some(row => Object.values(row.cleanup ?? {}).includes('UNVERIFIED'));
          return { ...result, ...(uncertain && { status: 'UNVERIFIED' }), manifest, sessions, results };
        }
      }
      deps.emit?.({ status: 'LEASED', manifest, sessions });
      const results = await Promise.all(controllers.map(controller => controller.done));
      const uncertain = results.some(row => row.status === 'UNVERIFIED' || Object.values(row.cleanup ?? {}).includes('UNVERIFIED'));
      return { status: uncertain ? 'UNVERIFIED' : !stopped && results.every(row => row.status === 'PASS') ? 'PASS' : 'FAILED', manifest, sessions, results };
    } finally { clearInterval(monitor); stop(); await Promise.all(controllers.map(controller => controller.done)); }
  });
}
