import fs from 'node:fs';
import { checkedLogStat, inspectLogMask } from './log-redaction.mjs';
import { transferFindings } from './devbox-transfer-check.mjs';

const paths = JSON.parse(fs.readFileSync(0, 'utf8'));
const held = paths.filter(file => {
  try {
    if (file.endsWith('.log') && inspectLogMask(file, checkedLogStat(file)).masked) return true;
    return transferFindings(fs.readFileSync(file, 'utf8'), { lineKeys: true }).length > 0;
  } catch {
    return true;
  }
});
process.stdout.write(JSON.stringify(held));
