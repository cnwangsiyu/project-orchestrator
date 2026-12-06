import { StringDecoder } from 'node:string_decoder';

export const HOOK_INPUT_BYTES = 1024 * 1024;

// Read only root string fields while streaming; nested objects and strings cannot supply a session ID.
export function rootStringFields() {
  const decoder = new StringDecoder('utf8'), fields = Object.create(null);
  let depth = 0, mode = 'key', key = '', quoted = false, escaped = false, capture = false, text = '', invalid = false;
  return { fields, invalid: () => invalid, feed(buffer) {
    for (const char of decoder.write(buffer)) {
      if (quoted) {
        if (capture && text.length < 1024) text += char;
        else if (capture) capture = false;
        if (escaped) { escaped = false; continue; }
        if (char === '\\') { escaped = true; continue; }
        if (char !== '"') continue;
        quoted = false;
        if (capture) {
          try {
            const value = JSON.parse(text);
            if (mode === 'key') { key = value; mode = 'colon'; }
            else {
              if (Object.hasOwn(fields, key)) invalid = true;
              fields[key] = value; mode = 'comma';
            }
          } catch { invalid = true; }
        } else if (depth === 1) mode = 'comma';
        continue;
      }
      if (char === '"') { quoted = true; escaped = false; capture = depth === 1 && ['key', 'value'].includes(mode); text = '"'; }
      else if (char === '{' || char === '[') depth++;
      else if (char === '}' || char === ']') { depth--; if (depth === 1) mode = 'comma'; }
      else if (depth === 1 && char === ':') mode = 'value';
      else if (depth === 1 && char === ',') mode = 'key';
    }
  } };
}

export async function readHookInput(stream, onSession) {
  const parser = rootStringFields(), chunks = [];
  let bytes = 0, observed = null;
  for await (const part of stream) {
    const buffer = Buffer.isBuffer(part) ? part : Buffer.from(part);
    // The prefix gets its activity heartbeat even when this chunk crosses the input cap.
    const prefix = buffer.subarray(0, Math.max(0, HOOK_INPUT_BYTES - bytes));
    for (let offset = 0; offset < prefix.length; offset += 4096) {
      parser.feed(prefix.subarray(offset, offset + 4096));
      const owner = parser.fields.session_id;
      if (typeof owner === 'string' && owner !== observed && !parser.invalid()) { observed = owner; await onSession(owner); }
    }
    bytes += buffer.length;
    if (bytes > HOOK_INPUT_BYTES) throw Error('large input');
    chunks.push(buffer);
  }
  if (parser.invalid()) throw Error('duplicate root fields');
  return JSON.parse(Buffer.concat(chunks, bytes).toString('utf8'));
}
