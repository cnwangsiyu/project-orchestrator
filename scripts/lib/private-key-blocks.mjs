import { StringDecoder } from 'node:string_decoder';

export const PRIVATE_KEY_PLACEHOLDER = '[MASKED PRIVATE KEY BLOCK]';
const marker = kind => new RegExp(`-----${kind}[ \\t]+((?:[A-Z0-9._-]+[ \\t]+)*PRIVATE[ \\t]+KEY(?:[ \\t]+BLOCK)?)-----`, 'gi');
const label = value => value.replace(/[ \t]+/g, ' ').toUpperCase();

// Marker matching deliberately ignores indentation, quotes and escaped newlines.
// The bytes between markers never leave this matcher. Missing END means EOF.
export function maskPrivateKeyBlocks(text, { preserveLines = false } = {}) {
  const begin = marker('BEGIN'), end = marker('END'), parts = [];
  let offset = 0, masked = 0;
  for (let match; (match = begin.exec(text));) {
    end.lastIndex = begin.lastIndex;
    let close;
    while ((close = end.exec(text)) && label(close[1]) !== label(match[1])) {}
    const stop = close ? end.lastIndex : text.length;
    parts.push(text.slice(offset, match.index), PRIVATE_KEY_PLACEHOLDER);
    if (preserveLines) parts.push(text.slice(match.index, stop).replace(/[^\r\n]+/g, ''));
    offset = stop; begin.lastIndex = stop; masked++;
    if (!close) break;
  }
  parts.push(text.slice(offset));
  return { text: parts.join(''), masked };
}

// Cheap pass for capped logs: fixed BEGIN/END prefixes delimit candidates. The
// existing marker grammar runs on at most 1 KiB, never on a compiler command line.
export function fixedMarkerStream(write) {
  const decoder = new StringDecoder('utf8');
  const limit = 1024;
  const prefixes = [/-----BEGIN/gi, /-----END/gi];
  const markers = ['BEGIN', 'END'].map(kind => new RegExp(marker(kind).source, 'iy'));
  let pending = '', activeLabel = '', masked = 0;
  function consume(chunk, final) {
    const text = pending + chunk;
    pending = '';
    let offset = 0;
    while (offset < text.length) {
      const index = Number(Boolean(activeLabel)), prefix = prefixes[index], complete = markers[index];
      prefix.lastIndex = offset;
      const next = prefix.exec(text);
      if (!next) {
        const end = final ? text.length : Math.max(offset, text.length - 9);
        if (!activeLabel) write(text.slice(offset, end));
        pending = text.slice(end);
        return;
      }
      if (!activeLabel) write(text.slice(offset, next.index));
      const candidate = text.slice(next.index, next.index + limit);
      complete.lastIndex = 0;
      const match = complete.exec(candidate);
      if (!match && !final && candidate.length < limit) {
        pending = text.slice(next.index);
        return;
      }
      if (match) {
        if (!activeLabel) {
          activeLabel = label(match[1]);
          write(PRIVATE_KEY_PLACEHOLDER);
          masked++;
        } else if (label(match[1]) === activeLabel) activeLabel = '';
        offset = next.index + match[0].length;
      } else {
        if (!activeLabel) write(text[next.index]);
        offset = next.index + 1;
      }
    }
  }
  return {
    push(chunk) { consume(typeof chunk === 'string' ? chunk : decoder.write(chunk), false); },
    end() { consume(decoder.end(), true); },
    get masked() { return masked; },
  };
}

// Buffer physical lines so BEGIN/END markers split at any byte boundary cannot
// escape. Once BEGIN is seen, suppress all body lines until END or stream end.
export function privateKeyBlockStream(write, { initialActive = false, initialLabel = null } = {}) {
  const decoder = new StringDecoder('utf8');
  let pending = '', active = initialActive, activeLabel = initialLabel, masked = 0;
  const consume = line => {
    let offset = 0;
    while (offset < line.length) {
      if (active) {
        const end = marker('END'); end.lastIndex = offset;
        let close;
        while ((close = end.exec(line)) && activeLabel && label(close[1]) !== activeLabel) {}
        if (!close) return;
        active = false; offset = end.lastIndex;
      } else {
        const begin = marker('BEGIN'); begin.lastIndex = offset;
        const open = begin.exec(line);
        if (!open) { write(line.slice(offset)); return; }
        write(line.slice(offset, open.index) + PRIVATE_KEY_PLACEHOLDER);
        masked++; active = true; activeLabel = label(open[1]); offset = begin.lastIndex;
      }
    }
  };
  return {
    push(chunk) {
      pending += typeof chunk === 'string' ? chunk : decoder.write(chunk);
      let newline;
      while ((newline = pending.indexOf('\n')) >= 0) {
        consume(pending.slice(0, newline + 1)); pending = pending.slice(newline + 1);
      }
    },
    end() { pending += decoder.end(); if (pending) consume(pending); pending = ''; },
    get masked() { return masked; },
    get active() { return active; },
  };
}
