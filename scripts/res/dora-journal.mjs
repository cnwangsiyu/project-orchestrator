import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { need } from './dora-common.mjs';
import { writeNew } from './dora-lease-common.mjs';

export function snapshot(file) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    need(stat.isFile() && stat.uid === process.getuid() && !(stat.mode & 0o077) && stat.size <= 64 * 1024,
      'Dora quarantine evidence is not a bounded private file');
    return { dev: stat.dev, ino: stat.ino, text: fs.readFileSync(fd, 'utf8') };
  } finally { fs.closeSync(fd); }
}

export function assertSame(file, initial) {
  const current = snapshot(file);
  need(current.dev === initial.dev && current.ino === initial.ino && current.text === initial.text,
    'Dora quarantine evidence changed while the lock was held');
}

export function clearJournalMarker(file, initial) {
  assertSame(file, initial);
  fs.unlinkSync(file);
  need(!fs.lstatSync(file, { throwIfNoEntry: false }), 'Dora quarantine marker removal could not be verified');
}

export function replaceJournal(file, value, check) {
  const pending = file + '.' + randomUUID();
  try {
    writeNew(pending, JSON.stringify(value, null, 2) + '\n'); check(); fs.renameSync(pending, file);
    return snapshot(file);
  } finally { fs.rmSync(pending, { force: true }); }
}
