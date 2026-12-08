import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { UNKNOWN, androidCommandRejected, shellQuote } from './device-platform.mjs';

const globalKeys = ['http_proxy', 'global_http_proxy_host', 'global_http_proxy_port',
  'global_http_proxy_exclusion_list', 'global_proxy_pac_url'];
const defaults = { ...Object.fromEntries(globalKeys.map(key => [key, null])), wifiProxy: null,
  private_dns_mode: 'opportunistic', private_dns_specifier: null, always_on_vpn_app: null,
  always_on_vpn_lockdown: false, activeVpn: false, adbReverse: [], adbForward: [] };
const iosFields = ['activeProxy', 'wifiProxy', 'privateDns', 'alwaysOnVpn', 'activeVpn'];
const fieldNames = ios => ios ? iosFields : Object.keys(defaults);
const unknown = ios => Object.fromEntries(fieldNames(ios).map(key => [key, UNKNOWN]));
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const cleanProxy = fields => globalKeys.every(key => fields[key] === null);
const validResult = result => result.code === 0 && !result.timedOut && !androidCommandRejected(result);

async function read(command, parse) {
  try {
    const result = await command();
    if (validResult(result)) return parse(result.stdout.toString());
  } catch (error) {
    if (/^(LEASE|CANCELLED)/.test(error.kind ?? '')) throw error;
  }
  return UNKNOWN;
}

function readSetting(key, value) {
  const text = value.trim();
  if (text === UNKNOWN || /[\r\n\x00-\x1f]/.test(text) || text.length > 2048) return UNKNOWN;
  const unset = !text || text === 'null';
  if (key === 'http_proxy' && text === ':0' || key === 'global_http_proxy_port' && text === '0') return null;
  if (key === 'private_dns_mode') return unset ? defaults[key] : /^(off|opportunistic|hostname)$/.test(text) ? text : UNKNOWN;
  if (key === 'always_on_vpn_lockdown') return unset || text === '0' ? false : text === '1' ? true : UNKNOWN;
  if (unset) return null;
  // Report that a PAC URL exists without exposing paths, queries, or user info.
  if (key === 'global_proxy_pac_url') {
    try { return new URL(text).origin !== 'null' ? new URL(text).origin : 'configured'; } catch { return 'configured'; }
  }
  return /^[a-z0-9_.*,:\[\]%-]+$/i.test(text) ? text : 'configured';
}

export function connectivityRoutes(output) {
  const unknownRoutes = { wifiProxy: UNKNOWN, activeVpn: UNKNOWN };
  const lines = output.split(/\r?\n/);
  const start = lines.findIndex(line => /^\s*Current Networks:\s*$/.test(line));
  if (start < 0) return unknownRoutes;
  const section = [];
  for (const line of lines.slice(start + 1)) {
    if (!line.trim() || /^\s*(?:NetworkAgentInfo\b|\{?network\{\d+\})/.test(line)) section.push(line.trim());
    else if (/^\s*[A-Za-z][A-Za-z ]+:\s*$/.test(line)) break;
    else if (section.length && line.match(/^\s+/)?.[0].length > 2) section[section.length - 1] += ' ' + line.trim();
    else return unknownRoutes;
  }
  const agents = section.filter(Boolean).map(line => {
    const transport = line.match(/\bTransports:\s*([A-Z_]+(?:[|&][A-Z_]+)*)/)?.[1].split(/[|&]/);
    const legacy = line.match(/^NetworkAgentInfo\s*\[\s*(WIFI|MOBILE|VPN|ETHERNET|BLUETOOTH)\b/)?.[1];
    const id = line.match(/\bnetwork\{(\d+)\}/)?.[1] ?? line.match(/ - (\d+)\]/)?.[1];
    return { line, id, transport: transport ?? (legacy && [legacy]) };
  });
  const complete = agents.every(agent => agent.transport);
  const wifi = agents.filter(agent => agent.transport?.includes('WIFI') && !agent.transport.includes('VPN'));
  const activeId = output.match(/^\s*Active default network:\s*(\d+)\s*$/m)?.[1];
  const activeWifi = wifi.find(agent => activeId && agent.id === activeId) ?? (wifi.length === 1 ? wifi[0] : undefined);
  let wifiProxy = !wifi.length && complete ? null : UNKNOWN;
  if (activeWifi) {
    const properties = activeWifi.line.match(/\blp\{\{?(.+?)(?=\}\s*\}?\s*(?:nc\{|$))/i)?.[1]
      ?? activeWifi.line.match(/\bLinkProperties:\s*\{(.+?)(?=\}\s*(?:NetworkCapabilities|$))/i)?.[1];
    if (properties && /\bInterfaceName:/.test(properties) && /\bRoutes:/.test(properties)) {
      const proxy = properties.match(/\bHttpProxy:\s*(.*)/i)?.[1];
      if (!proxy || /^(?:null|none)$/i.test(proxy.trim())) wifiProxy = null;
      else {
        const direct = proxy.match(/^\[([\w.:[\]%-]+)\]\s*(?::\s*)?(\d{1,5})\b/);
        wifiProxy = direct ? { host: direct[1], port: Number(direct[2]) } : 'configured';
      }
    }
  }
  return { wifiProxy, activeVpn: agents.some(agent => agent.transport?.includes('VPN')) || (complete ? false : UNKNOWN) };
}

const endpoint = /^(?:tcp|local|localabstract|localreserved|localfilesystem|jdwp|vsock|dev|dev-raw|abb|abb_exec):[a-z0-9_.:/@%+-]+$/i;
export function adbRouteRows(output, serial, direction) {
  const rows = [];
  for (const line of output.trim().split(/\r?\n/).filter(Boolean)) {
    const [first, second, third, ...extra] = line.trim().split(/\s+/);
    if (direction === 'forward' && first !== serial && /^[a-z0-9_.:\[\]-]+$/i.test(first) && third && !extra.length) continue;
    const [local, remote] = direction === 'reverse' && !third ? [first, second] : [second, third];
    if (extra.length || !endpoint.test(local ?? '') || !endpoint.test(remote ?? '') || rows.some(row => row.local === local)) return UNKNOWN;
    rows.push({ local, remote });
  }
  return rows.sort((a, b) => a.local.localeCompare(b.local));
}

export function routeVerdict(fields, baseline) {
  const notClean = [], unverified = [];
  for (const [key, value] of Object.entries(fields)) {
    if (value === UNKNOWN) { unverified.push(key); continue; }
    if (Object.hasOwn(baseline ?? {}, key) && baseline[key] !== UNKNOWN) {
      if (!same(value, baseline[key])) notClean.push(key);
      continue;
    }
    if (key === 'private_dns_specifier' && fields.private_dns_mode !== 'hostname') continue;
    if (key === 'private_dns_mode' && value === 'off') continue;
    if (!same(value, defaults[key])) notClean.push(key);
  }
  return { verdict: notClean.length ? 'NOT_CLEAN' : unverified.length ? 'UNVERIFIED' : 'CLEAN', notClean, unverified };
}

export const routeLine = result => result.verdict === 'CLEAN' ? 'CLEAN'
  : `${result.verdict}(${(result.verdict === 'NOT_CLEAN' ? result.notClean : result.unverified).join(', ')})`;

export const routeRemedy = (id, { by, project, task }) =>
  `${task ? '' : "RES_DEVICE_TASK='' "}res device netroute ${id} --clear --by ${shellQuote(by)} --project ${shellQuote(project)}${task ? ` --task ${shellQuote(task)}` : ''}`;

// The take snapshot protects pre-existing tunnels and read-only settings.
// A global override is never inherited as the shared phone's safe baseline.
export function routeBaseline(saved) {
  return { ...saved, ...Object.fromEntries(globalKeys.map(key => [key, null])) };
}

export function networkRoutes(device, serial) {
  const shell = (args, options) => device.shellResult(args, { timeout: 4000, ...options });
  const adb = (args, options) => device.adb(args, { timeout: 4000, ...options });
  const missing = keys => Object.fromEntries(keys.map(key => [key, UNKNOWN]));
  async function settings(scope, keys) {
    // Read only the named keys, in one ADB command. The per-key status avoids
    // treating a partially failed batch as known clean.
    const script = keys.map(key => {
      const command = ['settings', ...(scope === 'secure' ? ['--user', 'current'] : []), 'get', scope, key].map(shellQuote).join(' ');
      return `printf '%s\\t%s\\n' ${shellQuote(key)} "$(${command} 2>/dev/null || printf UNVERIFIED)"`;
    }).join('; ');
    const values = await read(() => adb(['shell', script]), output => {
      const lines = output.replace(/\r?\n$/, '').split(/\r?\n/);
      if (lines.length !== keys.length || !keys.every((key, i) => lines[i].startsWith(key + '\t'))) return UNKNOWN;
      return Object.fromEntries(keys.map((key, i) => [key, readSetting(key, lines[i].slice(key.length + 1))]));
    });
    return values === UNKNOWN ? missing(keys) : values;
  }
  const globals = () => settings('global', globalKeys);
  const rows = direction => read(() => adb([direction, '--list']), output => adbRouteRows(output, serial, direction));
  async function probe() {
    // CoreDevice and the calibrated WDA endpoints do not expose the system
    // proxy or VPN. Do not substitute the host's settings or navigate Settings.
    if (device.ios) return { source: 'no device-side route probe', fields: unknown(true) };
    const [global, secure, routes, adbReverse, adbForward] = await Promise.all([
      settings('global', [...globalKeys, 'private_dns_mode', 'private_dns_specifier']),
      settings('secure', ['always_on_vpn_app', 'always_on_vpn_lockdown']),
      read(() => shell(['dumpsys', 'connectivity'], { outputLimit: 2 * 1024 * 1024 }), connectivityRoutes), rows('reverse'), rows('forward'),
    ]);
    const { private_dns_mode, private_dns_specifier, ...proxy } = global;
    return { source: 'adb settings, connectivity LinkProperties and tunnel lists', fields: { ...proxy,
      ...(routes === UNKNOWN ? { wifiProxy: UNKNOWN, activeVpn: UNKNOWN } : routes), private_dns_mode,
      private_dns_specifier, ...secure, adbReverse, adbForward } };
  }
  const mutate = (dispatch, action) => read(() => dispatch({ operation: true }), () => true).then(result => result === true ? null : action);
  async function clearGlobal() {
    const failed = [];
    // The connectivity service observes http_proxy. Deleting that key alone
    // leaves the service's global proxy and its separate host/port settings.
    const reset = await mutate(options => shell(['settings', 'put', 'global', 'http_proxy', ':0'], options), 'reset http_proxy');
    if (reset) failed.push(reset);
    else for (const key of globalKeys.slice(1)) {
      const failure = await mutate(options => shell(['settings', 'delete', 'global', key], options), `delete ${key}`);
      if (failure) failed.push(failure);
    }
    let after;
    for (let i = 0; i < 3; i++) {
      after = await globals();
      if (cleanProxy(after)) break;
      if (i < 2) await delay(250);
    }
    return { fields: after, failed };
  }
  async function setGlobalHttpProxy(host, port) {
    if (device.ios || !/^[a-z0-9.-]+$/i.test(host) || !Number.isInteger(port) || port < 1 || port > 65535) throw Error('invalid Android proxy endpoint');
    const failed = await mutate(options => shell(['settings', 'put', 'global', 'http_proxy', `${host}:${port}`], options), 'set http_proxy');
    const fields = await globals();
    if (failed || (fields.http_proxy !== `${host}:${port}`
      && (fields.global_http_proxy_host !== host || fields.global_http_proxy_port !== String(port)))) throw Error('proxy write not verified');
    return fields;
  }
  async function cleanup(before, baseline, { restore = false } = {}) {
    const removed = [], failed = [];
    if (!device.ios) {
      const desired = restore ? baseline : defaults;
      if (cleanProxy(desired ?? {}) && (!restore || !cleanProxy(before.fields))) failed.push(...(await clearGlobal()).failed);
      // Without a verified take list, ownership of an existing mapping cannot
      // be attributed to this lease. A reused baseline selector is protected.
      for (const [direction, key] of [['reverse', 'adbReverse'], ['forward', 'adbForward']]) {
        const saved = baseline?.[key];
        if (!Array.isArray(saved) || !Array.isArray(before.fields[key])) continue;
        for (const row of before.fields[key]) {
          if (saved.some(old => old.local === row.local)) continue;
          const current = await rows(direction);
          if (!Array.isArray(current) || !current.some(candidate => same(candidate, row))) continue;
          const failure = await mutate(options => adb([direction, '--remove', row.local], options), `remove ${direction} ${row.local}`);
          const after = await rows(direction);
          if (Array.isArray(after) && !after.some(candidate => candidate.local === row.local)) removed.push({ direction, ...row });
          if (failure || !Array.isArray(after) || after.some(candidate => candidate.local === row.local)) {
            failed.push(failure ?? `verify ${direction} ${row.local} removed`);
          }
        }
      }
    }
    return { ...(await probe()), removed, failed };
  }
  return { probe, cleanup, clearGlobal, setGlobalHttpProxy };
}

export function netrouteSnapshot(root, id, generation) {
  const file = path.join(root, 'locks', `${id}.d`, 'netroute.json');
  return {
    save(fields) {
      fs.writeFileSync(file, JSON.stringify({ generation, fields }), { flag: 'wx', mode: 0o600 });
    },
    read() {
      try {
        const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
        try {
          const info = fs.fstatSync(fd);
          if (!info.isFile() || info.uid !== process.getuid() || info.mode & 0o077 || info.size > 128 * 1024) return;
          const saved = JSON.parse(fs.readFileSync(fd, 'utf8'));
          if (saved.generation === generation && saved.fields && typeof saved.fields === 'object') return saved.fields;
        } finally { fs.closeSync(fd); }
      } catch { /* No verified take snapshot for this generation. */ }
    },
  };
}
