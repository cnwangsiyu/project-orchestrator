import fs from 'node:fs';
import { logTextNeedsMask } from './log-redaction.mjs';
import { transferFindings } from './devbox-transfer-check.mjs';

// The controller passes bounded batches of member bytes via stdin, never paths to extracted copies.
const members = JSON.parse(fs.readFileSync(0, 'utf8'));
const held = [];
for (const [index, { log, data }] of members.entries()) {
  try {
    const text = Buffer.from(data, 'base64').toString('utf8');
    if (log && logTextNeedsMask(text) || transferFindings(text, { lineKeys: true }).length) held.push(index);
  } catch {
    held.push(index);
  }
}
process.stdout.write(JSON.stringify(held));
