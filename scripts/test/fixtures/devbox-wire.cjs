// Reads a command built by remoteCommand() in devbox-run.mjs, for every fake ssh. The runner sends a short command
// as plain text and packs a long one, so any operation can change its form when a few lines are added to it.
const { deflateSync, inflateSync } = require('node:zlib');

// { op, script, encoded, data }: the operation, its Python source, and its data as sent and as parsed.
function readWire(command) {
  const op = /^# devbox-run:([\w-]+)/.exec(command)?.[1], python = 'python3 -c ';
  const payload = /'([A-Za-z0-9+/=]+)'$/.exec(command);
  if (!op || !payload) throw Error('not a devbox-run command');
  const start = command.indexOf(python) + python.length, end = payload.index - 1;
  let script = command.slice(start + 1, end - 1).replaceAll("'\\''", "'"), encoded = payload[1];
  const raw = Buffer.from(encoded, 'base64');
  const packed = raw[0] === 0x78; // A zlib header; plain data starts with "{".
  if (packed) [script, encoded] = JSON.parse(inflateSync(raw));
  // The same command in the same form with another script. Editing the command text does nothing to a packed one.
  const rewrite = edit => {
    const next = edit(script);
    return packed ? command.slice(0, payload.index) + "'" + deflateSync(JSON.stringify([next, encoded])).toString('base64') + "'"
      : command.slice(0, start) + "'" + next.replaceAll("'", "'\\''") + "'" + command.slice(end);
  };
  return { op, script, encoded, data: JSON.parse(Buffer.from(encoded, 'base64')), rewrite };
}
module.exports = readWire;
