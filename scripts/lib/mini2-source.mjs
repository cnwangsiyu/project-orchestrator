// mini2 has an unencrypted disk. Only explicitly listed source files can cross.
import fs from 'node:fs';
import { isIP } from 'node:net';
import path from 'node:path';
import { configContentFindings, readBatch } from './devbox-transfer-check.mjs';

const sourceExtension = /\.(?:[cm]?[jt]sx?|swift|m{1,2}|[ch](?:pp|xx)?|cc|hh|py|rb|go|rs|java|kts?|sh|bash|zsh|php|cs|scala|vue|svelte)$/i;
const isSourcePath = name => sourceExtension.test(path.posix.basename(name));

const sensitiveSubstring = /credential|cookie|secret|password|passwd|signing|keystore|keychain/i;
const sensitiveWord = /^(?:session|sso|o?auth|tokens?|keys?)$/i;
const sessionWord = /^session$/i;
const libraryExtension = /\.(?:a|lib|dylib|so|dll|library)(?:\.backup)?$/i;
const compoundSuffix = /(?:(?:api|access|auth|refresh|bearer|session|private)(?:token|key)s?|token|sessionid)$/i;
const sshIdentityName = /^id_(?:rsa|ed25519|ecdsa|dsa)/i;

function hasSensitiveSuffix(filename) {
  return !sourceExtension.test(filename) && compoundSuffix.test(path.posix.parse(filename).name);
}

function nameWords(name) {
  return name.replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, '$1 $2')
    .replace(/([\p{Ll}\p{Lt}])(\p{Lu})/gu, '$1 $2')
    .split(/[^\p{L}]+/u);
}

function sensitiveName(name) {
  return sensitiveSubstring.test(name) || nameWords(name).some(word => sensitiveWord.test(word));
}

function snapshotBinarySensitiveName(name) {
  const parts = name.split('/');
  const filename = parts.pop();
  if (parts.some(sensitiveName)) return true;
  if (!libraryExtension.test(filename)) return sensitiveName(filename);
  // Library names can contain identifiers such as VideoSession. Standalone
  // words, all other sensitive markers and parent directories keep their checks.
  return sensitiveSubstring.test(filename)
    || filename.split(/[^\p{L}]+/u).some(word => sessionWord.test(word))
    || nameWords(filename).some(word => !sessionWord.test(word) && sensitiveWord.test(word));
}
// Text formats that may sit under a sensitive name only after the content scan (which covers cookie jars and session/token values).
const privateKeyName = /private.*key/i;
const localConfigurationExtension = /\.local\.(?:plist|json|xcconfig|ya?ml|toml|ini)$/i;
const signingExtension = /\.(?:pem|p12|pfx|jks|key|keystore|mobileprovision|provisionprofile|p8|cer|der|keychain.*)$/i;
const scannedTextExtension = /\.(?:md|json)$/i;
const privateKeyBlock = /-----BEGIN [A-Z ]*PRIVATE KEY-----/;

function sessionStoreJson(filename) {
  return /\.json$/i.test(filename) && /\bsession store\b/i.test(nameWords(filename).join(' '));
}

function invalidSourcePathSyntax(name) {
  return typeof name !== 'string' || !name || /[\x00-\x1f\x7f\\]/.test(name) || /^(?:\/|[a-z]:)/i.test(name);
}

const browserStoreFilename = /^(?:Login Data|Cookies|Web Data)$/i;

export function sourcePathNameFinding(name) {
  if (invalidSourcePathSyntax(name)) return 'invalid path syntax';
  const filename = path.posix.basename(name);
  if (/cookie/i.test(filename) || /^(?:\.git-credentials|credentials|\.pgpass)$/i.test(filename)) return 'cookie or credential filename';
  if (privateKeyName.test(filename) && !sourceExtension.test(filename)) return 'private key filename';
  if (browserStoreFilename.test(filename)) return 'browser profile filename';
  if (sessionStoreJson(filename)) return 'session store JSON';
  // A sensitive word anywhere in the path (directory or file name) is allowed only for source-code files and
  // .md/.json text, all content-scanned. Other data/config under such names, HAR files and anything inside an
  // `auth`/`.auth` directory (Playwright storage state) never cross.
  if (name.split('/').some(sensitiveName) && !sourceExtension.test(filename)
      && !(scannedTextExtension.test(filename) && !/\.har\.json$/i.test(filename) && !name.split('/').some(part => /^\.?auth$/i.test(part)))) return 'sensitive name requires source or approved text format';
  const parts = name.split('/');
  if (parts.some(part => !part || part === '.' || part === '..')) return 'invalid path component';
  if (parts.some(part => /^(?:\.env.*|\.netrc|\.pypirc|\.ssh|\.aws|\.kube|\.docker|\.git|\.gnupg)$/i.test(part)
      || sshIdentityName.test(part))) return 'reserved path component';
  if (hasSensitiveSuffix(filename)) return 'sensitive filename suffix';
  if (parts.some(part => localConfigurationExtension.test(part))) return 'local configuration extension';
  if (parts.some(part => signingExtension.test(part))) return 'key or signing extension';
}

const cookieSourceExtension = /\.(?:h|m|mm|swift|c|cc|cpp|js|ts|java|kt)$/i;
const restrictedSnapshotParent = /^(?:\.env(?:\..*)?|\.?auth|\.gnupg|\.netrc|\.npmrc|Session Storage|Local Storage|IndexedDB|Cookies|Login Data)$/i;

export function snapshotNameFinding(name, kind) {
  if (invalidSourcePathSyntax(name)) return 'invalid path syntax';
  if (/[\p{Cc}]/u.test(name) || Buffer.from(name).toString('utf8') !== name) return 'invalid path encoding';
  const parts = name.split('/');
  if (parts.some(part => !part || part === '.' || part === '..')) return 'invalid path component';
  if (parts.some(part => /^\.git$/i.test(part))) return 'Git metadata path';
  if (kind === 'directory') return;

  const filename = parts.pop();
  if (parts.some(part => /^\.(?:ssh|aws|kube|docker)$/i.test(part))) return 'restricted configuration directory';
  // Directory entries and ordinary short-word parents can cross, but data under a credential store cannot.
  if (!sourceExtension.test(filename)
      && parts.some(part => sensitiveSubstring.test(part) || restrictedSnapshotParent.test(part))) {
    return 'restricted configuration directory';
  }
  if (/^(?:\.env.*|\.?netrc|_netrc|\.pypirc|\.npmrc|\.yarnrc.*|\.gitconfig|\.git-credentials|\.gitcookies|\.?credentials(?:\..+)?|\.pgpass|\.ssh|\.aws|\.kube|\.docker)$/i.test(filename)
      || sshIdentityName.test(filename)) return 'reserved configuration filename';
  if (browserStoreFilename.test(filename)) return 'browser profile filename';
  if (signingExtension.test(filename)) return 'key or signing extension';
  if (localConfigurationExtension.test(filename)) return 'local configuration extension';
  if (/cookie/i.test(filename) && !cookieSourceExtension.test(filename)) return 'cookie filename';
  if (privateKeyName.test(filename) && !sourceExtension.test(filename)) return 'private key filename';
  if (sessionStoreJson(filename)) return 'session store JSON';
  if (hasSensitiveSuffix(filename)) return 'sensitive filename suffix';

  // Keep the stricter name rule for links. Regular files still undergo the full scan.
  const sensitive = kind === 'file'
    ? sensitiveSubstring.test(filename) || filename.split(/[^\p{L}]+/u).some(word => sensitiveWord.test(word))
    : sensitiveName(filename);
  if (sensitive && !sourceExtension.test(filename)
      && !(scannedTextExtension.test(filename) && !/\.har\.json$/i.test(filename))) {
    return 'sensitive name requires source or approved text format';
  }
}

export function safeSourcePath(name) {
  return sourcePathNameFinding(name) === undefined;
}

// Obvious placeholders (example configs, docs, fixtures) and file paths are not secrets.
const notPlaceholder = '(?!/|\\$|<|\\{|(?:replace|change|example|your|dummy|placeholder|fake|fixture|test|sample|redacted|xxx|password|secret)[^\\s]*)';
const urlScheme = '[a-z][a-z0-9+.-]*://';
const urlCredentials = new RegExp(urlScheme + '[^/\\s:@$]+:' + notPlaceholder + '[^/\\s@${}]{6,}@', 'i');
const hostEnd = String.raw`(?=$|[^\x21-\x7e]|[:/?#"'<>)}\],;])`;
const hostLabel = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
const dnsHost = `(?=[a-z0-9.-]{1,253}\\.?${hostEnd})${hostLabel}(?:\\.${hostLabel})*\\.?`;
const binaryUrlCredentials = new RegExp(urlScheme
  + String.raw`(?:(?![/:@$])[\x21-\x7e])+:` + notPlaceholder
  + String.raw`(?:(?![/@{}$])[\x21-\x7e]){6,}@`
  + `(?<host>\\[[0-9a-f:.]+\\]|${dnsHost})${hostEnd}`, 'i');
// An npm credential value that is exactly one environment or CI variable reference is not a secret. The reference may
// be quoted, and only quotes, blanks, shell separators or a line continuation may follow it on the line. The
// continuation needs a blank before it: `$NAME\` would join the next line to the value.
const variableReference = String.raw`(?:\$[a-z_]\w*|\$\{[a-z_]\w*\}|\$\{\{[ \t]*(?:secrets|vars|env)\.[a-z_]\w*[ \t]*\}\})`;
const notVariableReference = String.raw`(?![ \t]*["']?${variableReference}["' \t;&|]*(?:(?<=[ \t])\\)?[ \t]*$)`;
// High-confidence secret formats: applied to every uploaded blob.
const contentRules = [
  ['private-key-block', privateKeyBlock],
  // Narrow npm form for every blob; the wide form (quoted keys, ':' separators, bare _password) is a data rule so
  // source code such as SwiftUI `_password = State(...)` still crosses (round-2 review SHOULD 1).
  ['npm-credential', new RegExp(String.raw`^[ \t]*(?:_auth(?:Token)?|\/\/[^\r\n]*?:(?:_auth(?:Token)?|_password))[ \t]*=`
    + notVariableReference, 'im')],
  ['aws-access-key-id', /(?<![A-Za-z0-9])AKIA[0-9A-Z]{16}(?![A-Za-z0-9])/],
  ['slack-token', /xox[baprs]-/],
  ['github-token', /gh[pousr]_[A-Za-z0-9]{30,}/],
  ['jwt', /eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/],
  ['bearer-authorization', /Authorization:\s*Bearer\s+[A-Za-z0-9._~+/-]{16,}/i],
  ['url-credentials', urlCredentials],
];
// Only unquoted member references and calls are treated as expressions, not quoted or partially matching values.
const sessionCall = '[A-Za-z_$][\\w$]*[ \\t]*\\(';
const sessionExpression = '(?:[A-Za-z_$][\\w$]*(?:\\.[A-Za-z_$][\\w$]*)+(?![\\w$._~+/=-])|' + sessionCall + ')';
// Generic heuristics also apply to snapshot source files and UTF-16 text. Only
// source files can use the expression exemption; data and docs are always strict.
const sessionAssignment = (spacing, separator = '[:=]') => '(?<![A-Za-z0-9_$])"?(?:token|session(?:[_-]?id)?|sid|cookie)"?'
  + spacing + separator + spacing;
const sessionValue = '[\'"]?' + notPlaceholder + '[A-Za-z0-9._~+/=-]{20,}';
const uuidSession = new RegExp('^' + sessionAssignment('\\s*')
  + '([\'"]?)[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$', 'i');
const cFamilyExtension = /\.(?:m{1,2}|[ch](?:pp|xx)?|cc|hh)$/i;
// Consume literals alongside comments so a comment marker inside a string
// cannot make an assignment eligible for the UUID exception.
const cTokens = /(?<comment>\/\/(?:\\\r?\n|[^\r\n])*|\/\*[\s\S]*?\*\/)|R"(?<rawDelimiter>[^\s()\\]{0,16})\([\s\S]*?\)\k<rawDelimiter>"|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'/g;

function cFamilySessionMatcher(text, decodedBinary) {
  const tokens = text.matchAll(cTokens);
  let token;
  const codeExpression = decodedBinary ? null : new RegExp(`${cIdentifierAssignment}|${cppRangeBinding}`, 'iy');
  return match => {
    token ??= tokens.next().value;
    while (token && token.index + token[0].length <= match.index) {
      token = tokens.next().value;
    }
    if (!token || token.index > match.index) {
      if (!codeExpression) return false;
      codeExpression.lastIndex = match.index;
      return codeExpression.test(text);
    }
    if (!token.groups.comment) return false;
    const uuid = uuidSession.exec(match[0]);
    if (!uuid) return false;
    const end = match.index + match[0].length;
    const next = text[end] ?? '';
    if (uuid[1] ? next !== uuid[1] : next && !/[\s;,\])}'"*]/.test(next)) return false;
    return end <= token.index + token[0].length;
  };
}
// Objective-C dictionary values can be zero-argument message sends. Recognize
// only a complete unquoted send in Objective-C source, before the optional quote.
const objcMessage = String.raw`\[[A-Za-z_]\w*[ \t]+[A-Za-z_]\w*\](?=[ \t]*(?:[,;}\]\r\n]|$))`;
// Preserve the existing typed-declaration exception in the shared C++ rule.
const cppMemberReference = String.raw`(?!(?<=(?:^|\n)[ \t]*const[ \t]+auto[ \t]+)session[ \t]*=[ \t]*[a-z][A-Za-z0-9]*_[ \t]*;(?=[ \t]*(?:\r?\n|$)))`;
const cIdentifier = '[A-Za-z_][A-Za-z0-9_]*';
const cIdentifierEnd = String.raw`[\s);,\]]`;
// Check the full identifier and postfix operator before exempting the assignment.
const cIdentifierAssignment = sessionAssignment('[ \\t]*', '=') + cIdentifier
  + String.raw`(?:(?:\+\+|--)(?=$|${cIdentifierEnd})|(?=${cIdentifierEnd}))`;
const cppRangeBinding = String.raw`(?<=\bfor\s*\(\s*(?:const\s+)?auto\b\s*(?:&&?\s*)?)${cIdentifier}\s*:\s*${cIdentifier}\s*\)`;
const structuredCredential = spacing => '"?(?:password|passwd|secret|api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret)"?'
  + spacing + ':' + spacing;
const dataRules = (source, language, binary = false) => {
  const spacing = binary ? ' *' : '\\s*';
  // In binary data a label must be standalone. Method selectors can contain
  // a label as part of a larger identifier followed by more selector pieces.
  const keyBoundary = binary ? '(?<![A-Za-z0-9_$])' : '';
  const structuredValue = binary ? String.raw`[\x21\x23-\x7e]{12,}` : '[^\\s"]{12,}';
  return [
    ['npm-credential-config', new RegExp(String.raw`^[ \t]*(?:export[ \t]+)?(?:[^\s=]*:)?["']?_(?:auth(?:token)?|password)["']?[ \t]*[:=]`
      + notVariableReference + String.raw`[ \t]*\S`, 'im')],
    ['credential-assignment', new RegExp('(?:password|passwd|secret|api[_-]?key|access[_-]?token)\\s*[:=]\\s*[\'"]' + notPlaceholder + '[^\'"\\s]{12,}[\'"]', 'i')],
    ['structured-credential', new RegExp(keyBoundary + structuredCredential(spacing)
      + (language === 'objc' ? '(?!' + objcMessage + ')' : '') + '"?' + notPlaceholder + structuredValue, 'i')],
    ['env-secret-assignment', new RegExp('(?:^|[\\s;])(?:export\\s+)?[A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|ACCESS_KEY|PRIVATE_KEY)(?!_FILE|_PATH)[A-Z0-9_]*\\s*=\\s*' + notPlaceholder + '[^\\s\'"$]{12,}', 'm')],
    ['curl-user-credentials', /\bcurl\b[^\n]*\s-u\s*[^\s:]+:[^\s]{6,}/],
    ['cookie-jar-json', /"cookies"\s*:\s*\[/],
    // Calls in data are refused even when the identifier is shorter than the opaque value minimum.
    ['session-token-value', new RegExp((language === 'cpp' ? cppMemberReference : '') + sessionAssignment(spacing) + (source
      ? `(?!${sessionExpression})${sessionValue}` : `(?:${sessionValue}|${sessionCall})`), 'i')],
    ['bearer-value', /\bBearer\s+[A-Za-z0-9._~+/-]{20,}/],
  ];
};
const dataScanRules = [...contentRules, ...dataRules(false)];
const sourceScanRules = [...contentRules, ...dataRules(true)];

function contentRefusal(name, id) {
  throw Error('mini2 source content refused: ' + JSON.stringify(name) + ' (' + id + ')');
}

const printableAscii = /[\x20-\x7e]/;
const selector = '(?:[A-Za-z_]\\w*:){2,}';
const binaryObjcMethod = new RegExp(`(?:${selector}|[+-]\\[[A-Za-z_]\\w*(?:\\([A-Za-z_]\\w*\\))? ${selector}\\])`
  + '(?=$|[^\\x20-\\x7e])', 'y');

function isBinaryObjcMethod(text, match) {
  const end = match.index + match[0].length;
  if (text[end] !== ':') return false;
  // Require the entire printable run to be a selector or a bracketed symbol.
  // A quoted or standalone assignment still reaches the refusal.
  let start = match.index;
  while (start > 0 && printableAscii.test(text[start - 1])) start--;
  binaryObjcMethod.lastIndex = start;
  return binaryObjcMethod.test(text) && binaryObjcMethod.lastIndex > end;
}

function scanSourceText(name, text, active, base64, collect, {
  lineNumbers = true, cFamilySource = false, binary = false, decodedBinary = false,
} = {}) {
  const report = (id, index) => {
    if (!collect) contentRefusal(name, id);
    collect(name, id, lineNumbers ? text.slice(0, index).split('\n').length : undefined);
  };
  const isCFamilyExemption = cFamilySource ? cFamilySessionMatcher(text, decodedBinary) : null;
  for (const [id, pattern] of active) {
    const sessionRule = id === 'session-token-value';
    const checkCSource = isCFamilyExemption && sessionRule;
    const checkMethod = binary && sessionRule;
    const checkHost = pattern === binaryUrlCredentials;
    if (!collect && !checkCSource && !checkMethod && !checkHost) {
      if (pattern.test(text)) contentRefusal(name, id);
      continue;
    }
    for (const match of text.matchAll(new RegExp(pattern.source, pattern.flags + 'g'))) {
      if (checkCSource && isCFamilyExemption(match)) continue;
      if (checkMethod && isBinaryObjcMethod(text, match)) continue;
      if (checkHost && match.groups.host.startsWith('[') && isIP(match.groups.host.slice(1, -1)) !== 6) continue;
      report(id, match.index);
    }
  }
  if (base64) for (const { 0: encoded, index } of text.matchAll(/[A-Za-z0-9+/]{36,}={0,2}/g)) {
    for (let offset = 0; offset < 4; offset++) {
      if (privateKeyBlock.test(Buffer.from(encoded.slice(offset), 'base64').toString('latin1'))) {
        report('base64-private-key-block', index);
        break;
      }
    }
  }
}

const snapshotExtraRules = [
  ['aws-shared-credentials', /^[ \t]*aws_(?:access_key_id|secret_access_key|session_token)[ \t]*=/im],
  ['netrc-password', /(?:^|\s)(?:machine\s+[^\s#]+|default\b)(?:\s+(?:(?:login|account)\s+[^\s#]+|#[^\r\n]*))*\s+password\s+\S+/i],
  ['netscape-cookie-jar', /^#[ \t]*(?:Netscape[ \t]+)?HTTP[ \t]+Cookie[ \t]+File\b/im],
  ['netscape-cookie-row', /^(?:#HttpOnly_)?[^\s#]+\t(?:TRUE|FALSE)\t\/[^\t\r\n]*\t(?:TRUE|FALSE)\t-?\d+\t[^\t\r\n]+\t[^\t\r\n]*\r?$/im],
  ['gradle-signing-password', /^[ \t]*(?:store|key)Password[ \t]*[:=]/im],
  ['gradle-signing-property', /^\s*signing\.(?:password|secretKeyRingFile)\s*[:=]/im],
  ['code-host-http-userinfo', /https?:\/\/[^/\s?#@]+@code\.byted\.org(?=[:/\s?#"'<>]|$)/i],
  ['code-host-url-query', /https?:\/\/code\.byted\.org(?=[:/\s?#"'<>]|$)[^\s"'<>?#]*\?[^\s"'<>#]*?(?:\?|&|(?<=\?))(?:[\w.-]*?(?:token|password|passwd|secret|api[_-]?key|credential)[\w.-]*)=[^\s"'<>#&]+/i],
];
function snapshotRuleSet(binary) {
  const common = binary ? contentRules.map(([id, pattern]) =>
    [id, id === 'url-credentials' ? binaryUrlCredentials : pattern]) : contentRules;
  const rules = (source, language) => [...common, ...dataRules(source, language, binary), ...snapshotExtraRules];
  return { data: rules(false), source: rules(true), objc: rules(true, 'objc'), cpp: rules(true, 'cpp') };
}
const snapshotTextRules = snapshotRuleSet(false);
const snapshotBinaryRules = snapshotRuleSet(true);
function snapshotRules(name, binary = false) {
  const active = binary ? snapshotBinaryRules : snapshotTextRules;
  return /\.mm?$/i.test(name) ? active.objc
    : /\.(?:cpp|cc|cxx)$/i.test(name) ? active.cpp
    : isSourcePath(name) ? active.source : active.data;
}

export function checkSnapshotBinaryText(name, text, base64, collect) {
  scanSourceText(name, text, snapshotRules(name, !base64), base64, collect, { lineNumbers: false, binary: !base64 });
}

export function checkSourceContent(name, bytes, { snapshot = false, collect } = {}) {
  const sample = bytes.subarray(0, 8192);
  let nuls = 0;
  for (const byte of sample) if (byte === 0) nuls++;
  // The Git gate uses its existing binary and source exceptions. Snapshots scan both rule sets.
  const binary = nuls > 0;
  const source = isSourcePath(name);
  const all = snapshot ? snapshotRules(name) : source ? sourceScanRules : dataScanRules;
  const rules = snapshot ? snapshotRules(name, binary) : binary ? [contentRules[0]] : source ? contentRules : all;
  const cFamilySource = snapshot && cFamilyExtension.test(name);
  scanSourceText(name, bytes.toString(binary ? 'latin1' : 'utf8'), rules, !binary, collect, {
    lineNumbers: !binary, cFamilySource: cFamilySource && !binary, binary: snapshot && binary,
  });
  // UTF-16 text (any name): many NUL bytes. Decode both byte orders and scan with every rule.
  if (nuls > sample.length / 10) {
    // Binary content under a sensitive name (session.ts, auth.json, ...) could be a cookie/credential store.
    if (snapshot ? snapshotBinarySensitiveName(name) : name.split('/').some(sensitiveName)) {
      if (!collect) contentRefusal(name, 'binary-sensitive-name');
      collect(name, 'binary-sensitive-name');
    }
    const options = { cFamilySource, decodedBinary: true };
    scanSourceText(name, bytes.toString('utf16le'), all, true, collect, options);
    if (bytes.length > 1) scanSourceText(name, bytes.subarray(1).toString('utf16le'), all, true, collect, options);
  }
}

function symlinkRefused(name, rule) {
  return Error('mini2 symlink refused: ' + JSON.stringify(name) + ' (' + rule + ')');
}

function checkSymlinkName(name) {
  if (/^\.(?:npmrc|yarnrc(?:\.yml)?)$/i.test(path.posix.basename(name)))
    throw symlinkRefused(name, 'npm configuration must be a regular file');
}

export function checkSymlinkTarget(name, bytes, targetAllowed = safeSourcePath, collect) {
  checkSymlinkName(name);
  const target = bytes.toString('utf8');
  if (!target || !Buffer.from(target).equals(bytes) || /[\p{Cc}\\]/u.test(target))
    throw symlinkRefused(name, 'invalid target path');
  if (path.posix.isAbsolute(target) || /^[a-z]:/i.test(target))
    throw symlinkRefused(name, 'target must be relative');
  const resolved = path.posix.join(path.posix.dirname(name), target).replace(/\/$/, '');
  checkResolvedTarget(name, resolved, targetAllowed);
  checkSourceContent(name, bytes, { collect });
  return target;
}

function checkResolvedTarget(name, resolved, targetAllowed) {
  if (resolved === '..' || resolved.startsWith('../') || path.posix.isAbsolute(resolved))
    throw symlinkRefused(name, 'target escapes tree');
  if (!targetAllowed(resolved)) throw symlinkRefused(name, 'unsafe resolved target path');
}

// Darwin can look up the same name with different case or Unicode composition.
// Keep aliases in the lookup so a later ".." uses the linked directory.
const lookupPath = name => name.normalize('NFD').toLowerCase();

export function checkSymlinkTree(links, targetAllowed = safeSourcePath) {
  const aliases = new Map();
  for (const [name, target] of links) {
    const alias = lookupPath(name);
    if (aliases.has(alias)) throw symlinkRefused(name, 'ambiguous target lookup on Darwin');
    aliases.set(alias, target);
  }
  const resolvedPaths = new Map();
  for (const [name, target] of links) {
    const parent = path.posix.dirname(name);
    const parts = parent === '.' ? [] : parent.split('/');
    let pending = target.split('/'), hops = 0;
    for (let i = 0; i < pending.length; i++) {
      const part = pending[i];
      if (!part || part === '.') continue;
      if (part === '..') {
        if (!parts.length) throw symlinkRefused(name, 'target escapes tree');
        parts.pop();
        continue;
      }
      const linked = aliases.get(lookupPath([...parts, part].join('/')));
      if (linked === undefined) {
        parts.push(part);
        continue;
      }
      if (++hops > 32) throw symlinkRefused(name, 'too many symlink hops');
      pending = [...linked.split('/'), ...pending.slice(i + 1)];
      i = -1;
    }
    const resolved = parts.join('/');
    checkResolvedTarget(name, resolved, targetAllowed);
    resolvedPaths.set(name, resolved);
  }
  return resolvedPaths;
}

function checkListedPath(names, name, mode) {
  if (!safeSourcePath(name) || !names.has(name)) {
    if (mode === '120000') throw symlinkRefused(name, 'path is unsafe or outside the allowlist');
    throw Error('mini2 source path is unsafe or outside the allowlist: ' + JSON.stringify(name));
  }
}

function checkEntry(names, name, mode) {
  checkListedPath(names, name, mode);
  if (mode === '120000') checkSymlinkName(name);
  if (!['100644', '100755', '120000'].includes(mode))
    throw Error('mini2 source mode refused: ' + JSON.stringify(name) + ' (mode ' + mode + ')');
}

function allowlistNames(allowed) {
  if (!Array.isArray(allowed) || !allowed.length)
    throw Error('mini2 requires an exact, non-sensitive source allowlist');
  return new Set(allowed);
}

export function checkAllowlist(allowed, entries, history, untracked = []) {
  const names = allowlistNames(allowed);
  for (const { name, mode } of entries) checkEntry(names, name, mode);
  for (const name of allowed) {
    if (!safeSourcePath(name)) throw Error('mini2 unsafe allowlist path: ' + JSON.stringify(name));
  }
  if (names.size !== allowed.length)
    throw Error('mini2 requires unique source allowlist paths');
  for (const name of history) checkListedPath(names, name);
  if (untracked.length)
    throw Error('mini2 untracked source refused: ' + JSON.stringify(untracked[0]) + ' (only tracked sources are allowed)');
}

export function checkWorktree(repo, names) {
  const links = new Map();
  for (const name of names) {
    if (!safeSourcePath(name)) throw Error('mini2 unsafe worktree path: ' + JSON.stringify(name));
    const file = path.join(repo, name);
    try {
      const parent = path.dirname(file);
      if (fs.realpathSync(parent) !== parent)
        throw Error('mini2 worktree path refused: ' + JSON.stringify(name) + ' (symlinked parent)');
      const info = fs.lstatSync(file);
      if (info.isSymbolicLink()) {
        links.set(name, checkSymlinkTarget(name, fs.readlinkSync(file, { encoding: 'buffer' })));
      } else if (!info.isFile() || fs.realpathSync(file) !== file) {
        throw Error('mini2 worktree path refused: ' + JSON.stringify(name) + ' (expected a regular file or symlink)');
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error; // Tracked deletions are valid patches.
    }
  }
  checkSymlinkTree(links);
}

export function sourceTreeRows(records, fromIndex = false) {
  return records.split('\0').filter(Boolean).map(record => {
    const tab = record.indexOf('\t');
    const fields = record.slice(0, tab).split(' ');
    return { name: record.slice(tab + 1), mode: fields[0], oid: fields[fromIndex ? 1 : 2] };
  });
}

async function scanSymlinkTargets(repo, trees, targets, state) {
  const byOid = new Map();
  for (const tree of trees) {
    const links = new Map(), files = new Map();
    for (const { name, mode, oid } of tree) {
      if (mode === '120000') links.set(name, targets.get(oid));
      if (mode === '100644' || mode === '100755') {
        const alias = lookupPath(name);
        if (!files.has(alias)) files.set(alias, new Set());
        files.get(alias).add(oid);
      }
    }
    for (const [name, resolved] of checkSymlinkTree(links)) {
      for (const oid of files.get(lookupPath(resolved)) ?? []) {
        if (!byOid.has(oid)) byOid.set(oid, new Set());
        byOid.get(oid).add(name);
      }
    }
  }
  await readBatch(repo, [...byOid.keys()], (oid, bytes) => {
    for (const name of byOid.get(oid)) {
      checkSourceContent(name, bytes);
      const [finding] = configContentFindings(name, bytes);
      if (finding) throw Error('mini2 source content refused: ' + JSON.stringify(name) + ' (' + finding.key + ')');
    }
  }, state);
}

async function readLinkTargets(repo, symlinks, state) {
  const targets = new Map();
  await readBatch(repo, [...symlinks.keys()], (oid, bytes) => {
    for (const name of symlinks.get(oid)) targets.set(oid, checkSymlinkTarget(name, bytes));
  }, state);
  return targets;
}

function addSymlink(symlinks, name, oid) {
  if (!symlinks.has(oid)) symlinks.set(oid, new Set());
  symlinks.get(oid).add(name);
}

export async function checkCommittedSymlinks(repo, rows) {
  const symlinks = new Map();
  for (const { name, mode, oid } of rows) {
    if (mode === '120000') addSymlink(symlinks, name, oid);
  }
  await scanSymlinkTargets(repo, [rows], await readLinkTargets(repo, symlinks));
}

// Read history from the finished bundle and apply the finished patch to its
// index. This checks what the remote will receive, including binary changes.
export async function checkUploads({ allowed, bundle, patchFile, commit, temp, execute, state }) {
  const repo = path.join(temp, 'verify.git');
  const git = async args => {
    const result = await execute('git', args, { state, timeout: 300000 });
    if (result.code) throw Error('mini2 upload verification failed: git ' + args[0]);
    return result.stdout;
  };
  await git(['clone', '--bare', '--branch', 'export', '--', bundle, repo]);
  const inRepo = args => git(['-C', repo, ...args]);
  if ((await inRepo(['rev-parse', 'HEAD'])).trim() !== commit) throw Error('mini2 bundle commit mismatch');

  const names = allowlistNames(allowed);
  const blobs = new Map(), symlinks = new Map();
  const add = (name, mode, oid) => {
    if (mode === '000000') {
      checkListedPath(names, name);
      return;
    }
    checkEntry(names, name, mode);
    if (mode === '120000') {
      addSymlink(symlinks, name, oid);
      return;
    }
    // A shared blob must still be checked in both source and data contexts.
    // Within each context prefer a sensitive name for the UTF-16 check.
    if (!blobs.has(oid)) blobs.set(oid, new Map());
    const namesByType = blobs.get(oid);
    const source = isSourcePath(name);
    if (!namesByType.has(source) || name.split('/').some(sensitiveName)) namesByType.set(source, name);
  };
  const changes = (await inRepo(['log', '--full-history', '-m', '--root', '--format=', '--raw',
    '-z', '--no-renames', '--no-abbrev', commit])).split('\0');
  for (let i = 0; i < changes.length - 1; i += 2) {
    const [, mode, , oid] = changes[i].trim().split(/\s+/);
    add(changes[i + 1], mode, oid);
  }

  checkAllowlist(allowed, [], []);
  const trees = [];
  if (symlinks.size)
    trees.push(sourceTreeRows(await inRepo(['ls-tree', '-rz', '--full-tree', commit])));
  if (patchFile && fs.statSync(patchFile).size) {
    await inRepo(['read-tree', commit]);
    await inRepo(['apply', '--cached', '--binary', patchFile]);
    const index = sourceTreeRows(await inRepo(['ls-files', '--stage', '-z']), true);
    for (const { name, mode, oid } of index) add(name, mode, oid);
    trees.push(index);
  }
  await scanSymlinkTargets(repo, trees, await readLinkTargets(repo, symlinks, state), state);
  await readBatch(repo, [...blobs.keys()], (oid, bytes) => {
    for (const name of blobs.get(oid).values()) checkSourceContent(name, bytes);
  }, state);
}
