// Read command positions, not shell output. Never expand or execute input. Unsupported
// grammar is inconclusive: in particular a function definition is not an invocation.
export function shellList(source, depth = 0) {
  if (typeof source !== 'string' || source.length > 262144 || depth > 16) throw Error('shell limit');
  let i = 0;
  function list(n, nested) {
    if (n > 16) throw Error('shell depth');
    const out = [], docs = [];
    let words = [], group, redirect;
    const finish = op => {
      if (redirect) throw Error('incomplete redirection');
      if (words.length || group) out.push({ words, group, op });
      words = []; group = null;
    };
    while (i < source.length) {
      const c = source[i];
      if (c === '\n') {
        finish(';'); i++;
        for (const { value, tabs } of docs.splice(0)) {
          let found = false;
          while (i < source.length) {
            const end = source.indexOf('\n', i), line = source.slice(i, end < 0 ? undefined : end);
            i = end < 0 ? source.length : end + 1;
            if ((tabs ? line.replace(/^\t+/, '') : line) === value) { found = true; break; }
          }
          if (!found) throw Error('unterminated heredoc');
        }
        continue;
      }
      if (/\s/.test(c)) { i++; continue; }
      if (c === '#') { const end = source.indexOf('\n', i); i = end < 0 ? source.length : end; continue; }
      if (c === ')') {
        if (!nested || docs.length) throw Error('unsupported closing parenthesis');
        finish(';'); i++; return out;
      }
      if (c === '(') {
        if (group || words.length || redirect) throw Error('unsupported shell grouping');
        i++; group = list(n + 1, true); continue;
      }
      const op = source.slice(i, i + 3).match(/^(?:&>>|&>|<<<|<<-|<<|>>|>&|<&|<>|>\||[<>]|&&|\|\||\|&|[;&|])/u)?.[0];
      if (op) {
        i += op.length;
        if (op.includes('<') || op.includes('>')) { redirect = op; continue; }
        finish(op); continue;
      }
      let value = '', quote = '', glob = false, dynamic = false, quoted = false;
      const subs = [];
      while (i < source.length) {
        const ch = source[i];
        if (!quote && /[\s;&|<>()]/.test(ch)) break;
        if (ch === quote) { quote = ''; i++; continue; }
        if (!quote && (ch === "'" || ch === '"')) { quote = ch; quoted = true; i++; continue; }
        if (quote !== "'" && ch === '\\') {
          const next = source[++i]; if (!next) throw Error('trailing escape');
          if (quote && !/["$`\\\n]/.test(next)) value += '\\';
          if (next !== '\n') value += next;
          i++; continue;
        }
        if (quote !== "'" && ch === '`') throw Error('unsupported backticks');
        if (quote !== "'" && source.startsWith('$(', i)) {
          i += 2; subs.push(list(n + 1, true)); value += '\0'; dynamic = true; continue;
        }
        if (quote !== "'" && ch === '$') dynamic = true;
        if (!quote && /[*?\[]/.test(ch)) glob = true;
        value += ch; i++;
      }
      if (quote) throw Error('unterminated quote');
      if (redirect) {
        if (redirect === '<<' || redirect === '<<-') docs.push({ value, tabs: redirect === '<<-' });
        redirect = null;
      } else if (!(/^\d+$/.test(value) && /[<>]/.test(source[i] || ' '))) {
        words.push({ value, glob, dynamic, quoted, subs });
      }
    }
    if (nested || docs.length) throw Error('incomplete shell');
    finish(';'); return out;
  }
  return list(depth, false);
}
