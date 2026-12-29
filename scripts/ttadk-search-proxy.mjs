#!/usr/bin/env node
// ttadk-search-proxy: gives Codex-on-TTADK web search (verified 2026-11-07).
//
//   node ttadk-search-proxy.mjs --port N --upstream https://llmbox-global.byteintl.net [--log FILE]
//
// Codex sends its hosted `web_search` tool only to OpenAI's own provider; to a custom provider such as TTADK it sends
// none, and with `supports_standalone_web_search` it calls OpenAI's standalone `/alpha/search` endpoint instead, which
// the gateway doesn't have (404). The gateway does run the hosted tool itself when a Responses request carries it. So
// this local pass-through adds `{ type: "web_search" }` to every `POST …/responses` body and forwards everything else
// unchanged, streaming the response back. The TTADK account's provider (`ttadk_app`, written by `codex-worker
// ttadk-setup`) points here, so every TTADK worker can search, as official Codex and Claude Code do by default.
//
// Binds 127.0.0.1 only. Logs method, path, status and whether a tool was added — never headers, tokens or bodies.
// GET /__health answers 200 "ttadk-search-proxy" (codex-worker and quota.mjs check it).
// Token quota: the gateway gives each user a fixed number of tokens per day (about 500M, input + output, cached input
// counted in full; models weigh differently; measured 2026-11-08) and per hour, shared by all models. Over it, it
// answers 403/429 "quota exceeded: Daily Limits exceeded. Resets at <ISO>". Every TTADK call passes here, so the proxy
// records that in --quota-file (default quota-limit.json next to --log): {"kind","resetsAt","seenAt"}. quota.mjs reads
// it and holds TTADK until the reset.
// Connect latency to the gateway can exceed Node's 250 ms per-address happy-eyeballs attempt (2026-11-17: ~0.4-1 s
// over the corporate VPN, dual-stack DNS), which made every upstream connect time out. Give each attempt 2 s.
import { quotaLimitMatch, quotaLimitRecord } from './lib/ttadk-quota-limit.mjs';
import { readRegularFile, writeJson } from './lib/shared-file.mjs';
import net from 'node:net';
net.setDefaultAutoSelectFamilyAttemptTimeout(2000);
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { parseEnv } from 'node:util';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { MODELHUB_MODEL, MODELHUB_UPSTREAM } from './lib/responses-proxy-account.mjs';
import { MODELHUB_LIMITS, MODELHUB_WAIT_MS, modelhubRate } from './lib/modelhub-rate.mjs';

const args = process.argv.slice(2), opt = {};
for (let i = 0; i < args.length; i++) if (args[i].startsWith('--')) opt[args[i].slice(2)] = args[i + 1]?.startsWith('--') ? true : args[++i];
const port = Number(opt.port), upstream = typeof opt.upstream === 'string' ? opt.upstream.replace(/\/+$/, '') : '';
const modelhub = opt.modelhub === true;
const fixtureUpstream = modelhub && /^http:\/\/127\.0\.0\.1:\d+$/.test(upstream);
if (!Number.isInteger(port) || port <= 0 || (modelhub
  ? upstream !== MODELHUB_UPSTREAM && !fixtureUpstream : !/^https:\/\//.test(upstream))) {
  process.stderr.write('usage: ttadk-search-proxy.mjs --port N --upstream https://<gateway> [--log FILE]\n'); process.exit(2);
}
const log = (line) => { if (typeof opt.log === 'string') try { fs.appendFileSync(opt.log, `${new Date().toISOString()} ${line}\n`); } catch {} };
const quotaFile = typeof opt['quota-file'] === 'string' ? opt['quota-file']
  : typeof opt.log === 'string' ? opt.log.replace(/[^/]*$/, 'quota-limit.json') : null;
const noteQuota = (text) => {
  const limit = quotaLimitRecord(quotaLimitMatch(text));
  if (!limit || !quotaFile) return;
  try { writeJson(quotaFile, limit); } catch {}
  log(`quota: ${limit.kind} limit exceeded, resets at ${new Date(limit.resetsAt).toISOString()}`);
};
let modelhubAk, rate, unavailable;
if (modelhub) {
  try {
    // The owner may share one key file with another project; read it in place, never copy it.
    const file = fs.realpathSync(opt['modelhub-env-path']);
    const info = fs.statSync(file);
    if ((info.mode & 0o077) || info.uid !== process.getuid())
      throw Error('ModelHub configuration file must be private to this user');
    modelhubAk = parseEnv(readRegularFile(file).toString('utf8')).MODELHUB_AK?.trim();
    if (!modelhubAk || /[\r\n]/.test(modelhubAk) || fixtureUpstream && !modelhubAk.startsWith('fixture-'))
      unavailable = 'ModelHub credential is missing or invalid';
  } catch { unavailable = 'ModelHub credential file is missing or unreadable'; }
  try { rate = modelhubRate(path.join(path.dirname(opt.log), 'modelhub-rate.json')); }
  catch { unavailable = 'ModelHub rate ledger is unreadable'; }
}
const HOP = new Set(['host', 'connection', 'content-length', 'accept-encoding', 'transfer-encoding', 'keep-alive']);

const json = (res, status, data, headers = {}) => {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(data));
};
const denied = (res, wait) => json(res, 429, { error: { message: 'ModelHub request pacing' } },
  { 'retry-after': String(Math.ceil(wait / 1000)) });
const isLimit = value => [value?.code, value?.error?.code, value?.response?.error?.code].some(code => String(code) === '-2004');
const parseJson = text => { try { return JSON.parse(text); } catch { return null; } };

const server = http.createServer((req, res) => {
  handle(req, res).catch(() => {
    if (!res.headersSent) json(res, 502, { error: { message: 'Responses proxy request failed' } });
    else res.destroy();
  });
});
let queued = 0;
async function handle(req, res) {
  if (modelhub && req.headers.origin) return json(res, 403, { error: { message: 'ModelHub proxy requires a local client' } });
  if (modelhub && req.method === 'GET' && req.url === '/__modelhub/status')
    return json(res, 200, { unavailable, ...rate?.status() });
  if (modelhub && unavailable) return json(res, 503, { error: { message: unavailable } });
  if (modelhub && req.method === 'GET' && req.url === '/__health') return res.end('modelhub-responses-proxy');
  if (modelhub && (req.method !== 'POST' || !/^\/responses(?:\/compact)?$/.test(req.url)))
    return json(res, 404, { error: { message: 'ModelHub supports only the Responses API' } });

  if (req.method === 'GET' && req.url === '/__health') { res.writeHead(200, { 'content-type': 'text/plain' }); return res.end('ttadk-search-proxy'); }
  if (modelhub && !/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? ''))
    return json(res, 415, { error: { message: 'ModelHub expects JSON input' } });
  const chunks = [];
  let bytes = 0;
  try {
    for await (const c of req) {
      bytes += c.length;
      if (modelhub && bytes > 16 * 1024 * 1024) return json(res, 413, { error: { message: 'ModelHub request is too large' } });
      chunks.push(c);
    }
  } catch { res.writeHead(400); return res.end(); }
  let body = Buffer.concat(chunks), added = false;
  const payload = parseJson(body.toString('utf8'));
  if (modelhub && (payload?.model !== MODELHUB_MODEL || payload.previous_response_id))
    return json(res, 400, { error: { message: 'ModelHub requires gpt-6.2-sol with explicit input' } });
  if (req.method === 'POST' && /\/responses(\?|$)/.test(req.url)) {
    if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
      const j = payload;
      const tools = Array.isArray(j.tools) ? j.tools : [];
      if (!tools.some((t) => t?.type === 'web_search' || t?.type === 'web_search_preview')) {
        j.tools = [...tools, { type: 'web_search' }]; body = Buffer.from(JSON.stringify(j)); added = true;
      }
    }
  }
  const headers = {};
  for (const [k, v] of Object.entries(req.headers)) if (!HOP.has(k)) headers[k] = v;
  const ac = new AbortController();
  res.on('close', () => { if (!res.writableFinished) ac.abort(); });
  if (modelhub) return forwardModelhub(req, res, body, payload, ac.signal);
  // A network error before any response (seen 2026-11-08: five in 1.5s, then fine) is retried twice with a short backoff;
  // the body is buffered, so resending it is safe. An HTTP error response is passed through as is.
  let up;
  for (let attempt = 0; ; attempt++) {
    try {
      up = await fetch(upstream + req.url, { method: req.method, headers, body: ['GET', 'HEAD'].includes(req.method) ? undefined : body, signal: ac.signal });
      break;
    } catch (e) {
      const why = `${e.name}${e.cause?.code ? ` ${e.cause.code}` : ''}`;
      if (ac.signal.aborted || attempt >= 2) {
        log(`${req.method} ${req.url.split('?')[0]} -> upstream error ${why} (after ${attempt + 1} tries)`);
        if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain' });
        return res.end('ttadk-search-proxy: upstream unreachable');
      }
      log(`${req.method} ${req.url.split('?')[0]} -> upstream error ${why}, retrying`);
      await new Promise((r) => setTimeout(r, attempt ? 1500 : 500));
    }
  }
  log(`${req.method} ${req.url.split('?')[0]} -> ${up.status}${added ? ' (+web_search)' : ''}`);
  const out = {};
  up.headers.forEach((v, k) => { if (!['content-encoding', 'content-length', 'transfer-encoding', 'connection'].includes(k)) out[k] = v; });
  res.writeHead(up.status, out);
  if (up.status === 403 || up.status === 429) {
    // A short error body: read it whole, note a quota limit, pass it on unchanged.
    const text = await up.text().catch(() => '');
    noteQuota(text);
    return res.end(text);
  }
  try { if (up.body) for await (const c of up.body) res.write(c); } catch { /* client or upstream went away */ }
  res.end();
}

async function forwardModelhub(req, res, body, payload, signal) {
  // Estimate text and tools at three bytes per token (slightly high for code and
  // JSON); finish() replaces it with real usage. Inline images are reserved apart.
  let images = 0;
  const text = JSON.stringify(payload, (name, value) => {
    if (name !== 'image_url' || typeof value !== 'string') return value;
    images++;
    return '';
  });
  const input = Math.ceil(Buffer.byteLength(text) / 3) + images * 16384;
  const session = req.headers['session-id'] ?? req.headers['thread-id'] ?? req.headers.session_id;
  const worker = typeof session === 'string' ? createHash('sha256').update(session).digest('hex').slice(0, 16) : null;
  const deadline = Date.now() + MODELHUB_WAIT_MS;
  if (queued >= MODELHUB_LIMITS.pacedQpm) return denied(res, MODELHUB_WAIT_MS);
  for (;;) {
    if (signal.aborted) return;
    const seat = rate.reserve(input, worker);
    if (seat.oversized) return json(res, 413, { error: { message: 'ModelHub estimated request input exceeds the minute budget' } });
    if (!seat.row) {
      if (seat.wait > deadline - Date.now()) return denied(res, seat.wait);
      queued++;
      try { await delay(seat.wait, undefined, { signal }); }
      catch { return; }
      finally { queued--; }
      continue;
    }
    const up = await fetch(upstream + req.url, {
      method: 'POST', body, signal, redirect: 'error',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${modelhubAk}` },
    });
    const type = up.headers.get('content-type') ?? '';
    const isStream = up.ok && type.includes('text/event-stream');
    const response = isStream ? null : parseJson(await up.text());
    if (up.status === 429 || isLimit(response)) {
      const wait = rate.limited(up.headers.get('retry-after'));
      if (wait > deadline - Date.now()) return denied(res, wait);
      continue;
    }
    if (!up.ok || !isStream && (!response || response.error)) {
      if (up.status === 401 || up.status === 403) unavailable = 'ModelHub rejected the worker credential';
      return json(res, up.ok ? 502 : up.status, { error: { message: `ModelHub upstream request failed (HTTP ${up.status})` } });
    }
    if (!isStream) {
      rate.finish(seat.row, response.usage);
      res.writeHead(up.status, { 'content-type': 'application/json' });
      return res.end(JSON.stringify(response).replaceAll(modelhubAk, '[MASKED]'));
    }
    res.writeHead(up.status, { 'content-type': type });
    const decoder = new TextDecoder();
    let pending = '';
    for await (const chunk of up.body) {
      pending += decoder.decode(chunk, { stream: true });
      let split;
      while ((split = pending.indexOf('\n')) !== -1) {
        const line = pending.slice(0, split);
        pending = pending.slice(split + 1);
        const event = line.startsWith('data:') ? parseJson(line.slice(5)) : null;
        if (isLimit(event)) rate.limited(up.headers.get('retry-after'));
        if (event?.response?.usage) rate.finish(seat.row, event.response.usage);
        if (!res.write(line.replaceAll(modelhubAk, '[MASKED]') + '\n')) await once(res, 'drain', { signal });
      }
      if (pending.length > 32 * 1024 * 1024) throw Error('ModelHub response line exceeds buffering limit');
    }
    return res.end((pending + decoder.decode()).replaceAll(modelhubAk, '[MASKED]'));
  }
}
server.on('error', (e) => { process.stderr.write(`ttadk-search-proxy: ${e.message}\n`); process.exit(1); });
server.listen(port, '127.0.0.1', () => log(`listening on 127.0.0.1:${port} -> ${upstream}`));
