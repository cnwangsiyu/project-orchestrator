import { sameProject } from '../lib/project-aliases.mjs';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { command, dora, detail, findOccupied, matchGeneration, settleOccupy, DoraError, need, safeMessage, epoch } from './dora-common.mjs';
import { maskDeviceTestLog } from './device-test-log.mjs';
import { maskLogText } from '../lib/nightly-audit.mjs';
import { requireNoIosQuarantine } from './dora-ios-quarantine.mjs';
import { doraDeviceLock, readDoraGrant } from './dora-lease-common.mjs';
import { doraIosUsage } from './dora-ios-usage.mjs';
import { isAppleProductType, parseBdcMetadata } from './bdc-metadata.mjs';
import { foregroundIs, guardDoraIosApp, inventoryContains, verifyApp } from './dora-ios-app.mjs';
import { pinnedIpaUrl } from './dora-ios-url.mjs';
import { forbiddenIosIdc, iosIdc } from './dora-ios-idc.mjs';
import { parseDoraUi } from './dora-ui.mjs';
import { iosPromptStop, noIosPrompt, recognizeIosPrompt } from './dora-ios-ocr.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
export const serialPattern = /^[A-Za-z0-9-]{4,80}$/;
export const versionPattern = /^(?:1[7-9]|[2-9]\d)(?:\.\d+){1,3}$/;
export const idPattern = /^[A-Za-z0-9._-]{1,120}$/;
const writeNew = (file, data) => fs.writeFileSync(file, data, { flag: 'wx', mode: 0o600 });
const unknown = 'UNVERIFIED';
export const installTimeout = 122_000;
export const maxInstallTimeout = 25 * 60_000;
export const viewportTimeout = 5_000;
export const largeIpaBytes = 512 * 2 ** 20;
// Small-sample nearest-rank envelopes in ms/MiB: Edge (332 s at 949 MiB),
// BDC URL (256.067 s at 949 MiB), and local upload (484.412 s censored at 604 MiB).
// An Edge task stuck in accepted does not measure transfer latency; a local
// upload watchdog provides only a lower bound until a completed run is observed.
const installRate = { edge: 350, 'bdc-url': 270, 'bdc-local': 805 };
export function installTimeoutFor(bytes, transport = 'bdc-local') {
  const mib = Math.ceil((Number.isFinite(bytes) && bytes > 0 ? bytes : 0) / 2 ** 20);
  const estimate = bytes >= largeIpaBytes || transport === 'bdc-url'
    ? Math.max(installTimeout, 60_000 + mib * installRate[transport] * 1.45)
    : installTimeout + mib * 600;
  return Math.min(maxInstallTimeout, Math.ceil(estimate / 1000) * 1000);
}
// Leave a separate window for reading the terminal provider state.
export const edgeTimeoutFor = bytes => Math.max(180, installTimeoutFor(bytes, 'edge') / 1000);
export const edgeReadbackMs = 40_000;

function address(data) {
  const value = data.address;
  need(typeof value === 'string', 'Dora did not return a BDC address');
  const match = /^(?:([A-Za-z0-9][A-Za-z0-9.-]{0,252})|\[([0-9A-Fa-f:]+)\]):([1-9]\d{0,4})$/.exec(value);
  need(match && Number(match[3]) <= 65535 && (!match[2] || net.isIPv6(match[2]))
    && !/^(?:localhost(?:[.]|$)|127[.]|0[.]|::(?:1|$)|::ffff:)/i.test(match[1] ?? match[2]), 'Dora BDC address is unverified');
  return value;
}

// Inventory replies must identify exactly the leased UDID. Metadata replies
// are best-effort evidence; raw replies and private routes never enter receipts.
function payload(output) {
  const text = output.toString().trim();
  try {
    const result = JSON.parse(text);
    if (result && typeof result === 'object' && !Array.isArray(result) && Object.hasOwn(result, 'code')) {
      need(result.code === 0, 'BDC command did not confirm success');
      return result.data;
    }
    return result;
  } catch (error) {
    if (error instanceof SyntaxError) return text;
    throw error;
  }
}

const noAlert = text => !text.trim() || /^(?:null|none|nil|\(null\)|no (?:system )?alert|\[\s*\])$/i.test(text.trim());
export function iosAlertReply(value) {
  // BDC's JSON alert command wraps its value in `result` on the live iPhone.
  if (value && typeof value === 'object' && Object.hasOwn(value, 'result')) value = value.result;
  if (typeof value === 'string' && /^\s*\[/.test(value)) {
    try { const decoded = JSON.parse(value); if (Array.isArray(decoded)) value = decoded; } catch { /* Ordinary alert text remains text. */ }
  }
  let buttons = [], controls, editable = false;
  if (Array.isArray(value)) {
    if (value.every(item => typeof item === 'string')) value = value.join('\n');
    else {
      need(value.length === 1 && /Alert$/.test(value[0]?.type ?? ''), 'BDC alert is ambiguous');
      const alert = value[0];
      editable = /"(?:type|elementType)"\s*:\s*"[^"]*(?:TextField|TextView|SearchField)"/i.test(JSON.stringify(alert));
      need(typeof alert.label === 'string' && typeof alert.message === 'string'
        && Array.isArray(alert.buttons) && alert.buttons.length > 0
        && alert.buttons.every(button => /Button$/.test(button?.type ?? '')
          && typeof button.label === 'string' && button.label.length > 0 && button.label.length <= 256),
      'BDC alert buttons are unverified');
      buttons = alert.buttons.map(button => button.label);
      need(new Set(buttons).size === buttons.length, 'BDC alert buttons are ambiguous');
      controls = Object.fromEntries(alert.buttons.flatMap(button => {
        const rect = elementRect(button);
        if (!rect || rect.x < 0 || rect.y < 0 || rect.x + rect.width > 10_000 || rect.y + rect.height > 10_000) return [];
        return [[button.label, [Math.round(rect.x + rect.width / 2), Math.round(rect.y + rect.height / 2)].map(String)]];
      }));
      value = [alert.label, alert.message].filter(Boolean).join('\n');
    }
  }
  if (value === null) return { text: '', buttons: [] };
  const text = typeof value === 'string' ? value : value?.text ?? value?.title;
  need(typeof text === 'string' && text.length <= 4096, 'BDC alert text is unverified');
  return { text: noAlert(text) ? '' : text, buttons, ...(controls && Object.keys(controls).length && { controls }), ...(editable && { editable }) };
}

export const iosAlertText = value => iosAlertReply(value).text;

export function iosElementTree(value) {
  if (value && typeof value === 'object' && Object.hasOwn(value, 'result')) value = value.result;
  if (typeof value === 'string') {
    need(value.length <= 1024 * 1024, 'BDC element tree exceeded its bound');
    try { value = JSON.parse(value); } catch { need(false, 'BDC element tree is unverified'); }
  }
  need(value && typeof value === 'object', 'BDC element tree is unverified');
  return value;
}

function elementRect(node) {
  let rect = node.rect ?? node.frame;
  if (typeof rect === 'string') {
    const frame = /^\{\{(-?\d+(?:\.\d+)?),\s*(-?\d+(?:\.\d+)?)\},\s*\{(-?\d+(?:\.\d+)?),\s*(-?\d+(?:\.\d+)?)\}\}$/.exec(rect);
    if (frame) rect = Object.fromEntries(['x', 'y', 'width', 'height'].map((field, index) => [field, Number(frame[index + 1])]));
  }
  return rect && ['x', 'y', 'width', 'height'].every(field => Number.isFinite(rect[field])) && rect.width > 0 && rect.height > 0
    ? rect : undefined;
}

function alertShape(value, depth = 0) {
  const type = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
  if (type === 'string') {
    let encoded;
    if (depth < 3 && /^\s*[\[{]/.test(value)) {
      try { encoded = alertShape(JSON.parse(value), depth + 1); } catch { /* Ordinary text. */ }
    }
    return { type, length: value.length, ...(encoded && { encoded }),
      noAlert: noAlert(value), ...(noAlert(value) && { diagnostic: value.trim() }) };
  }
  if (type === 'array') return { type, length: value.length, itemTypes: [...new Set(value.map(item => typeof item))] };
  if (type === 'object' && depth < 3) return { type,
    fields: Object.fromEntries(Object.entries(value).slice(0, 20).map(([name, item]) => [name, alertShape(item, depth + 1)])) };
  return { type };
}

export function classifyInstallReply({ code, output, stderr }) {
  const streams = [output, stderr].map(bytes => bytes.toString().trim().split(/\r?\n/).filter(Boolean));
  const lines = streams.flat();
  const evidence = { exitCode: code, stdoutLines: streams[0].length, stderrLines: streams[1].length, shapes: [], categories: [] };
  let success = false, error = false;
  const resign = /\b(?:re-?sign(?:ing)?|signing)\s+(?:failed|denied|not supported)\b|\b(?:cannot|unable to|failed to)\s+re-?sign\b|重签(?:名)?失败/i;
  const installFail = /\b(?:install(?:ation)?\s+(?:failed|denied)|failed to install|error installing)\b|安装失败/i;
  const installPass = /^(?:install(?:ation)? (?:succeeded|success(?:ful(?:ly)?)?)(?:[.!]|$)|installed successfully(?:[.!]|$)|successfully installed\b|安装成功)/i;
  const diagnostics = new Set(), shapes = new Set();
  for (let line of lines.slice(0, 64)) {
    line = line.trim();
    try {
      const parsed = JSON.parse(line);
      shapes.add('json');
      if (parsed && typeof parsed === 'object' && Object.hasOwn(parsed, 'code')) {
        if (Number.isSafeInteger(parsed.code)) evidence.bdcCode = parsed.code;
        if (parsed.code === 0) success = true; else error = true;
      }
      if (typeof parsed?.message === 'string') line = parsed.message.trim();
    } catch { shapes.add('text'); }
    if (resign.test(line)) diagnostics.add('resign-failed');
    if (installFail.test(line)) diagnostics.add('install-failed');
    if (installPass.test(line)) { diagnostics.add('install-success'); success = true; }
    if (/\b(?:unsigned|not signed|no signature)\b/i.test(line)) diagnostics.add('unsigned-input');
    if (/\b(?:upload|artifact|package)\b/i.test(line)) diagnostics.add('artifact');
    if (/\b(?:certificate|provision(?:ing)? profile|code signature|entitlements?)\b/i.test(line)) diagnostics.add('signing-material');
    if (/\b(?:unsupported|not supported|forbidden|permission denied|not allowed)\b/i.test(line)) diagnostics.add('provider-refusal');
    if (/\b(?:timed? out|timeout)\b/i.test(line)) diagnostics.add('timeout');
  }
  evidence.shapes = [...shapes]; evidence.categories = [...diagnostics];
  if (success && (error || diagnostics.has('resign-failed') || diagnostics.has('install-failed'))) evidence.inconsistent = true;
  return { outcome: diagnostics.has('resign-failed') ? 'RESIGN_FAILED'
    : error || diagnostics.has('install-failed') ? 'INSTALL_FAILED'
      : code !== 0 ? 'COMMAND_FAILED' : success ? 'ACKNOWLEDGED' : 'NOT_CONFIRMED', evidence };
}

function diagnosticSink(file) {
  const fd = fs.openSync(file, 'wx', 0o600);
  const streams = Object.fromEntries(['stdout', 'stderr'].map(stream =>
    [stream, { decoder: new StringDecoder('utf8'), pending: '' }]));
  const event = (source, text) => fs.writeSync(fd, `${new Date().toISOString()} ${source} ${text}\n`);
  return {
    event: text => event('controller', text),
    append(stream, chunk) {
      const state = streams[stream];
      const lines = (state.pending + state.decoder.write(chunk)).split(/[\r\n]+/);
      state.pending = lines.pop();
      for (const line of lines) if (line) event(stream, line);
    },
    close() {
      try {
        for (const [stream, state] of Object.entries(streams)) {
          const line = state.pending + state.decoder.end();
          if (line) event(stream, line);
        }
      } finally { fs.closeSync(fd); }
    },
  };
}

const maskBdcLogs = (text, pid) => maskDeviceTestLog(text, 'ios', pid, value => maskLogText(value).text);

const syslogHeader = /^(?:[A-Z][a-z]{2} +\d{1,2} +\d\d:\d\d:\d\d|\d{4}-\d\d-\d\d[ T]\d\d:\d\d:\d\d)(?:\.\d+)?(?:Z|[+-]\d\d:?\d\d)? +(.+?)\[([1-9]\d{0,9})\] +<[^>\r\n]+>:/;

function syslogPid(line, executable) {
  const match = syslogHeader.exec(line);
  if (!match) return;
  // Provider headers are HOST EXECUTABLE[(sender)][PID], or omit HOST.
  const names = match[1].replace(/\([^()]*\)$/, '');
  if (names === executable || names.slice(names.indexOf(' ') + 1) === executable) return Number(match[2]);
}

export function scopedIosSyslog(text, executable, pid) {
  return text.slice(0, text.lastIndexOf('\n') + 1).split('\n')
    .filter(line => syslogPid(line, executable) === pid).map(line => line + '\n').join('');
}

function bdcCommandEvidence(result, command) {
  const text = [result.stderr, result.output].map(value => value?.toString().slice(-8192) ?? '').join('\n');
  const rpc = /\bcode\s*=\s*(Unavailable|DeadlineExceeded|Unimplemented|PermissionDenied|FailedPrecondition|NotFound|Internal|Unknown)\b/i.exec(text)?.[1];
  const category = /invalid service|start.{0,24}service.{0,16}fail/i.test(text) ? 'service-open-failed'
    : /device.{0,24}(?:locked|not connected|not found)/i.test(text) ? 'device-unavailable'
      : /launch.{0,30}(?:failed|denied)|FBSOpenApplicationServiceErrorDomain/i.test(text) ? 'launch-rejected'
        : /unknown (?:flag|command)/i.test(text) ? 'unsupported-command' : undefined;
  return { command, exit: result.code, ...(rpc && { rpc }), ...(category && { category }) };
}

export function privateBdc(profile, { recognize = recognizeIosPrompt } = {}) {
  const scratch = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'res-dora-bdc-'));
  fs.chmodSync(scratch, 0o700);
  // BDC's documented connect/disconnect commands use ~/bdc_config. Give only
  // this subprocess a fresh home, with no inherited BDC overrides or sessions.
  const env = { PATH: process.env.PATH, HOME: scratch, TMPDIR: scratch, LANG: 'C' };
  let attempted = false, selected, endpoint;
  const alertEvidence = [];
  const run = async (args, timeout, checkPayload = true) => {
    const startedAt = Date.now();
    const result = await command(profile.bdc.path, args, 'private BDC', { env, timeout, captureStderr: true });
    if (['get-sysalert-text', 'get-element-tree', 'accept-alert', 'grant-privacy'].includes(args[0]) && alertEvidence.length < 80) {
      const lines = result.output.toString().trim().split(/\r?\n/).filter(Boolean);
      let value; try { value = JSON.parse(result.output); } catch { /* Text shape is retained without content. */ }
      alertEvidence.push({ command: args[0], exit: result.code, durationMs: Date.now() - startedAt, lines: lines.length,
        shape: value === undefined ? 'text' : value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value,
        ...(value !== undefined && { structure: alertShape(value) }),
        ...(value && typeof value === 'object' && !Array.isArray(value) && { fields: Object.keys(value).slice(0, 20) }),
        ...(Number.isInteger(value?.code) && { providerCode: value.code }),
        noAlertText: /no (?:system )?alert|alert.*not (?:found|exist)/i.test(result.output.toString()) });
    }
    try {
      need(result.code === 0, 'private BDC command failed');
      if (checkPayload) payload(result.output); // Metadata also checks envelopes among extra lines.
    } catch (error) {
      error.bdcEvidence = bdcCommandEvidence(result, args[0]);
      throw error;
    }
    return result.output;
  };
  const flags = timeout => ['--udid', selected, '--companion', endpoint, '--timeout', String(Math.max(1, Math.floor(timeout / 1000)))];
  const syslogArgs = (app, file, timeout) => {
    need(typeof app.executable === 'string' && /^[A-Za-z0-9_. -]{1,240}$/.test(app.executable), 'IPA executable name is unavailable for filtered logs');
    // The global --log flag is a BDC diagnostic level, not a device syslog level.
    return ['get-sys-log', '--process', app.executable, '--logfile', file, '--bundleId', app.bundle, ...flags(timeout)];
  };
  const logLimit = 24 * 1024 * 1024;
  function logStat(file) {
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    need(!stat || stat.isFile() && stat.size <= logLimit, 'BDC did not produce bounded app-filtered logs');
    return stat;
  }
  function readLog(file, size, offset = 0) {
    const bytes = Buffer.alloc(Math.max(0, size - offset));
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try { return bytes.subarray(0, fs.readSync(fd, bytes, 0, bytes.length, offset)); }
    finally { fs.closeSync(fd); }
  }
  function hasRelayRecord(file, size, executable) {
    if (!size) return false;
    const offset = Math.max(0, size - 64 * 1024);
    const tail = readLog(file, size, offset);
    const start = offset ? tail.indexOf(0x0a) + 1 : 0;
    const end = tail.lastIndexOf(0x0a);
    return end >= start && tail.toString('utf8', start, end).split('\n').some(line => syslogPid(line, executable));
  }
  async function viewport(bundle, timeout) {
    const tree = iosElementTree(payload(await run(['get-element-tree', '--bundleId', bundle, '--option', 'json', ...flags(timeout)], timeout)));
    const frames = new Map();
    const findApp = node => {
      if (!node || typeof node !== 'object') return;
      if (/Application$/.test(node.type ?? node.elementType ?? '')) {
        const rect = elementRect(node);
        if (rect) frames.set(JSON.stringify([rect.x, rect.y, rect.width, rect.height]), rect);
      }
      for (const child of Object.values(node)) if (child && typeof child === 'object') findApp(child);
    };
    findApp(tree);
    const rect = frames.values().next().value;
    need(frames.size === 1 && rect.x === 0 && rect.y === 0 && rect.height > rect.width,
      'BDC did not verify one full-screen portrait application viewport');
    return { width: rect.width, height: rect.height };
  }
  return {
    alertEvidence,
    async connect(target, serial, timeout) {
      endpoint = target; selected = serial; attempted = true;
      await run(['connect', target, '--udid', serial, '--timeout', String(Math.max(1, Math.floor(timeout / 1000)))], timeout);
    },
    async devices(timeout) {
      const value = payload(await run(['list-devices', '--type', 'iOS', '--option', 'udid', ...flags(timeout)], timeout));
      const rows = Array.isArray(value) ? value : typeof value === 'string' ? value.split(/\r?\n/).filter(Boolean) : [];
      need(rows.length === 1 && rows[0] === selected, 'BDC inventory does not identify exactly the leased serial');
    },
    async info(name, timeout, recordEvidence = () => {}, trial = false) {
      need(['ProductType', 'ProductVersion'].includes(name), 'unsupported BDC metadata read');
      let output;
      try { output = await run(['get-deviceinfo', '--argument', name, ...(trial ? [] : ['--option', 'json']), ...flags(timeout)], timeout, false); }
      catch (error) { recordEvidence({ field: name, category: 'command-failed' }); throw error; }
      const { value, evidence } = parseBdcMetadata(output, name);
      recordEvidence(evidence);
      need(evidence.category === 'matched', `BDC ${name} reply was ${evidence.category}`);
      return value;
    },
    async regionValue(key, timeout) {
      need(['Locale', 'TimeZone', 'MobileSubscriberCountryCode'].includes(key), 'unsupported BDC region field');
      const output = await run(['get-deviceinfo', '--argument', key, '--option', 'json', ...flags(timeout)], timeout, false);
      if (output.length > 16384) return;
      let value = payload(output);
      if (value && typeof value === 'object') value = value[key] ?? value.result;
      if (value && typeof value === 'object') value = value[key];
      if (typeof value === 'string') return value.replace(new RegExp('^' + key + ':\\s*'), '').trim();
    },
    async bootTime(timeout) {
      const data = payload(await run(['get-boot-time', '--type', 'time', ...flags(timeout)], timeout));
      const value = data?.bootTime ?? data?.boot_time ?? data?.time ?? data;
      const text = String(value).trim();
      const ms = /^\d{10}(?:\.\d+)?$/.test(text) ? Number(text) * 1000 : /^\d{13}$/.test(text) ? Number(text)
        : /^\d{4}-\d\d-\d\d[ T]\d\d:\d\d:\d\d/.test(text) ? Date.parse(text) : NaN;
      need(Number.isFinite(ms) && ms >= Date.UTC(2007, 0), 'BDC boot time unavailable');
      return Math.floor(ms);
    },
    async reboot(timeout) { await run(['reboot', ...flags(timeout)], timeout); },
    async locked(timeout) {
      const data = payload(await run(['check-lock-status', ...flags(timeout)], timeout));
      const value = data?.locked ?? data?.isLocked ?? data?.lockStatus ?? data;
      if ([true, 'true', 'locked', 1, '1'].includes(value)) return true;
      if ([false, 'false', 'unlocked', 0, '0'].includes(value)) return false;
      return unknown;
    },
    async contains(bundle, timeout) {
      return inventoryContains(payload(await run(['list-apps', '--type', 'User', '--option', 'json', ...flags(timeout)], timeout)), bundle);
    },
    async app(fixture, timeout) {
      return verifyApp(payload(await run(['get-appinfo', '--bundleId', fixture.bundle, '--option', 'json', ...flags(timeout)], timeout)), fixture);
    },
    async stage(artifact, pin) {
      const ipa = path.join(scratch, randomUUID() + '.ipa');
      const helper = fileURLToPath(new URL('./dora-ios-ipa.py', import.meta.url));
      try {
        const result = await command('/usr/bin/python3', ['-I', helper, artifact, ipa, pin], 'Dora iOS IPA validation', { env, timeout: 90_000 });
        need(result.code === 0, 'IPA must be an unambiguous single-app archive matching the card pin');
        return { ipa, ...JSON.parse(result.output) };
      } catch (error) {
        fs.rmSync(ipa, { force: true });
        throw error;
      }
    },
    async installStaged(ipa, timeout, debugLog, url) {
      const installFlags = flags(timeout - 2000);
      const source = url ? [pinnedIpaUrl(url), '--url'] : [ipa];
      const debug = debugLog && diagnosticSink(debugLog);
      const started = performance.now();
      const timing = () => ({ commandElapsedMs: Math.round(performance.now() - started),
        watchdogMs: timeout, bdcTimeoutSeconds: Number(installFlags.at(-1)) });
      try {
        debug?.event('BDC install dispatch');
        const reply = await command(profile.bdc.path,
          ['install', ...source, '--resign', ...installFlags, ...(debug ? ['--log', 'DEBUG'] : [])],
          'BDC app install', { env, timeout, captureStderr: true, onOutput: debug?.append,
            timeoutEvidence: output => {
              const { evidence } = classifyInstallReply(output);
              return { ...evidence, categories: [...new Set([...evidence.categories, 'timeout'])],
                deadlineSource: 'local-watchdog', ...timing() };
            } });
        const result = classifyInstallReply(reply);
        debug?.event('BDC install reply');
        return { ...result, evidence: { ...result.evidence, ...timing() } };
      } catch (error) {
        try { debug?.event(error.code === 'TIMEOUT' ? 'BDC install watchdog expired' : 'BDC install failed'); } catch { /* Keep the original error. */ }
        throw error;
      } finally { debug?.close(); }
    },
    async process(bundle, timeout) {
      let observed = payload(await run(['check-process', '--bundleId', bundle, '--option', 'json', ...flags(timeout)], timeout));
      if (observed && typeof observed === 'object' && Object.keys(observed).length === 1 && Object.hasOwn(observed, 'result'))
        observed = observed.result;
      // BDC 1.0.0.44 prints the PID even with --option json, or emits an
      // exact bundle-qualified absence line for its -1 sentinel. An empty
      // protobuf reply prints 0, which cannot prove absence.
      if (observed === false || observed === 'false' || observed === `${bundle} not exist!`) return false;
      if (observed === true || observed === 'true') return true;
      const pid = typeof observed === 'string' && /^[1-9]\d{0,9}$/.test(observed) ? Number(observed) : observed;
      need(Number.isInteger(pid) && pid > 0 && pid <= 0x7fffffff, 'BDC process state is unverified');
      return pid;
    },
    async processExists(bundle, timeout) { return Boolean(await this.process(bundle, timeout)); },
    async terminate(bundle, timeout) {
      await run(['terminate', '--bundleId', bundle, ...flags(timeout)], timeout);
    },
    async launch(bundle, timeout, environment = []) {
      await run(['launch', '--bundleId', bundle, ...flags(timeout),
        ...(environment.length ? ['--environment', environment.join(',')] : [])], timeout);
    },
    async openUrl(bundle, url, timeout) {
      await run(['open-scheme', '--bundleId', bundle, '--url', url, '--option', 'json', ...flags(timeout)], timeout);
    },
    async foreground(bundle, timeout, record) {
      const output = await run(['get-current-app', ...flags(timeout)], timeout, false);
      return foregroundIs(output.toString().trim(), bundle, record);
    },
    async logs(app, seconds, timeout, { assertRunning, onPartial, pid } = {}) {
      const stream = this.startLogs(app, seconds, timeout, { assertRunning, liveRequired: false });
      try { return await stream.finish(pid); }
      catch (error) {
        if (onPartial) onPartial(await stream.readPartial(pid));
        throw error;
      } finally { await stream.close(); }
    },
    startLogs(app, seconds, timeout, { assertRunning = () => {}, readyMs = 40_000, armQuiet = false, clock = Date.now, liveRequired = true } = {}) {
      const file = path.join(scratch, randomUUID() + '.log');
      const args = syslogArgs(app, file, timeout);
      const controller = new AbortController();
      const deadline = performance.now() + timeout - 1000; // BDC rounds down to whole seconds.
      const started = performance.now();
      const readyDeadline = started + readyMs;
      let exited = false, cutoff, windowTimer, windowEnded = false, monitor, readiness, resolveReady, cursor = 0;
      const diagnostics = { readiness: 'waiting', fileOpened: false, fileBytes: 0, readyBudgetMs: readyMs };
      const ready = new Promise(resolve => { resolveReady = resolve; });
      const active = () => !exited && !controller.signal.aborted && performance.now() < (cutoff ?? deadline);
      const done = command(profile.bdc.path, args, 'private BDC syslog', {
        env, timeout, captureStderr: true, signal: controller.signal, onExit: () => { exited = true; },
        onOutput: (_channel, chunk) => { diagnostics.outputBytes = (diagnostics.outputBytes ?? 0) + chunk.length; },
      }).then(result => {
        diagnostics.completion = 'exited';
        Object.assign(diagnostics, bdcCommandEvidence(result, 'get-sys-log'));
        return !liveRequired && result.code === 0;
      }, error => {
        diagnostics.completion ??= windowEnded ? 'window-complete' : error.code === 'TIMEOUT' ? 'watchdog' : 'aborted';
        return windowEnded && error.code === 'ABORTED';
      }).finally(() => {
        exited = true;
        clearInterval(monitor);
        clearTimeout(windowTimer);
        if (!readiness && diagnostics.readiness === 'waiting') diagnostics.readiness = 'exited-before-ready';
        resolveReady(null);
      });
      monitor = setInterval(() => {
        try {
          assertRunning();
          const stat = logStat(file);
          diagnostics.fileOpened ||= !!stat;
          diagnostics.fileBytes = stat?.size ?? 0;
          if (stat?.size && stat.size <= 64 * 1024) {
            // Retain record counts, never raw relay banners or other app logs.
            const lines = readLog(file, stat.size).toString('utf8').split('\n').slice(0, -1);
            diagnostics.completeLines = lines.length;
            diagnostics.pidHeaderRecords = lines.filter(line => syslogHeader.test(line)).length;
            diagnostics.appRecords = lines.filter(line => syslogPid(line, app.executable)).length;
            diagnostics.unifiedLogRecords = lines.filter(line => /^\d{4}-\d\d-\d\d.*\[\d+:\d+\]/.test(line)).length;
          }
          if (!liveRequired || readiness) return;
          const elapsed = performance.now() - started;
          const record = hasRelayRecord(file, stat?.size, app.executable);
          if (!active() || performance.now() >= readyDeadline) {
            diagnostics.readiness = stat?.size ? 'no-app-record' : stat ? 'empty-file' : 'no-file';
            controller.abort();
          } else if (record || armQuiet && stat && elapsed >= Math.min(8000, readyMs / 2)) {
            // BDC has no subscribe ACK, and a stopped app cannot emit a record.
            // Arming is not readiness proof; the caller must verify the PID and
            // require post-dispatch records before reporting capture success.
            const at = new Date(clock()).toISOString();
            diagnostics.readiness = record ? 'app-record' : 'quiet-armed';
            diagnostics.readyElapsedMs = Math.round(elapsed);
            readiness = record ? at : { armedAt: at };
            resolveReady(readiness);
          }
        } catch { diagnostics.completion = 'capture-fence-or-file'; controller.abort(); }
      }, 50);
      const startWindow = () => {
        if ((liveRequired && !readiness) || !active()) return false;
        if (cutoff === undefined) {
          const window = seconds * 1000;
          const end = performance.now() + window;
          if (end >= deadline) return false;
          if (liveRequired) cursor = logStat(file)?.size ?? 0;
          cutoff = end;
          windowTimer = setTimeout(() => {
            if (exited || controller.signal.aborted) return;
            windowEnded = true;
            controller.abort();
          }, window);
        }
        return true;
      };
      const scoped = (size, pid, select = text => maskBdcLogs(text, pid)) => {
        if (size <= cursor) return '';
        const bytes = readLog(file, size, cursor ? cursor - 1 : 0);
        const start = cursor ? bytes.indexOf(0x0a) + 1 : 0;
        if (cursor && !start) return '';
        return select(scopedIosSyslog(bytes.toString('utf8', start), app.executable, pid));
      };
      if (!liveRequired) startWindow();
      return {
        ready, startWindow, diagnostics,
        async finish(pid, select) {
          const completed = await done;
          const stat = logStat(file);
          need(completed && stat, 'BDC syslog stream did not complete the capture window');
          return pid === undefined ? maskBdcLogs(fs.readFileSync(file, 'utf8')) : scoped(stat.size, pid, select);
        },
        async readPartial(pid, select) {
          controller.abort();
          await done;
          try {
            const stat = logStat(file);
            if (!stat?.size || (liveRequired && !readiness && !hasRelayRecord(file, stat.size, app.executable))) return undefined;
            if (pid !== undefined) return scoped(stat.size, pid, select);
            // The child is reaped. Never publish a truncated final record;
            // a partial line may also have split a redaction pattern.
            const bytes = fs.readFileSync(file);
            const end = bytes.lastIndexOf(0x0a);
            return end < 0 ? undefined : maskBdcLogs(bytes.toString('utf8', 0, end + 1));
          } catch { return undefined; }
        },
        async close() {
          controller.abort();
          await done;
          fs.rmSync(file, { force: true });
        },
      };
    },
    async alert(bundle, timeout, options = {}) {
      if (!options.ocrOnly) {
        try {
          const native = await this.nativeAlert(bundle, timeout, options);
          if (!native.probe) return native;
        } catch { alertEvidence.push({ command: 'alert-observation', outcome: 'unverified; screenshot OCR fallback' }); }
      }
      return this.alertOcr(bundle, timeout, options.name);
    },
    async alertOcr(bundle, timeout, name) {
      let result, screenshot;
      try {
        const png = await this.screenshot(Math.min(timeout, 10_000));
        screenshot = { bytes: png.length, sha256: hash(png) };
        result = await recognize(png, name, timeout);
      }
      catch { result = noIosPrompt('OCR_UNAVAILABLE'); }
      alertEvidence.push({ command: 'screenshot-ocr', outcome: result.blocked ?? result.alertReadback ?? 'OWN_APP_PROMPT_SEEN',
        ...(result.reason && { reason: result.reason }), ...(screenshot && { screenshot }) });
      return result;
    },
    async nativeAlert(bundle, timeout, { name, systemOnly = false } = {}) {
      let observed;
      try { observed = payload(await run(['get-sysalert-text', '--bundleId', bundle, '--option', 'json', ...flags(timeout)], timeout)); }
      catch (error) {
        alertEvidence.push({ command: 'get-sysalert-text', outcome: error.code === 'TIMEOUT' ? 'TIMEOUT' : 'unavailable' });
        return { text: '', buttons: [], probe: 'unavailable' }; // Foreground checks still decide whether input is safe.
      }
      const native = iosAlertReply(observed);
      if (iosPromptStop(native)) return { text: '', buttons: [], blocked: iosPromptStop(native) };
      const { text, buttons: systemButtons } = native;
      const evidence = alertEvidence.at(-1);
      if (evidence?.command === 'get-sysalert-text') Object.assign(evidence, { textLength: text.length, noAlert: !text, systemButtonCount: systemButtons.length });
      if (systemOnly && !text) {
        if (evidence) evidence.resolution = 'system-alert-absent';
        return native;
      }
      if (name && systemButtons.length) {
        const choice = parseDoraUi('ios-alert', bundle, name, JSON.stringify(native));
        // Typed SpringBoard buttons already prove this known own-app permission.
        // Unknown/app-modal prompts retain the complete hierarchy checks below.
        if (!choice.blocked && choice.button) {
          if (evidence) evidence.resolution = 'typed-own-permission';
          return native;
        }
      }
      const buttons = [], modals = [];
      const typeOf = node => node.type ?? node.elementType ?? '';
      const labelOf = node => node.label ?? node.name ?? node.text;
      let editable = false;
      const visit = (node, alert = false) => {
        if (!node || typeof node !== 'object') return;
        if (Array.isArray(node)) { node.forEach(child => visit(child, alert)); return; }
        if (node.visible === false || node.visible === 'false') return;
        const type = typeOf(node);
        if (!alert && /(?:Alert|Dialog|Sheet)$/i.test(type)) modals.push(node);
        alert ||= /(?:Alert|Dialog|Sheet)$/i.test(type);
        if (alert && /Button$/i.test(type)) buttons.push(labelOf(node));
        if (alert && /(?:TextField|TextView|SearchField)$/i.test(type)) editable = true;
        for (const child of Object.values(node)) if (child && typeof child === 'object') visit(child, alert);
      };
      try {
        visit(iosElementTree(payload(await run(['get-element-tree', '--bundleId', bundle, '--option', 'json', ...flags(timeout)], timeout))));
        const treeEvidence = alertEvidence.at(-1);
        if (treeEvidence?.command === 'get-element-tree') treeEvidence.buttonCount = buttons.length;
      } catch (error) {
        if (!text) return { text: '', buttons: [], probe: 'unavailable' };
        if (!systemButtons.length) throw error;
        alertEvidence.push({ command: 'get-element-tree', outcome: 'unavailable; using typed system-alert buttons' });
      }
      if (!text) {
        if (!modals.length) return { text: '', buttons: [] };
        if (modals.length !== 1) return { text: '', buttons: [], probe: 'ambiguous-modal' };
        const lines = [], controls = Object.create(null);
        const content = node => {
          if (!node || typeof node !== 'object') return;
          if (Array.isArray(node)) { node.forEach(content); return; }
          if (node.visible === false || node.visible === 'false') return;
          const type = typeOf(node), label = labelOf(node);
          if (typeof label === 'string' && label) {
            if (/(?:Alert|Dialog|Sheet|StaticText)$/i.test(type)) lines.push(label);
            if (/Button$/i.test(type) && node.enabled !== false && node.enabled !== 'false') {
              const rect = elementRect(node);
              if (rect && rect.x >= 0 && rect.y >= 0) controls[label] = Object.hasOwn(controls, label) ? null
                : [Math.round(rect.x + rect.width / 2), Math.round(rect.y + rect.height / 2)].map(String);
            }
          }
          for (const child of Object.values(node)) if (child && typeof child === 'object') content(child);
        };
        content(modals[0]);
        const prompt = [...new Set(lines)].join('\n');
        if (!prompt || prompt.length > 4000) return { text: '', buttons: [], probe: 'unverified-modal' };
        return { text: prompt, buttons, controls: { ...controls }, editable, appModal: true };
      }
      if (systemButtons.length && buttons.length) need(JSON.stringify([...systemButtons].sort()) === JSON.stringify([...buttons].sort()),
        'BDC alert button observations disagree');
      const verified = systemButtons.length ? systemButtons : buttons;
      need(verified.length > 0 && verified.every(label => typeof label === 'string'), 'BDC alert buttons are unverified');
      return { text, buttons: verified, ...(native.controls && { controls: native.controls }), ...(editable && { editable }) };
    },
    async acceptAlert(bundle, button, timeout) {
      await run(['accept-alert', '--argument', button, '--bundleId', bundle, ...flags(timeout)], timeout);
    },
    async grantPrivacy(bundle, service, timeout) {
      need(['camera', 'microphone', 'photos'].includes(service), 'unsupported Dora iOS privacy service');
      await run(['grant-privacy', '--service', service, '--bundleId', bundle, ...flags(timeout)], timeout);
    },
    viewport,
    async point(bundle, opts, timeout, verifiedScreenshot, evidence = () => {}, preferCached = false) {
      if (opts['x-fraction'] !== undefined || opts['y-fraction'] !== undefined) {
        const fractions = [opts['x-fraction'], opts['y-fraction']];
        need(fractions.every(value => /^0\.\d{1,6}$/.test(value ?? '') && Number(value) > 0)
          && !['x', 'y', 'element-id', 'element-text', 'element-desc'].some(field => opts[field] !== undefined),
        'fractional tap needs only x/y fractions strictly inside the app viewport');
        const started = performance.now();
        let size = preferCached && verifiedScreenshot, source = size ? 'verified-screenshot' : 'live-viewport';
        try { size ||= await viewport(bundle, Math.min(timeout, viewportTimeout)); }
        catch (error) {
          evidence({ viewportMs: Math.round(performance.now() - started), viewportResult: error.code === 'TIMEOUT' ? 'TIMEOUT' : 'FAILED' });
          if (error.code !== 'TIMEOUT' || !verifiedScreenshot) throw error;
          size = verifiedScreenshot;
          source = 'verified-screenshot';
        }
        evidence({ viewportMs: Math.round(performance.now() - started), viewportSource: source });
        return fractions.map((value, index) => String(Math.floor(Number(value) * (index ? size.height : size.width))));
      }
      if (opts.x !== undefined || opts.y !== undefined) {
        need([opts.x, opts.y].every(value => /^\d{1,5}$/.test(value ?? '')), 'invalid tap coordinates');
        return [opts.x, opts.y];
      }
      const selectors = ['id', 'text', 'desc'].filter(kind => opts['element-' + kind]);
      need(selectors.length === 1, 'tap requires x/y or one element selector');
      const tree = iosElementTree(payload(await run(['get-element-tree', '--bundleId', bundle, '--option', 'json', ...flags(timeout)], timeout)));
      const found = [], kind = selectors[0], value = opts['element-' + kind];
      const visit = node => {
        if (!node || typeof node !== 'object') return;
        if (Array.isArray(node)) { node.forEach(visit); return; }
        const label = kind === 'id' ? node.identifier : kind === 'desc' ? node.label : node.text ?? node.label ?? node.name;
        if (label === value && node.enabled !== false) {
          const rect = elementRect(node);
          if (rect)
            found.push([String(Math.round(rect.x + rect.width / 2)), String(Math.round(rect.y + rect.height / 2))]);
        }
        for (const child of Object.values(node)) if (child && typeof child === 'object') visit(child);
      };
      visit(tree);
      need(found.length === 1, 'BDC selector did not identify one visible element');
      return found[0];
    },
    async tap(bundle, point, timeout) {
      await run(['tap', ...point, '--absolute_coordinate', '--bundleId', bundle, ...flags(timeout)], timeout);
    },
    async tapAlertBox(bundle, point, timeout) {
      need(Array.isArray(point) && point.length === 2 && point.every(value => Number(value) > 0 && Number(value) < 1), 'invalid OCR alert box');
      await run(['tap', ...point.map(String), '--bundleId', bundle, ...flags(timeout)], timeout);
    },
    async type(bundle, value, timeout) {
      await run(['type-text', value, '--bundleId', bundle, ...flags(timeout)], timeout);
    },
    async swipe(bundle, points, duration, timeout) {
      await run(['drag', ...points, '--absolute_coordinate', '--duration', String(duration), '--bundleId', bundle, ...flags(timeout)], timeout);
    },
    async uninstall(bundle, timeout) {
      await run(['uninstall', '--bundleId', bundle, ...flags(timeout)], timeout);
    },
    async screenshot(timeout) {
      const file = path.join(scratch, 'screen.png');
      await run(['screenshot', file, ...flags(timeout)], timeout);
      const stat = fs.lstatSync(file, { throwIfNoEntry: false });
      need(stat?.isFile() && stat.size <= 24 * 1024 * 1024, 'BDC screenshot is unverified');
      return fs.readFileSync(file);
    },
    async disconnect() {
      if (!attempted) return true;
      // This documented UDID form removes our private route. It does not need
      // a live phone operation and remains usable after lease loss or expiry.
      await run(['disconnect', selected, '--udid', selected, '--timeout', '3'], 4000);
      return !fs.existsSync(path.join(scratch, 'bdc_config', `${selected}-server-remote`));
    },
    async close() {
      fs.rmSync(scratch, { recursive: true, force: true });
      return !fs.existsSync(scratch);
    },
  };
}

export async function runDoraIosLease({ profile, serial, model, osVersion, idc, seconds, screenshot, recovery, reconcile, operate, resume, recordLease, admitIdc = () => {} }, {
  call: providerCall = dora, startBdc = privateBdc, assertRunning = () => {}, now = Date.now, pause = delay, guard = () => {},
  promptWatchClock, promptWatchPause,
} = {}) {
  const receipt = { status: 'FAILED', kind: profile.kind, serial, model, os: osVersion, idc: iosIdc(idc), leaseVerified: false,
    timingsMs: {}, outcomes: { occupy: 'NOT_DISPATCHED', bdc: 'NOT_DISPATCHED', connect: 'NOT_DISPATCHED', metadata: 'NOT_DISPATCHED', screenshot: 'NOT_DISPATCHED' }, cleanup: {} };
  const { timingsMs, outcomes, cleanup } = receipt;
  let issued = false, sessionId, leaseOwner, deadline, requestedDeadline, registered = false, bdc, completed = false, operationCleanup;
  if (reconcile) receipt.reconciliation = { card: recovery.card, bundle: recovery.bundle, prior: reconcile };
  const timed = async (name, action) => {
    const start = performance.now();
    try { return await action(); } finally { timingsMs[name] = Math.round(performance.now() - start); }
  };
  let leaseStarted, operationStarted = false;
  const call = async (...args) => {
    try { return await providerCall(...args); }
    catch (error) {
      if (error instanceof DoraError && error.provider && (receipt.providerErrors?.length ?? 0) < 16) {
        (receipt.providerErrors ??= []).push(error.provider);
      }
      throw error;
    }
  };
  const get = async () => detail(await call('get', '--serial', serial), serial);
  const matching = (observed, allowOffline = false) => (observed.online || allowOffline) && observed.device.os === 2 && observed.device.device_type === 1
    && observed.device.country === profile.country && observed.device.model === model && observed.device.version === osVersion;
  const matchingIdc = device => !idc || iosIdc(device.idc) === idc;
  const owned = (observed, row) => matchGeneration(observed, row, sessionId) && observed.session.occupier === leaseOwner;
  const renew = async (duration, totalCap) => {
    const before = deadline;
    await gate();
    let providerBefore;
    if (totalCap !== undefined) {
      const observed = await get(), row = await findOccupied(call, serial);
      providerBefore = epoch(observed.session.to_release_at);
      need(owned(observed, row) && matching(observed)
        && providerBefore + duration * 1000 + 15_000 <= totalCap,
      'Dora renewal would exceed the requested total cap');
    }
    need(now() + 35_000 < before, 'not enough verified lease time to renew');
    const renewalAt = now();
    const requested = Math.min(renewalAt + duration * 1000, leaseStarted + profile.maxLeaseSec * 1000);
    need(requested > before, 'renewal would not extend the verified lease');
    // Do not extend the local deadline unless the same live generation reads back the extension.
    // Releasing later is still bounded by the last verified deadline on any failure.
    const secondsToRequest = Math.floor((requested - now()) / 1000);
    await call('renew', '--serial', serial, '--time-sec', String(secondsToRequest));
    const observed = await get(), row = await findOccupied(call, serial);
    const providerAfter = epoch(observed.session.to_release_at);
    const next = Math.min(requested, providerAfter);
    need(owned(observed, row) && matching(observed) && now() + 5000 < before && next > before
      && (totalCap === undefined || providerAfter > providerBefore && providerAfter <= totalCap),
    'Dora iOS renewal readback failed');
    assertRunning();
    deadline = next; requestedDeadline = requested;
    recordLease?.({ providerGeneration: sessionId, expiresAt: new Date(deadline).toISOString() });
    return deadline;
  };
  const withinLease = () => need(registered && now() + 5000 < deadline, 'Dora iOS registration is absent or expiring');
  const gate = async (cleaningUp = false, allowOffline = false, checkIdc = false) => {
    if (!cleaningUp) assertRunning();
    withinLease();
    const observed = await get(), row = await findOccupied(call, serial);
    need(owned(observed, row) && matching(observed, allowOffline)
      && epoch(observed.session.to_release_at) >= deadline, 'Dora iOS lease identity, occupancy or device changed');
    if (checkIdc) {
      need(iosIdc(observed.device.idc) === receipt.idc, 'selected Dora iPhone IDC changed before BDC');
      admitIdc(receipt.idc);
    }
    withinLease();
    if (!cleaningUp) assertRunning();
    return observed.online;
  };
  // Hardware and the companion inventory were verified when this private
  // connection was established. Fence against external release/takeover
  // without re-listing the account's occupations or BDC inventory per tap.
  const tapLease = async () => {
    assertRunning();
    withinLease();
    const observed = await get();
    need(observed.session.session_id === sessionId && observed.session.usage === 2
      && observed.session.occupier === leaseOwner && matching(observed)
      && epoch(observed.session.to_release_at) >= deadline, 'Dora iOS lease identity, occupancy or device changed');
    withinLease();
    assertRunning();
  };
  const budget = (cap = 8000) => { withinLease(); return Math.min(cap, deadline - now() - 5000); };
  const phone = async (action, cleaningUp = false, cap = 8000) => {
    await gate(cleaningUp);
    await bdc.devices(budget(cap));
    withinLease();
    if (!cleaningUp) assertRunning();
    const result = await action(budget(cap));
    await gate(cleaningUp);
    return result;
  };
  try {
    leaseStarted = now();
    requestedDeadline = leaseStarted + seconds * 1000;
    if (resume) { sessionId = resume; issued = true; } else {
    await timed('idle', async () => {
      assertRunning();
      const listing = await call('list', '--scope', 'public', '--os', 'ios', '--device-type', 'physical', '--usage', 'idle',
        '--connect-state', 'online', '--country', profile.country, '--version-min', '17', '--keyword', serial);
      const rows = listing.devices?.filter(row => row.serial === serial) ?? [];
      need(rows.length === 1 && rows[0].type === 1 && rows[0].os === 2 && rows[0].sessionUsage === 1
        && rows[0].country === profile.country && rows[0].model === model && rows[0].version === osVersion && matchingIdc(rows[0]),
      'selected device is not a matching idle public Dora iPhone');
      const observed = await get();
      need(matching(observed) && matchingIdc(observed.device) && observed.session.usage === 1 && !(await findOccupied(call, serial)),
        'selected Dora iPhone is not idle or its IDC changed');
      receipt.idc = iosIdc(observed.device.idc);
      admitIdc(receipt.idc);
    });
    assertRunning();
    leaseStarted = now();
    requestedDeadline = leaseStarted + seconds * 1000;
    await timed('occupy', async () => {
      issued = true; outcomes.occupy = unknown;
      let result;
      const attemptedAt = now();
      recordLease?.({ occupyStartedAt: new Date(attemptedAt).toISOString(),
        requestedExpiresAt: new Date(attemptedAt + seconds * 1000).toISOString() });
      try {
        result = await call('occupy', '--serial', serial, '--time-sec', String(seconds));
        need(typeof result.session_id === 'string' && result.session_id.length > 0, 'Dora occupy did not identify a lease generation');
      }
      catch (error) {
        try {
          const observed = await settleOccupy(call, serial, attemptedAt, seconds, now);
          if (observed.neverOccupied) {
            // Verify detail as well as account inventory after a lost 5xx. A
            // provider-declared conflict can independently prove a foreign lease.
            if (error.provider?.httpStatus >= 500) {
              const current = await get();
              const conflict = error.provider.message === 'Device Occupied By Other' && current.session.usage === 2
                && typeof current.session.occupier === 'string' && current.session.occupier.trim();
              need(matching(current, true) && (current.session.usage === 1 || conflict && !(await findOccupied(call, serial))),
                'Dora occupy failure did not verify the selected phone is unowned by this request');
            }
            issued = false; cleanup.release = 'never occupied';
          } else {
            sessionId = observed.sessionId;
            leaseOwner = observed.occupier;
            recordLease?.({ providerGeneration: sessionId, expiresAt: new Date(observed.expiresAt).toISOString() });
          }
        } catch { /* Ambiguous ownership retains quarantine. */ }
        throw error;
      }
      sessionId = result.session_id;
    });
    }
    await timed('leaseReadback', async () => {
      const observed = await get(), row = await findOccupied(call, serial);
      deadline = Math.min(requestedDeadline, epoch(observed.session.to_release_at));
      need(now() + 35_000 < deadline && matching(observed) && matchGeneration(observed, row, sessionId), 'Dora iOS lease readback failed');
      leaseOwner = observed.session.occupier;
      registered = true; receipt.leaseVerified = true; outcomes.occupy = 'VERIFIED';
      recordLease?.({ providerGeneration: sessionId, expiresAt: new Date(deadline).toISOString() });
      need(resume || matchingIdc(observed.device), 'selected Dora iPhone IDC changed during occupation');
      receipt.idc = iosIdc(observed.device.idc);
    });
    let target;
    await timed('endpoint', async () => {
      await gate(false, false, !resume); outcomes.bdc = unknown;
      target = address(await call('bdc', '--serial', serial));
      outcomes.bdc = 'VERIFIED';
    });
    await timed('connect', async () => {
      await gate(); bdc = startBdc(profile); outcomes.connect = unknown;
      await bdc.connect(target, serial, budget(operate ? 20_000 : 8000));
      await gate(); await bdc.devices(budget(operate ? 20_000 : 8000)); await gate();
      outcomes.connect = 'VERIFIED';
    });
    await timed('metadata', async () => {
      outcomes.metadata = unknown;
      receipt.metadataEvidence = {};
      const info = name => {
        receipt.metadataEvidence[name] = { field: name, category: 'unavailable', status: unknown };
        // Catch only the optional read. The surrounding lease/UDID gates must
        // still succeed, including the readback after a failed metadata command.
        return phone(async timeout => {
          try { return await bdc.info(name, timeout, evidence => { receipt.metadataEvidence[name] = { ...evidence, status: unknown }; }, !!(recovery || operate)); }
          catch {
            if (receipt.metadataEvidence[name].category === 'unavailable') {
              receipt.metadataEvidence[name].category = 'command-failed';
            }
            return undefined;
          }
        }, false, operate ? 20_000 : 8000);
      };
      const hardwareModel = await info('ProductType');
      const hardwareVerified = isAppleProductType(hardwareModel, 'iPhone');
      receipt.metadataEvidence.ProductType.status = hardwareVerified ? 'VERIFIED' : unknown;
      if (recovery || operate) {
        need(hardwareVerified, 'BDC did not verify physical iPhone ProductType');
        need(hardwareModel !== 'iPhone16,2', 'iPhone 15 Pro Max is out of scope');
      }
      const version = await info('ProductVersion');
      const versionVerified = version === osVersion;
      receipt.metadataEvidence.ProductVersion.status = versionVerified ? 'VERIFIED' : unknown;
      receipt.observed = {};
      if (hardwareVerified) receipt.observed.hardwareModel = hardwareModel;
      if (versionVerified) receipt.observed.os = version;
      if (hardwareVerified && versionVerified) outcomes.metadata = 'VERIFIED';
      if (recovery || operate) need(versionVerified, 'BDC did not verify the leased iOS version');
    });
    if (operate) {
      operationStarted = true;
      completed = await operate({ bdc, phone, gate, tapLease, rebootOnline: () => gate(false, true), rebootSupported: profile.reboot === 'bdc-reboot', budget, renew, receipt, providerGeneration: sessionId, now, deadline: () => deadline,
        promptWatchClock, promptWatchPause,
        setCleanup: callback => { operationCleanup = callback; } });
      return receipt;
    }
    if (reconcile) {
      cleanup.fixture = unknown;
      await timed('fixtureCleanup', async () => {
        if (await phone(timeout => bdc.contains(recovery.bundle, timeout))) {
          receipt.installedApp = await phone(timeout => bdc.app(recovery, timeout));
          let sent = false;
          try {
            await phone(async () => {
              await guard();
              await gate();
              sent = true;
              await bdc.uninstall(recovery.bundle, budget());
            });
          } catch (error) { if (!sent) throw error; }
          need(!await phone(timeout => bdc.contains(recovery.bundle, timeout)), 'fixture still present after reconciliation');
          cleanup.fixture = 'uninstalled; absence verified';
        } else cleanup.fixture = 'absence verified';
      });
      completed = true;
      return receipt;
    }
    await timed('screenshot', async () => {
      outcomes.screenshot = unknown;
      if (profile.screenshot !== 'bdc-screenshot') return;
      const png = await phone(timeout => bdc.screenshot(timeout));
      need(Buffer.isBuffer(png) && png.length > 33 && png.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))
        && png.subarray(-12).equals(Buffer.from('0000000049454e44ae426082', 'hex')), 'BDC screenshot was not a complete PNG');
      assertRunning(); writeNew(screenshot, png);
      receipt.screenshot = { path: screenshot, sha256: hash(png), bytes: png.length }; outcomes.screenshot = 'VERIFIED';
    });
    completed = true;
  } catch (error) {
    receipt.failure = safeMessage(error);
    if (!operationStarted && error.code === 'IDC_UNAVAILABLE') receipt.admissionSkip = error.code;
    if (!operationStarted && (forbiddenIosIdc(error.provider) || error.code === 'PROVIDER_TRANSIENT' && error.provider?.httpStatus >= 500)) {
      receipt.admissionFailure = error.provider;
    }
    if (error.code === 'QUOTA') receipt.quota = { current: error.current, limit: error.limit };
  } finally {
    if (operationCleanup) {
      try { await operationCleanup(); } catch { cleanup.apps = unknown; }
    }
    if (bdc) {
      if (bdc.alertEvidence?.length) receipt.alertEvidence = bdc.alertEvidence;
      cleanup.disconnect = unknown; cleanup.client = unknown;
      try { if (await timed('disconnect', () => bdc.disconnect())) cleanup.disconnect = 'disconnected'; } catch { /* Always close our private client. */ }
      try { if (await timed('clientCleanup', () => bdc.close())) cleanup.client = 'removed'; } catch { /* Record uncertainty. */ }
    }
    if (issued) {
      cleanup.release = unknown;
      try {
        await timed('release', async () => {
          const observed = await get(), row = await findOccupied(call, serial);
          if (!sessionId) return; // Never release an ambiguous occupy by serial.
          const gone = (device, occupied) => (device.session.usage === 1 && !occupied)
            || (device.session.usage === 2 && typeof device.session.session_id === 'string' && device.session.session_id.length > 0
              && device.session.session_id !== sessionId && typeof device.session.occupier === 'string' && device.session.occupier.length > 0
              && (!occupied || occupied.sessionUsage === 2 && occupied.sessionOccupier === device.session.occupier));
          let current = observed, occupied = row;
          for (let dispatch = 0; dispatch < 2; dispatch++) {
            if (dispatch) { current = await get(); occupied = await findOccupied(call, serial); }
            if (gone(current, occupied)) { cleanup.release = 'generation absent'; return; }
            if (!owned(current, occupied)
              || now() + 15_000 >= Math.min(requestedDeadline, epoch(current.session.to_release_at))) return;
            receipt.releaseAttempts = dispatch + 1;
            try { await call('release', '--serial', serial); } catch { /* Verify before considering one retry. */ }
            for (let attempt = 0; attempt < 3; attempt++) {
              if (attempt) await pause(500);
              current = await get(); occupied = await findOccupied(call, serial);
              if (gone(current, occupied)) { cleanup.release = 'generation absent'; return; }
              // A missing/conflicting generation or a reassigned phone stops
              // cleanup. Never send a serial-based retry into another lease.
              if (!owned(current, occupied)) return;
            }
          }
        });
      } catch { /* No cleanup command without ownership proof. */ }
    }
    if (registered) { registered = false; cleanup.registration = 'deregistered'; }
    receipt.status = Object.values(cleanup).includes(unknown) || completed && outcomes.screenshot === unknown
      ? unknown : receipt.quota ? 'QUOTA' : completed ? 'PASS' : 'FAILED';
    if (receipt.quota) Object.assign(receipt, receipt.quota);
  }
  return receipt;
}

export function safeOutput(file, extension) {
  need(path.isAbsolute(file) && path.normalize(file) === file && file.endsWith(extension)
    && !fs.lstatSync(file, { throwIfNoEntry: false }), doraIosUsage);
  for (let parent = path.dirname(file); ; parent = path.dirname(parent)) {
    need(fs.lstatSync(parent).isDirectory() && !fs.lstatSync(path.join(parent, '.git'), { throwIfNoEntry: false }), 'Dora outputs need a task directory outside worktrees');
    if (parent === path.dirname(parent)) break;
  }
  fs.accessSync(path.dirname(file), fs.constants.W_OK);
}

export function checkBdc(profile) {
  const stat = fs.lstatSync(profile.bdc.path, { throwIfNoEntry: false });
  need(stat?.isFile() && stat.size > 0 && stat.size <= 200 * 1024 * 1024
    && hash(fs.readFileSync(profile.bdc.path)) === profile.bdc.sha256, 'official private BDC binary is missing or differs from the pinned hash');
  fs.accessSync(profile.bdc.path, fs.constants.X_OK);
}

export async function doraIosCli(args, { profile, root, lock, checkClient = checkBdc, runLease = runDoraIosLease }) {
  const values = new Map(), required = ['by', 'project', 'task', 'serial', 'model', 'os', 'screenshot', 'receipt'];
  for (let i = 0; i < args.length; i += 2) {
    const name = args[i]?.slice(2), value = args[i + 1];
    need(args[i]?.startsWith('--') && [...required, 'seconds', 'reconcile'].includes(name) && !values.has(name)
      && value && !/[\r\n\0]/.test(value), doraIosUsage);
    values.set(name, value);
  }
  need(required.every(name => values.has(name)), doraIosUsage);
  const { by, project, task, serial, model, os: osVersion, screenshot, receipt: receiptFile, reconcile } = Object.fromEntries(values);
  const permit = profile.historicalReconciliation;
  const seconds = Number(values.get('seconds') ?? (reconcile ? permit?.maxLeaseSec : Math.min(1800, profile.maxLeaseSec)));
  need(profile.kind === 'dora-ios' && profile.platform === 'ios' && profile.country === 'CN'
    && profile.scope === 'card-scoped' && profile.minOsMajor === 17 && Number.isInteger(profile.maxLeaseSec)
    && profile.maxLeaseSec >= 90 && profile.maxLeaseSec <= 14400
    && [by, project, task].every(value => idPattern.test(value)) && serialPattern.test(serial)
    && /^iPhone (?:[1-9]\d?)(?: (?:Plus|Pro|Pro Max|mini|Air|e))?$/.test(model) && model !== 'iPhone 15 Pro Max'
    && versionPattern.test(osVersion) && /^\d+$/.test(values.get('seconds') ?? String(seconds))
    && Number.isInteger(seconds) && seconds >= 90 && seconds <= Math.min(1800, profile.maxLeaseSec), doraIosUsage);
  need(os.hostname() === profile.host, 'Dora iOS requires the approved main-mini executor');
  const resources = fs.readFileSync(path.join(root, 'resources.tsv'), 'utf8').split(/\r?\n/).map(line => line.split('\t'));
  need(!resources.some(row => row[1] === 'device' && row[3] === serial), 'registered local devices cannot use Dora iOS');
  safeOutput(screenshot, '.png'); safeOutput(receiptFile, '.json');
  const quarantine = path.join(root, 'locks', '.device-kit-dora-ios-quarantine.json');
  let recovery;
  if (reconcile) {
    need(permit?.card === 'C-20261205-dora-ios-install' && permit.bundle === 'org.example.doraiostrial.r20261205'
      && permit.inputSha256 === '01b113f59d4bf765c5b8417b6f00fe357ba3ef93718ee889475878789e5a8e38'
      && sameProject(project, permit.project, root) && task === permit.task && seconds >= 360 && seconds <= Math.min(permit.maxLeaseSec, 900)
      && profile.screenshot === 'bdc-screenshot', 'Dora iOS install trial requires the exact card, task, IPA hash and a 360..900s lease');
    need(reconcile === path.join(root, 'tasks', permit.task, 'attempt-1', 'receipt.json')
      && serial === '00008140-00023C3A1487801C' && model === 'iPhone 16 Pro' && osVersion === '18.5',
    'Dora iOS reconciliation is scoped to the owner-approved attempt-1 phone and receipt');
    recovery = permit;
  }
  let reconcileMarker;
  const checkQuarantine = () => {
    if (!reconcile) requireNoIosQuarantine(root, serial, { skipLegacy: true });
    const markerFile = fs.lstatSync(quarantine, { throwIfNoEntry: false });
    if (!reconcile) {
      if (!markerFile) return;
      need(markerFile.isFile() && markerFile.size <= 4096, 'Dora iOS cleanup needs owner verification before another lease');
      const marker = JSON.parse(fs.readFileSync(quarantine, 'utf8'));
      need(marker.status === unknown && marker.scope === 'serial' && serialPattern.test(marker.serial) && marker.serial !== serial,
        'Dora iOS cleanup needs owner verification before another lease');
      return;
    }
    need(markerFile?.isFile() && markerFile.size <= 4096, 'Dora iOS reconciliation requires an existing quarantine');
    const text = fs.readFileSync(quarantine, 'utf8'), marker = JSON.parse(text);
    const original = fs.lstatSync(reconcile, { throwIfNoEntry: false });
    need(marker?.status === unknown && marker.receipt === reconcile && !Object.hasOwn(marker, 'previous')
      && (marker.scope === undefined && marker.serial === undefined || marker.scope === 'serial' && marker.serial === serial)
      && original?.isFile() && original.size <= 16384
      && fs.realpathSync(reconcile) === reconcile, 'Dora iOS reconciliation requires the exact quarantined receipt');
    const { dev, ino } = markerFile;
    need(!reconcileMarker || reconcileMarker.dev === dev && reconcileMarker.ino === ino && reconcileMarker.text === text,
      'Dora iOS quarantine changed during reconciliation');
    const prior = JSON.parse(fs.readFileSync(reconcile, 'utf8'));
    need(prior?.kind === profile.kind && prior.serial === serial && prior.model === model && prior.os === osVersion
      && sameProject(prior.project, project, root) && prior.task === task && prior.status === unknown && prior.leaseVerified === true
      && prior.trial?.card === permit.card && prior.trial.bundle === permit.bundle && prior.trial.inputSha256 === permit.inputSha256
      && prior.outcomes?.absence === 'VERIFIED'
      && [unknown, 'RESIGN_FAILED', 'INSTALL_FAILED', 'COMMAND_FAILED', 'ACKNOWLEDGED', 'NOT_CONFIRMED'].includes(prior.outcomes.install)
      && prior.cleanup?.fixture === unknown && prior.cleanup.release === 'generation absent', 'Dora iOS reconciliation receipt does not prove trial ownership');
    return { dev, ino, text };
  };
  const parent = process.ppid;
  let interrupted = false;
  const stop = () => { interrupted = true; };
  const check = () => {
    need(!interrupted && process.ppid === parent && parent > 1, 'Dora iOS wrapper interrupted or owner exited');
    return checkQuarantine();
  };
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  for (const signal of signals) process.on(signal, stop);
  try {
    check();
    checkClient(profile);
    return await lock(doraDeviceLock('ios', serial), check, async () => {
      reconcileMarker = check();
      checkClient(profile);
      const guard = recovery ? async () => {
        await readDoraGrant(path.join(root, 'board'),
          { cardId: recovery.card, project, device: profile.kind, bundle: recovery.bundle },
          { transport: 'dora-resign', testSha256: recovery.inputSha256 });
        await guardDoraIosApp(root, serial, recovery);
      } : undefined;
      if (guard) await guard();
      const result = await runLease({ profile, serial, model, osVersion, seconds, screenshot, recovery, reconcile }, { assertRunning: check, guard });
      const saved = { ...result, by, project, task, client: { version: profile.bdc.version, revision: profile.bdc.revision, sha256: profile.bdc.sha256 } };
      if (!reconcile && Object.values(result.cleanup).includes(unknown)) {
        if (fs.existsSync(quarantine)) {
          // A second uncertain serial restores the global stop; both receipts survive.
          const previous = JSON.parse(fs.readFileSync(quarantine, 'utf8'));
          const next = quarantine + '.pending';
          writeNew(next, JSON.stringify({ status: unknown, receipt: receiptFile, previous: previous.receipt }) + '\n');
          fs.renameSync(next, quarantine);
        } else writeNew(quarantine, JSON.stringify({ status: unknown, receipt: receiptFile }) + '\n');
      }
      writeNew(receiptFile, JSON.stringify(saved, null, 2) + '\n');
      if (reconcile && result.status === 'PASS' && result.cleanup.release === 'generation absent'
        && ['absence verified', 'uninstalled; absence verified'].includes(result.cleanup.fixture)) {
        // Keep the readback receipt before removing only the marker we opened under the lock.
        check();
        fs.unlinkSync(quarantine);
        need(!fs.lstatSync(quarantine, { throwIfNoEntry: false }), 'Dora iOS quarantine removal could not be verified');
      }
      return saved;
    });
  } finally {
    for (const signal of signals) process.off(signal, stop);
  }
}
