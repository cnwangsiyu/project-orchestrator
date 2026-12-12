import fs from 'node:fs';
import path from 'node:path';
import { maskLogText } from './nightly-audit.mjs';
import { artifact, commandOutput, fail, iosApps, outputPath, requireBundle, writeJson } from './device-observe-common.mjs';

const related = (value, bundle) => value === bundle || value?.startsWith(bundle + ':');
const timestamp = value => Date.parse(value?.replace(/ ([+-]\d{4})$/, '$1'));
const firstFrame = text => text.split(/\r?\n/).find(line => /(?:^|\s)(?:at\s+[\w.$]+\(|#00\s+pc\s+)/.test(line))?.trim() ?? null;
const sensitive = /password|passwd|secret|token|api_?key|access_?key|credential|authorization/i;
const mask = text => maskLogText(text).text.split(/\r?\n/).map(line => sensitive.test(line) ? '[MASKED LINE]' : line).join('\n');
const preview = text => text && !sensitive.test(text) ? mask(text).slice(0, 300) : null;

function diagnosticTime(since, leaseStart, flag = 'since') {
  if (since === undefined) return leaseStart;
  if (/^\d{10}(?:\.\d{1,3})?$/.test(since)) return Number(since) * 1000;
  if (/^\d{4}-\d{2}-\d{2}T\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/.test(since) && Number.isFinite(Date.parse(since))) {
    return Date.parse(since);
  }
  fail('USAGE', `--${flag} must be an ISO 8601 timestamp with timezone or Unix seconds`);
}

export function systemCrashWindow(opts) {
  if (!opts.since || !opts.until) fail('USAGE', '--include-system requires both --since and --until');
  const since = diagnosticTime(opts.since), until = diagnosticTime(opts.until, undefined, 'until');
  if (!(until > since && until - since <= 2 * 3600_000)) fail('USAGE', 'system crash window must be positive and at most two hours');
  if (opts.pid !== undefined && !/^[1-9]\d{0,9}$/.test(opts.pid)) fail('USAGE', '--pid must be a positive process ID');
  return { since, until, pid: opts.pid && Number(opts.pid) };
}

function appleParts(text) {
  const parse = input => { try { return JSON.parse(input); } catch { return null; } };
  const newline = text.indexOf('\n');
  const whole = parse(text);
  const header = whole ?? parse(text.slice(0, newline));
  const body = whole ?? parse(text.slice(newline + 1));
  return { header, body };
}

export function parseAppleCrash(text) {
  const { header, body } = appleParts(text);
  const thread = Number.isInteger(body?.faultingThread) ? body.threads?.[body.faultingThread] : body?.threads?.find(row => row.triggered);
  const frame = thread?.frames?.[0];
  const image = frame && body?.usedImages?.[frame.imageIndex]?.name;
  let topFrame = frame?.symbol ?? (image && Number.isFinite(frame.imageOffset) ? `${image} + ${frame.imageOffset}` : null);
  if (!topFrame) topFrame = text.match(/^Thread \d+ Crashed:[^\n]*\n\s*0\s+([^\n]+)/m)?.[1] ?? null;
  return { bundle: body?.bundleInfo?.CFBundleIdentifier ?? body?.bundleID ?? header?.bundleID ?? text.match(/^Identifier:\s*(\S+)\s*$/m)?.[1],
    at: timestamp(body?.captureTime ?? header?.timestamp ?? text.match(/^Date\/Time:\s*([^\r\n]+)/m)?.[1]?.trim()), topFrame };
}

const systemReport = name => {
  if (/^JetsamEvent[-.]/i.test(name)) return 'jetsam';
  if (/^(?:ExcResource|EXC_RESOURCE|ResourceException)[-.]/i.test(name)) return 'resource';
  if (/^(?:stacks|watchdog(?:-termination)?|SystemTermination|AppTermination|runningboardd|FrontBoard|SpringBoard)[-.]/i.test(name)) return 'system-termination';
};
const knownReason = value => typeof value === 'string' && /^(?:per-process-limit|highwater|vm-pageshortage|vm-thrashing|vnode-limit|cpu|memory|wakeups|watchdog|idle-exit|fc-thrashing|jettisoned|disk-io|thermal|jetsam|EXC_RESOURCE)$/i.test(value) ? value : undefined;
const int = n => Number.isSafeInteger(n) && n >= 0 ? n : undefined;

function systemEvidence(text, type, bundle, executable, pid) {
  const { header, body } = appleParts(text);
  const parsed = parseAppleCrash(text);
  const at = timestamp(body?.captureTime ?? header?.timestamp ?? body?.date) || parsed.at;
  const rows = [];
  const add = (row, fallbackBundle, fallbackName, root = false) => {
    if (!row || typeof row !== 'object') return;
    const identity = row.bundleInfo?.CFBundleIdentifier ?? row.bundleID ?? row.bundleIdentifier ?? row.bundleId ?? fallbackBundle;
    const name = row.procName ?? row.name ?? fallbackName;
    const processId = int(row.pid ?? row.processID ?? row.processIdentifier);
    if (identity && identity !== bundle || pid && processId && pid !== processId) return;
    const match = identity === bundle ? 'bundle'
      : executable && name === executable ? (pid ? processId === pid && 'executable+pid' : 'executable') : null;
    if (!match || rows.length >= 32) return;
    const termination = row.termination;
    const namespace = termination?.namespace;
    const reason = knownReason(row.reason) ?? (root && knownReason(row.exception?.type)) ?? undefined;
    rows.push({ match, ...(processId && { pid: processId }), ...(reason && { reason }),
      ...(int(row.rpages) !== undefined && { residentPages: row.rpages }),
      ...(int(row.lifetimeMax) !== undefined && { peakPages: row.lifetimeMax }),
      ...(typeof namespace === 'string' && /^(?:FRONTBOARD|RUNNINGBOARD|SPRINGBOARD|WATCHDOG|JETSAM|RESOURCE|SIGNAL)$/i.test(namespace)
        && { termination: { namespace, code: int(termination.code) } }) });
  };
  add(body, parsed.bundle, header?.app_name ?? header?.name, true);
  if (!body && parsed.bundle === bundle) {
    const processId = Number(text.match(/^Process:[^\n]*\[(\d+)\]\s*$/m)?.[1]);
    add({ pid: processId, reason: /\bEXC_RESOURCE\b/.test(text) ? 'EXC_RESOURCE' : undefined }, bundle);
  }
  for (const field of ['processes', 'terminatedProcesses']) {
    if (Array.isArray(body?.[field])) for (const row of body[field]) add(row);
  }
  if (!rows.length) return;
  // Retain app-specific numeric/classification fields only, never the raw
  // process table, private paths, device identifiers, or other apps' data.
  return { at, source: 'ios-system-crash-reports', type, text: JSON.stringify({
    bundle, type, timestamp: Number.isFinite(at) ? new Date(at).toISOString() : null, processes: rows,
  }, null, 2) + '\n', topFrame: null };
}

async function appleCrashes(bundle, since, dir, pmd, window, checkLease, checkScope) {
  checkScope?.();
  const app = await iosApps(pmd, bundle);
  const prefix = new Set([bundle, app?.CFBundleExecutable].filter(Boolean));
  checkScope?.();
  const list = commandOutput(await pmd(['crash', 'ls', '/', '--depth', '2']), 'iOS crash listing');
  const candidates = [...new Set(list.split(/\r?\n/))].flatMap(remote => {
    if (!/^\/(?:[\w .-]+\/)?[\w .-]+\.(?:ips|crash)$/.test(remote) || remote.split('/').includes('..')) return [];
    const name = path.posix.basename(remote);
    const appReport = [...prefix].some(value => name.startsWith(value + '-') || name.startsWith(value + '.'));
    const type = window && systemReport(name);
    if (!appReport && !type) return [];
    const date = name.match(/-(\d{4}-\d\d-\d\d)-(\d\d)(\d\d)(\d\d)\./);
    // The filename is device-local and has no UTC offset. Only the internal
    // timestamp establishes an exact match for a historical window.
    const approximate = date && Date.parse(`${date[1]}T${date[2]}:${date[3]}:${date[4]}Z`);
    if (approximate && (approximate + 26 * 3600_000 < since || window && approximate - 26 * 3600_000 > window.until)) return [];
    const distance = approximate && window ? Math.abs(approximate - (since + window.until) / 2) : Infinity;
    return [{ remote, type, distance }];
  });
  const reports = [], scan = { candidates: candidates.length, examined: 0, unreadable: 0, limited: false };
  // Do not silently present a bounded scan as a complete zero-result query.
  const deadline = window ? Math.min(Date.now() + 60_000, checkLease().deadline) : Infinity;
  if (window) candidates.sort((a, b) => a.distance - b.distance);
  for (const { remote, type } of candidates) {
    if (window && (scan.examined >= 64 || deadline - Date.now() < 1000)) { scan.limited = true; break; }
    checkScope?.();
    const staging = fs.mkdtempSync(path.join(dir, '.pull-'));
    scan.examined++;
    try {
      commandOutput(await pmd(['crash', 'pull', staging, remote], { timeout: Math.min(30_000, deadline - Date.now()) }), 'named iOS crash report pull');
      const file = path.join(staging, path.posix.basename(remote));
      const stat = fs.lstatSync(file, { throwIfNoEntry: false });
      if (!stat?.isFile() || stat.size === 0 || stat.size > 16 * 1024 * 1024) fail('BACKEND_FAILED', 'named iOS crash report was missing or oversized');
      const text = fs.readFileSync(file, 'utf8');
      const parsed = parseAppleCrash(text);
      const { header, body } = window ? appleParts(text) : {};
      const category = type || (window && (body?.exception?.type === 'EXC_RESOURCE' || /\bEXC_RESOURCE\b/.test(text.slice(0, 4096))) && 'resource');
      if (window) {
        const selected = systemEvidence(text, category || 'app-crash', bundle, app?.CFBundleExecutable, window.pid);
        if (selected && selected.at >= since && selected.at < window.until) reports.push(selected);
        else if (selected && !Number.isFinite(selected.at) || type && !header && !body) scan.unreadable++;
      } else if (parsed.bundle === bundle && parsed.at >= since) reports.push({ ...parsed, text, source: 'ios-crash-reports' });
    } catch (error) {
      if (!window || !['BACKEND_FAILED', 'TIMEOUT'].includes(error.kind)) throw error;
      checkLease();
      scan.unreadable++;
    } finally { fs.rmSync(staging, { recursive: true }); }
  }
  return { reports, scan };
}

function processIn(text) {
  const match = text.match(/\bProcess:\s*([\w.:-]+)(?:,\s*PID:\s*(\d+))?|>>>\s*([\w.:-]+)\s*<<<|\bCmdline:\s*([\w.:-]+)/);
  return match && { name: match[1] || match[3] || match[4],
    processId: Number(match[2] ?? text.match(/\bpid:\s*(\d+)/i)?.[1]) || null };
}

export function parseCrashLogcat(text, bundle, since) {
  const entries = [], active = new Map();
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^(\d{10}\.\d+)\s+(\d+)\s+\d+\s+[A-Z]\s+([^:]+):\s?(.*)$/);
    if (!match) continue;
    const [, epoch, sender, tag, payload] = match, at = Number(epoch) * 1000;
    const key = `${sender}:${tag.trim()}`;
    if (at < since) continue;
    if (/FATAL EXCEPTION|^\*\*\* \*\*\*|^Fatal signal /.test(payload)) {
      if (active.has(key)) entries.push(active.get(key));
      active.set(key, { at, lines: [], source: 'logcat-crash' });
    }
    const process = processIn(payload);
    if (!active.has(key) && process) active.set(key, { at, lines: [], source: 'logcat-crash' });
    if (active.has(key)) {
      const item = active.get(key);
      if (at - item.at > 15_000) { entries.push(item); active.delete(key); continue; }
      item.lines.push(line);
      if (process) { item.name = process.name; item.processId = process.processId ?? Number(sender); }
    }
  }
  entries.push(...active.values());
  return entries.filter(row => related(row.name, bundle)).map(({ lines, ...row }) => {
    const text = lines.join('\n') + '\n';
    return { ...row, text, topFrame: firstFrame(text) };
  });
}

export function parseDropbox(text, bundle, since, zone) {
  const markers = [...text.matchAll(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(?:\.\d+)?\s+([\w_]+)\s+(?:\(|\[)/gm)];
  return markers.flatMap((mark, index) => {
    const at = Date.parse(`${mark[1]}T${mark[2]}${zone}`);
    const report = text.slice(mark.index, markers[index + 1]?.index);
    const proc = processIn(report);
    if (!related(proc?.name, bundle) || !(at >= since)) return [];
    return [{ at, ...proc, text: report, topFrame: firstFrame(report), source: 'android-dropbox', tag: mark[3] }];
  });
}

async function androidCrashes(bundle, since, adb) {
  const logcat = await adb(['shell', 'logcat', '-b', 'crash', '-d', '-v', 'epoch'], { outputLimit: 16 * 1024 * 1024 });
  const logs = parseCrashLogcat(commandOutput(logcat, 'Android crash buffer'), bundle, since);
  const zone = commandOutput(await adb(['shell', 'date', '+%z']), 'Android crash timezone').trim();
  if (!/^[+-]\d{4}$/.test(zone)) fail('BACKEND_FAILED', 'Android crash timestamp offset is unavailable');
  const reports = [];
  // Named tags avoid dumping all DropBox categories (which include unrelated system diagnostics).
  for (const tag of ['data_app_crash', 'system_app_crash', 'system_server_crash', 'data_app_native_crash', 'system_app_native_crash']) {
    const result = await adb(['shell', 'dumpsys', 'dropbox', '--print', tag], { outputLimit: 16 * 1024 * 1024 });
    reports.push(...parseDropbox(commandOutput(result, `Android DropBox ${tag}`), bundle, since, zone));
  }
  const unresolved = reports.slice();
  for (const log of logs) {
    const index = unresolved.findIndex(drop => drop.name === log.name && Math.abs(drop.at - log.at) <= 2000
      && (!drop.processId || !log.processId || drop.processId === log.processId));
    if (index === -1) reports.push(log);
    else {
      unresolved[index].topFrame ??= log.topFrame;
      unresolved.splice(index, 1);
    }
  }
  return reports;
}

export async function crashes(opts, context) {
  const { id, profile, lease, adb, pmd, checkLease, checkScope } = context;
  if (!['iphone8', 'iphone11', 's21'].includes(id)) fail('UNSUPPORTED', `crash retrieval is unsupported on ${id}`);
  const bundle = requireBundle(opts.bundle);
  const window = opts['include-system'] ? systemCrashWindow(opts) : undefined;
  const since = window?.since ?? diagnosticTime(opts.since, lease.startedAtMs ?? lease.start * 1000);
  const out = outputPath(opts.out, ['.json']);
  const directory = out + '.files';
  const start = Date.now();
  fs.mkdirSync(directory, { mode: 0o700 });
  try {
    const { reports, scan } = profile.platform === 'ios' ? await appleCrashes(bundle, since, directory, pmd, window, checkLease, checkScope)
      : { reports: await androidCrashes(bundle, since, adb) };
    const files = [];
    reports.sort((a, b) => b.at - a.at);
    checkLease();
    for (const [index, report] of reports.entries()) {
      checkScope?.();
      const file = path.join(directory, `crash-${index + 1}.${window ? 'json' : report.source === 'ios-crash-reports' ? 'ips' : 'txt'}`);
      fs.writeFileSync(file, mask(report.text), { flag: 'wx', mode: 0o600 });
      files.push({ ...await artifact(file), timestamp: new Date(report.at).toISOString(), source: report.source,
        topFrame: preview(report.topFrame), ...(report.type && { type: report.type }) });
    }
    const newest = files[0]?.timestamp ?? null;
    const topFrame = files[0]?.topFrame ?? null;
    const summary = { action: 'crashes', device: id, bundle, since: new Date(since).toISOString(), count: files.length, newest, topFrame, files,
      ...(window && { until: new Date(window.until).toISOString(), ...(window.pid && { pid: window.pid }), scan,
        coverage: scan.limited || scan.unreadable ? 'PARTIAL' : 'AVAILABLE_REPORTS_ONLY' }) };
    checkScope?.();
    writeJson(out, summary);
    return { status: 'PASS', ...summary, ...await artifact(out), elapsedSeconds: (Date.now() - start) / 1000 };
  } catch (error) {
    if (!fs.readdirSync(directory).length) fs.rmdirSync(directory);
    throw error;
  }
}
