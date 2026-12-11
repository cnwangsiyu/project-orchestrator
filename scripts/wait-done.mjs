#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Watch the parent directory so atomic renames and late file creation both wake us.
export function waitDone(file, { timeoutMs = 3600000, signal } = {}) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw Error('timeout must be positive');
  file = path.resolve(file);
  return new Promise((resolve, reject) => {
    let watcher, timer, settled = false;
    const finish = (error, code) => {
      if (settled) return;
      settled = true;
      watcher?.close(); clearTimeout(timer); signal?.removeEventListener('abort', abort);
      error ? reject(error) : resolve(code);
    };
    const abort = () => finish(Object.assign(Error('completion wait cancelled'), { exitCode: 130 }));
    const check = () => {
      let fd;
      try {
        fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
        const stat = fs.fstatSync(fd);
        if (!stat.isFile() || stat.size > 32) throw Error('exit file must be a small regular file');
        const text = fs.readFileSync(fd, 'utf8').trim();
        // Empty files can occur before the wrapper publishes its result.
        if (!text) return;
        if (!/^\d{1,3}$/.test(text) || Number(text) > 255) throw Error('invalid exit code');
        finish(null, Number(text));
      } catch (error) { if (error.code !== 'ENOENT') finish(error); }
      finally { if (fd !== undefined) fs.closeSync(fd); }
    };
    if (signal?.aborted) { abort(); return; }
    signal?.addEventListener('abort', abort, { once: true });
    try {
      watcher = fs.watch(path.dirname(file), (_, name) => {
        if (!name || String(name) === path.basename(file)) check();
      });
      watcher.on('error', error => finish(error));
      timer = setTimeout(() => finish(Object.assign(Error('completion wait timed out'), { exitCode: 124 })), timeoutMs);
      check();
    } catch (error) { finish(error); }
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === '--help') {
    console.log('usage: wait-done.mjs <exit-file> [--timeout SECONDS]');
  } else {
    const abort = new AbortController();
    const stop = () => abort.abort();
    process.on('SIGINT', stop); process.on('SIGTERM', stop);
    try {
      if (![1, 3].includes(args.length) || args[0].startsWith('--')
        || args.length === 3 && (args[1] !== '--timeout' || !Number.isFinite(Number(args[2])) || Number(args[2]) <= 0))
        throw Error('usage: wait-done.mjs <exit-file> [--timeout SECONDS]');
      const code = await waitDone(args[0], { timeoutMs: Number(args[2] ?? 3600) * 1000, signal: abort.signal });
      console.log(`completed: exit=${code}`); process.exitCode = code;
    } catch (error) { console.error(error.message); process.exitCode = error.exitCode ?? 2; }
    finally { process.off('SIGINT', stop); process.off('SIGTERM', stop); }
  }
}
