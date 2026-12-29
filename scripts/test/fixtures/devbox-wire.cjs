// Reads a command built by remoteCommand() in devbox-run.mjs, for every fake ssh. The runner sends a short command
// as plain text and packs a long one, so any operation can change its form when a few lines are added to it.
const { inflateSync } = require('node:zlib');

// { op, script, encoded, data }: the operation, its Python source, and its data as sent and as parsed.
module.exports = command => {
  const op = /^# devbox-run:([\w-]+)/.exec(command)?.[1], python = 'python3 -c ';
  const payload = /'([A-Za-z0-9+/=]+)'$/.exec(command);
  if (!op || !payload) throw Error('not a devbox-run command');
  let script = command.slice(command.indexOf(python) + python.length + 1, payload.index - 2).replaceAll("'\\''", "'"), encoded = payload[1];
  const raw = Buffer.from(encoded, 'base64');
  if (raw[0] === 0x78) [script, encoded] = JSON.parse(inflateSync(raw)); // A zlib header; plain data starts with "{".
  return { op, script, encoded, data: JSON.parse(Buffer.from(encoded, 'base64')) };
};
