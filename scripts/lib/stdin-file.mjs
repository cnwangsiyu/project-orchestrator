import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Give a child its whole input as a file. Node's `input` option uses a socket pair,
// and macOS can miss the wake-up for its end: the child then waits in read() with
// everything received, and spawnSync waits for the child, both without a limit.
// The file is private and already unlinked when `run` gets its descriptor.
export function withStdinFile(input, run) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kit-stdin-'));
  let fd;
  try {
    const file = path.join(directory, 'input');
    fs.writeFileSync(file, input, { mode: 0o600, flag: 'wx' });
    fd = fs.openSync(file, 'r');
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
  try { return run(fd); } finally { fs.closeSync(fd); }
}
