import fs from 'node:fs';
import { configContentFindings, transferFindings } from './devbox-transfer-check.mjs';

// Length-framed requests never print payloads or findings. The caller bounds
// each request and retains the source on any timeout or screening error.
const decoder = new TextDecoder('utf-8', { fatal: true });
let pending = Buffer.alloc(0);
let request;
for await (const chunk of fs.createReadStream(null, { fd: 0 })) {
  pending = Buffer.concat([pending, chunk]);
  for (;;) {
    if (!request) {
      const end = pending.indexOf(10);
      if (end < 0) {
        if (pending.length > 8192) process.exit(2);
        break;
      }
      request = JSON.parse(pending.subarray(0, end));
      pending = pending.subarray(end + 1);
      if (!Number.isInteger(request.size) || request.size < 0 || request.size > 2 ** 20 || typeof request.name !== 'string') process.exit(2);
    }
    if (pending.length < request.size) break;
    const body = pending.subarray(0, request.size);
    pending = pending.subarray(request.size);
    let text;
    try { text = decoder.decode(body); } catch { /* Caller also checks opaque bytes. */ }
    const hit = text !== undefined && (transferFindings(text, { lineKeys: true }).length || configContentFindings(request.name, body).length);
    fs.writeSync(1, hit ? 'hold\n' : 'ok\n');
    request = undefined;
  }
}
if (request || pending.length) process.exit(2);
