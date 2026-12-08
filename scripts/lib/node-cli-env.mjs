import fs from 'node:fs';
import path from 'node:path';

export const NODE_CLI_BIN_DIR = path.dirname(process.execPath);
export const SYSTEM_CLI_PATH = '/usr/bin:/bin:/usr/sbin:/sbin';
export function nodeCliEnv(env = process.env) {
  const entries = (env.PATH || SYSTEM_CLI_PATH).split(path.delimiter).filter(part => part && part !== NODE_CLI_BIN_DIR);
  return { ...env, PATH: [NODE_CLI_BIN_DIR, ...entries].join(path.delimiter) };
}

// Preserve the caller's CLI selection before changing how that executable's shebang finds Node.
export function nodeCliCommand(command, env = process.env, cwd = process.cwd()) {
  if (typeof command !== 'string' || command.includes(path.sep)) return command;
  for (const dir of (env.PATH || '').split(path.delimiter).filter(Boolean)) {
    const file = path.resolve(cwd, dir, command);
    try {
      fs.accessSync(file, fs.constants.X_OK);
      if (fs.statSync(file).isFile()) return file;
    } catch {}
  }
  return command; // The Node-prefixed PATH may expose an otherwise unlisted installation.
}
