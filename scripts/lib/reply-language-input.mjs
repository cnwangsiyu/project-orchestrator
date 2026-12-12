const fields = new Set([
  'session_id', 'transcript_path', 'hook_event_name', 'stop_hook_active', 'last_assistant_message_id',
  'last_assistant_message', 'agent_id', 'cwd', 'session_title', 'session_name', 'title', 'name',
]);
const FIELD_LIMIT = 64 * 1024;

// Claude sends one JSON object. Project only the top-level fields we use, regardless of
// field order or the size of prompt/background-task data. An oversized reply is read from the transcript.
export async function readReplyLanguageInput(stream) {
  const input = {};
  let depth = 0, quoted = false, escaped = false, closed = false;
  let key, raw = '', overflow = false;
  stream.setEncoding('utf8');
  for await (const chunk of stream) {
    for (let i = 0; i < chunk.length; i++) {
      const c = chunk[i];
      if (!depth) {
        if (' \r\n\t'.includes(c)) continue;
        if (closed || c !== '{') throw Error('invalid hook input');
        depth = 1;
        continue;
      }
      if (!quoted && depth === 1 && key === undefined && c === ':') {
        key = !overflow && JSON.parse(raw);
        if (!overflow && typeof key !== 'string') throw Error('invalid hook input key');
        raw = '';
        overflow = false;
        continue;
      }
      if (!quoted && depth === 1 && (c === ',' || c === '}')) {
        if (fields.has(key)) {
          if (overflow) delete input[key];
          else input[key] = JSON.parse(raw);
        } else if (key === undefined && (c === ',' || raw)) {
          throw Error('invalid hook input field');
        }
        key = undefined;
        raw = '';
        overflow = false;
        if (c === '}') { depth = 0; closed = true; }
        continue;
      }
      if (!overflow && (key === undefined || fields.has(key)) && (raw || !' \r\n\t'.includes(c))) {
        if (raw.length === FIELD_LIMIT) { raw = ''; overflow = true; }
        else raw += c;
      }
      if (quoted) {
        if (escaped) escaped = false;
        else if (c === '\\') escaped = true;
        else if (c === '"') quoted = false;
      } else if (c === '"') quoted = true;
      else if (c === '[' || c === '{') depth++;
      else if (c === ']' || c === '}') depth--;
    }
  }
  if (!closed) throw Error('incomplete hook input');
  return input;
}
