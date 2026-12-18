// Raw note text travels only through stdin or a note file, never argv.
import fs from 'node:fs';
import path from 'node:path';

// The installer archives a runnable rollback copy with its own shared masker.
const archived = new URL('./lib/nightly-audit.mjs', import.meta.url);
const { maskLogText } = await import(fs.existsSync(archived) ? archived : new URL('../lib/nightly-audit.mjs', import.meta.url));

const maxNoteBytes = 2 ** 20;
function readNote(file) {
  if (!fs.lstatSync(file).isFile()) throw Error('not a regular note');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const before = fs.fstatSync(fd);
    if (!before.isFile() || before.size > maxNoteBytes) throw Error('unsafe note size or type');
    const data = Buffer.alloc(before.size + 1);
    let bytes = 0;
    while (bytes < data.length) {
      const n = fs.readSync(fd, data, bytes, data.length - bytes, null);
      if (!n) break;
      bytes += n;
    }
    const after = fs.fstatSync(fd);
    if (bytes !== before.size || before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs)
      throw Error('note changed while reading');
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data.subarray(0, bytes));
  } finally { fs.closeSync(fd); }
}

function maskNote(raw) {
  // Keep physical lines aligned for the count-only audit, including blocks.
  return maskLogText(raw, { preserveLines: true }).text;
}

function auditNotes(directory) {
  if (!fs.lstatSync(directory).isDirectory()) throw Error('not a notes directory');
  let status = 0;
  for (const name of fs.readdirSync(directory).filter(name => name.endsWith('.md')).sort()) {
    try {
      const raw = readNote(path.join(directory, name));
      const masked = maskNote(raw).split('\n');
      const count = raw.split('\n').filter((line, i) => line !== masked[i]).length;
      if (count) {
        console.log(`${JSON.stringify(name)}\t${count}`);
        status ||= 1;
      }
    } catch {
      console.error(`note-mask: could not audit ${JSON.stringify(name)}`);
      status = 2;
    }
  }
  return status;
}

const args = process.argv.slice(2);
try {
  if (!args.length) process.stdout.write(maskLogText(fs.readFileSync(0, 'utf8')).text);
  else if (args[0] === '--show' && args.length === 3) {
    const [, file, label] = args;
    if (!fs.lstatSync(path.dirname(file)).isDirectory()) throw Error('not a notes directory');
    const text = maskNote(readNote(file));
    if (text) process.stdout.write(`\n── ${label} (${file}) — read before use ──\n${text}`);
  } else if (args[0] === '--audit' && args.length === 2) process.exitCode = auditNotes(args[1]);
  else {
    console.error('usage: note-mask.mjs --audit NOTES_DIR (0 clean, 1 findings, 2 incomplete)');
    process.exitCode = 2;
  }
} catch {
  console.error('note-mask: could not process note input');
  process.exitCode = 2;
}
