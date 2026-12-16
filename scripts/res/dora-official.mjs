import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { command, need, parseDoraResult } from './dora-common.mjs';

// Both interpretations of --time-sec (from now or additive) must stay
// below the caller's total lease cap. Return no plan if time cannot extend.
export function doraAutoRenew(overallDeadline, intervalSeconds, deadline, reserveMs, now = Date.now()) {
  const remaining = deadline - now;
  if (remaining <= reserveMs || remaining > Math.max(120_000, reserveMs + 60_000)) return 0;
  const seconds = Math.min(intervalSeconds, Math.floor((overallDeadline - deadline - 15_000) / 1000));
  return seconds * 1000 > remaining + 5000 ? seconds : 0;
}

export async function officialDora(args, timeout, input, run = command) {
  const { code, output } = await run('bytedcli', ['--no-auto-upgrade', '--json', '--http-retry-count', '0',
    '--http-timeout-ms', '10000', 'dora', 'device', ...args], 'Dora official transport', { timeout, input });
  return parseDoraResult(args.slice(0, 2).join(' '), code, output);
}

export const edgeTerminal = status => ['succeeded', 'failed', 'timeout', 'canceled'].includes(status);
export const validEdgeTaskId = value => typeof value === 'string' && /^[A-Za-z0-9._:-]{1,120}$/.test(value);

export async function submitEdgeIos(serial, url, timeoutSeconds, call = officialDora) {
  need(Number.isSafeInteger(timeoutSeconds) && timeoutSeconds > 0, 'Dora Edge requires a bounded task timeout');
  const result = await call(['app', 'deploy', '--transport', 'edge', '--serial', serial,
    '--url-file', '-', '--resign', 'true', '--timeout-seconds', String(timeoutSeconds), '--no-wait'], 15_000, url);
  need(result.serial === serial && result.transport === 'edge' && validEdgeTaskId(result.task_id),
    'Dora Edge submit did not identify its task; do not resend');
  return result.task_id;
}

export async function readEdgeIos(serial, { taskId, providerGeneration }, call = officialDora) {
  need(validEdgeTaskId(taskId), 'Dora Edge task identifier is unverified; do not resend');
  const task = await call(['app', 'task', 'get', '--id', taskId], 13_000);
  need(task.id === taskId && task.device_serial === serial && task.session_id === providerGeneration && task.resign === true,
    'Dora Edge task is not verified on the original device generation');
  need(edgeTerminal(task.status) || ['accepted', 'download', 'push', 'install'].includes(task.status), 'Dora Edge task status is unverified');
  // Provider failure_message can contain commands, routes and file paths.
  // Keep only fixed classifications and numeric timing, never raw text.
  const evidence = {};
  for (const [field, name] of Object.entries({ timeout_seconds: 'providerTimeoutSeconds', created_at: 'providerCreatedAt',
    updated_at: 'providerUpdatedAt', deadline_at: 'providerDeadlineAt', finished_at: 'providerFinishedAt' })) {
    if (Number.isSafeInteger(task[field]) && task[field] > 0) evidence[name] = task[field];
  }
  if (edgeTerminal(task.status)) {
    const { providerCreatedAt: created, providerDeadlineAt: deadline, providerFinishedAt: finished } = evidence;
    if (finished >= created) {
      evidence.providerElapsedSeconds = finished - created;
      if (deadline > created) evidence.providerDeadlineReached = finished >= deadline;
    }
    if (task.status !== 'succeeded') {
      if (['accepted', 'download', 'push', 'install', 'resign'].includes(task.failure_stage)) evidence.failureStage = task.failure_stage;
      if (['DOWNLOAD_FAILED', 'PUSH_FAILED', 'INSTALL_FAILED', 'INSTALL_TIMEOUT', 'TIMEOUT'].includes(task.failure_code)) evidence.failureCode = task.failure_code;
      if (typeof task.failure_message === 'string' && /\[bdc\] resign begin\b/.test(task.failure_message.slice(0, 4096))) {
        evidence.resignStarted = true;
      }
    }
  }
  return { status: task.status, evidence };
}

export async function cancelEdgeIos(taskId, call = officialDora) {
  need(validEdgeTaskId(taskId), 'Dora Edge task identifier is unverified');
  await call(['app', 'task', 'cancel', '--id', taskId], 13_000);
}

export async function nativeAndroidInput(serial, args, call = officialDora) {
  const [action, ...values] = args.map(String);
  const flags = action === 'tap' ? ['--x', '--y'] : action === 'swipe'
    ? ['--from-x', '--from-y', '--to-x', '--to-y', '--duration-ms'] : action === 'text' ? ['--text'] : [];
  need(flags.length > 0 && values.length === flags.length, 'unsupported Dora native input');
  const result = await call(['control', action, '--serial', serial,
    ...flags.flatMap((flag, index) => [flag, values[index]])], 20_000);
  need(result.serial === serial && result.action === action && result.delivery_status === 'sent', 'Dora native input delivery is unverified');
}

export async function nativeAndroidScreen(serial, call = officialDora) {
  const scratch = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'dora-screen-'));
  const output = path.join(scratch, 'screen.png');
  try {
    const result = await call(['screen', 'export', '--serial', serial, '--format', 'png', '--output', output], 30_000);
    const stat = fs.lstatSync(output, { throwIfNoEntry: false });
    need(result.serial === serial && result.output_path === output && result.format === 'png'
      && stat?.isFile() && stat.size === result.bytes && stat.size > 0 && stat.size <= 24 * 1024 ** 2,
    'Dora native screen export is unverified');
    return fs.readFileSync(output);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}
