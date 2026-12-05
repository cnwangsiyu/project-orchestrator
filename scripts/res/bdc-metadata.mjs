const fields = new Set(['ProductType', 'ProductVersion']);
const productType = /^(iPhone|iPad)\d{1,2},\d{1,2}$/;
const productVersion = /^\d{1,3}(?:\.\d{1,3}){1,3}$/;

export const isAppleProductType = (value, family) => {
  const match = typeof value === 'string' && productType.exec(value);
  return !!match && (!family || match[1] === family);
};

// Record only fixed shape labels, recognized keys/paths, line numbers and
// canonical Apple model identifiers. Never retain arbitrary reply text/keys.
export function parseBdcMetadata(output, field) {
  if (!fields.has(field)) throw Error('unsupported BDC metadata field');
  const text = output.toString(), lines = text.split(/\r?\n/);
  const evidence = { field, category: 'missing', lineCount: text ? lines.length : 0,
    shapes: [], keys: [], matches: [], matchCount: 0, invalidCount: 0 };
  const values = new Set(), shapes = new Set(), keys = new Set();
  let commandError = false, bounded = false;
  const add = (value, shape, line, path) => {
    shapes.add(shape); evidence.matchCount++;
    if (evidence.matches.length < 16) evidence.matches.push({ shape, line, path,
      valueKind: Array.isArray(value) ? 'array' : value === null ? 'null' : typeof value });
    if (typeof value === 'string') {
      value = value.trim();
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1).trim();
    }
    if (typeof value === 'string' && (field === 'ProductType' ? productType : productVersion).test(value)) values.add(value);
    else evidence.invalidCount++;
  };
  const visit = (value, line, path, depth) => {
    shapes.add('json');
    if (depth > 4) { bounded = true; return; }
    if (typeof value === 'string') {
      if ((field === 'ProductType' ? productType : productVersion).test(value.trim())) add(value, 'json', line, path);
      else scan(value, line, path, depth + 1, true);
      return;
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      add(value, 'json', line, path); return;
    }
    for (const key of ['code', 'data', 'ProductType', 'ProductVersion']) if (Object.hasOwn(value, key)) keys.add(key);
    if (Object.hasOwn(value, 'code') && value.code !== 0) commandError = true;
    if (Object.hasOwn(value, field)) add(value[field], 'json', line, [...path, field]);
    if (Object.hasOwn(value, 'data') && value.data !== null) visit(value.data, line, [...path, 'data'], depth + 1);
  };
  const scan = (source, firstLine, path, depth, embedded = false) => {
    if (depth > 4) { bounded = true; return; }
    if (!embedded) firstLine += source.match(/^\s*/)[0].split(/\r?\n/).length - 1;
    source = source.trim();
    if ((field === 'ProductType' ? productType : productVersion).test(source)) { add(source, 'scalar', firstLine, path); return; }
    try { visit(JSON.parse(source), firstLine, path, depth); return; } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
    const rows = source.split(/\r?\n/);
    const at = offset => embedded ? firstLine : firstLine + offset;
    if (rows.length > 512) { bounded = true; return; }
    // XML is a documented alternative to JSON for get-deviceinfo. Match only
    // the requested plist key/string pair, without resolving entities.
    const xml = new RegExp(`<key>\\s*${field}\\s*</key>\\s*<string>([^<>]*)</string>`, 'g');
    for (const match of source.matchAll(xml)) {
      keys.add(field);
      add(match[1], 'xml', at(source.slice(0, match.index).split(/\r?\n/).length - 1), [...path, field]);
    }
    const keyValue = new RegExp(`^\\s*["']?${field}["']?\\s*[:=]\\s*(.*?)\\s*$`);
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i].trim();
      if (/^[{\[]/.test(row)) {
        let parsed = false;
        for (let j = i; j < rows.length; j++) {
          if (!/[}\]]\s*$/.test(rows[j])) continue;
          let value;
          try { value = JSON.parse(rows.slice(i, j + 1).join('\n')); } catch { continue; }
          visit(value, at(i), path, depth); i = j; parsed = true; break;
        }
        if (parsed) continue;
      }
      const pair = keyValue.exec(row);
      if (pair) {
        keys.add(field);
        const value = pair[1].replace(/(["'])\s*,\s*$/, '$1');
        add(value, 'key-value', at(i), [...path, field]);
      } else {
        let scalar = row;
        try { const value = JSON.parse(row); if (typeof value === 'string') scalar = value; } catch { /* Plain scalar. */ }
        if ((field === 'ProductType' ? productType : productVersion).test(scalar)) add(scalar, 'scalar', at(i), path);
      }
    }
  };
  if (Buffer.byteLength(text) > 65536) bounded = true;
  else if (text.trim()) scan(text, 1, [], 0);
  evidence.shapes = [...shapes].sort(); evidence.keys = [...keys].sort();
  evidence.category = bounded ? 'bounded' : commandError ? 'command-error'
    : evidence.invalidCount ? 'invalid' : values.size > 1 ? 'ambiguous' : values.size === 1 ? 'matched' : 'missing';
  if (field === 'ProductType' && values.size) evidence.productTypes = [...values].sort().slice(0, 8);
  return { value: evidence.category === 'matched' ? [...values][0] : undefined, evidence };
}
