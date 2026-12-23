import fs from 'node:fs';
import { performance } from 'node:perf_hooks';
import { isMainThread, parentPort, Worker } from 'node:worker_threads';
import { logTextNeedsMask } from './log-redaction.mjs';
import { transferFindings } from './devbox-transfer-check.mjs';

if (!isMainThread) {
  parentPort.on('message', ({ log, data }) => {
    try {
      const text = Buffer.from(data, 'base64').toString('utf8');
      parentPort.postMessage(Boolean((log && logTextNeedsMask(text)) || transferFindings(text, { lineKeys: true }).length));
    } catch {
      parentPort.postMessage(true);
    }
  });
} else {
  // The controller passes bounded batches of member bytes via stdin, never paths to extracted copies.
  // Scanner work must not stall a batch. A timed-out member stays local; siblings get a fresh worker.
  const members = JSON.parse(fs.readFileSync(0, 'utf8'));
  const deadline = performance.now() + 30_000;
  const held = [];
  let worker;
  try {
    for (const [index, member] of members.entries()) {
      const remaining = deadline - performance.now();
      if (remaining <= 0) { held.push(index); continue; }
      worker ??= new Worker(new URL(import.meta.url));
      const result = await scan(worker, member, Math.min(3_000, remaining));
      if (result !== false) held.push(index);
      if (result === null) {
        await worker.terminate();
        worker = undefined;
      }
    }
  } finally {
    await worker?.terminate();
  }
  process.stdout.write(JSON.stringify(held));
}

function scan(worker, member, ms) {
  return new Promise(resolve => {
    const finish = result => {
      clearTimeout(timer);
      worker.off('message', finish);
      worker.off('error', failed);
      worker.off('exit', failed);
      resolve(result);
    };
    const failed = () => finish(null);
    const timer = setTimeout(failed, ms);
    worker.once('message', finish);
    worker.once('error', failed);
    worker.once('exit', failed);
    worker.postMessage(member);
  });
}
