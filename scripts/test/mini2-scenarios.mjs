// Run through run-all.mjs --files mini2-scenarios.mjs for its native placement and suite budget.
import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execute, snapshot, makeBundle } from '../devbox-run.mjs';
import { sshArgs, args, remote, remoteSource, reconcileRun, squashSnapshot, terminalAfterExecute, requireWaiverOwner } from '../mini2-run.mjs';
import { withStdinFile } from '../lib/stdin-file.mjs';
import { claimOutputDirectory } from '../lib/masking-scope.mjs';
import { safeSourcePath, checkAllowlist, checkWorktree, checkSourceContent, checkSnapshotBinaryText, checkUploads, checkCommittedSymlinks, sourceTreeRows } from '../lib/mini2-source.mjs';
// Each line names the part that starts now. A stopped suite keeps its output, so
// the last line shows where it stopped.
const step = name => console.log(`STEP ${process.uptime().toFixed(1)}s ${name}`);
// Run Python with the remote helper's source on stdin. The limit is far above the
// slowest check; it only keeps a lost child from using up the suite's own limit.
const remotePython = (script, ...argv) => withStdinFile(remoteSource(), stdin => {
  const result = spawnSync('python3', ['-B', '-c', script, ...argv],
    { stdio: [stdin, 'pipe', 'pipe'], encoding: 'utf8', timeout: 120_000, killSignal: 'SIGKILL' });
  if (result.error) throw result.error;
  return result;
});
step('transport and source rules');
assert.throws(() => sshArgs('fe80::1%en0','true','en7'));
const command=sshArgs('fe80::2%en12','true','en12');
assert.ok(command.includes('-oHostname=fe80::2%%en12'));
assert.ok(command.includes('-oStrictHostKeyChecking=yes'));
assert.ok(command.includes('-oHostKeyAlias=Bytedances-Mac-mini.local'));
assert.ok(command.includes('-oUpdateHostKeys=no'));
for (const reason of ['identity-check-failed', 'resolution-timeout', 'no-cable-answer']) {
  let calls = 0;
  await assert.rejects(remote('metrics', {}, {}, async () => {
    assert.equal(++calls, 1, 'failed probe must not dispatch SSH');
    return { code: 1, stdout: JSON.stringify({ link: 'UNKNOWN', reason }) };
  }), { recoveryReason: reason === 'identity-check-failed' ? reason : 'host-unreachable', linkReason: reason });
  assert.equal(calls, 1);
}
for (const stderr of ['Host key verification failed.', 'REMOTE HOST IDENTIFICATION HAS CHANGED!']) {
  let calls = 0;
  await assert.rejects(remote('metrics', {}, {}, async (exe, argv) => {
    if (++calls === 1) return { code: 0, stdout: JSON.stringify({ link: 'UP', address: 'fe80::2%en12', interface: 'en12' }) };
    assert.equal(exe, '/usr/bin/ssh');
    assert.ok(argv.includes('-oHostname=fe80::2%%en12'));
    assert.ok(argv.includes('-oStrictHostKeyChecking=yes'));
    return { code: 255, stderr };
  }), { recoveryReason: 'identity-check-failed' });
  assert.equal(calls, 2);
}
assert.throws(() => args(['--repo','/tmp']));
const embedded = remotePython(`import sys
namespace={'__name__':'fixture'}
exec(sys.stdin.read(),namespace)
assert callable(namespace['remove_owned_tree'])
assert callable(namespace['clean'])
`);
assert.equal(embedded.status,0,embedded.stdout+embedded.stderr);
{
  const text = 'fixture '.repeat(20_000);
  const seen = JSON.parse(withStdinFile(text, stdin => spawnSync('python3', ['-B', '-c',
    'import json,os,stat,sys; info=os.fstat(0); print(json.dumps([stat.S_ISREG(info.st_mode),info.st_mode&0o777,info.st_nlink,len(sys.stdin.read())]))'],
  { stdio: [stdin, 'pipe', 'inherit'], encoding: 'utf8', timeout: 30_000 })).stdout);
  assert.deepEqual(seen, [true, 0o600, 0, text.length], 'the input is a private file without a name');
  assert.throws(() => withStdinFile('', stdin => { fs.fstatSync(stdin); throw Error('fixture'); }), /fixture/);
  assert.ok(!fs.readdirSync(os.tmpdir()).some(name => name.startsWith('kit-stdin-')) || !process.env.SUITE_RUN_ALL_CHILD, 'nothing stays in the temporary directory');
}
const cleanNames = ['session.ts', 'employee-auth.test.ts', 'fixture-token.mjs',
  'snapshot-key.mjs', 'private-key.ts', '.npmrc',
  'infra/deploy/sg/employee-auth/README.md', 'Fixtures/server-session-events.json',
  'services/employee-auth/package.mjs', 'adapter/v6-fixture/authority.json'];
const benignNames = ['processor', 'Accessor', 'monkeys', 'keyboard', 'NLEPlatform/core/processor', 'TokenizerKit'];
const refusedNames = ['sso/data', 'auth_token', 'api-keys/data', 'oauth/data', 'Session data', 'sessionStore.json',
  'fixtureSSOConfig.dat', 'fixtureToken.dat', 'fixtureOAuthConfig.dat'];
for (const name of [...cleanNames, ...benignNames]) assert.equal(safeSourcePath(name), true, name);
for (const name of refusedNames) assert.equal(safeSourcePath(name), false, name);
for (const name of ['.env', 'nested/.envrc', '.git/config', 'id_rsa', 'nested/id_ed25519.pub',
  'foo.p12', 'private-key.txt', 'Fixture.keychain-db', 'app.local.plist', 'nested/.docker/config.json',
  '.git-credentials', 'cookies.txt', 'token.txt', 'session.har', 'cookies.sqlite', '.binarycookies',
  'session.sqlite3', 'auth.db', 'session.cookies', 'key', 'cookie-fixture.ts', 'credentials', '.pgpass',
  'cookies/session-fixtures/ordinary.txt', 'secrets/prod.txt', 'auth/staging', 'playwright/.auth/user.json',
  'tests/.auth/admin.json', 'config/token.yml', 'auth.plist', 'session.har.json',
  'nested/.gnupg/ordinary.ts', '.GNUPG/pubring.gpg', 'Default/Login Data', 'nested/WEB DATA',
  '../safe.cc', '/safe.cc', 'C:/safe.cc', 'safe\x7f.cc']) assert.equal(safeSourcePath(name), false, name);
const marker = '-----BEGIN ' + 'OPENSSH PRIVATE' + ' KEY-----';
for (const name of cleanNames) {
  checkSourceContent(name, Buffer.from('// Fixture source\n'));
  assert.throws(() => checkSourceContent(name, Buffer.from(marker)), {
    message: 'mini2 source content refused: ' + JSON.stringify(name) + ' (private-key-block)',
  });
}
for (const [rule, content] of [
  ['npm-credential', '  _auth' + 'Token=fake-credential'],
  ['npm-credential', '//registry.invalid/:_pass' + 'word=fake-credential'],
  ['aws-access-key-id', 'AK' + 'IA' + '0'.repeat(16)],
  ['slack-token', 'xo' + 'xb-fake-fixture'],
  ['github-token', 'gh' + 'p_' + '0'.repeat(30)],
]) assert.throws(() => checkSourceContent('source.ts', Buffer.from(content)), {
  message: 'mini2 source content refused: "source.ts" (' + rule + ')',
});
// Generic heuristics apply to data/docs only; source fixtures with fake values of these shapes pass.
checkSourceContent('source.ts', Buffer.from('pass' + 'word="' + '0'.repeat(12) + '"'));
for (const [rule, content] of [
  ['credential-assignment', 'pass' + 'word="' + '0'.repeat(12) + '"'],
  ['cookie-jar-json', '{"cook' + 'ies":[{"name":"sid"}]}'],
  ['session-token-value', '{"session' + 'id":"' + 'Q9'.repeat(12) + '"}'],
  ['bearer-value', '{"value":"Bear' + 'er ' + 'Q9'.repeat(12) + '"}'],
  ['env-secret-assignment', 'export GITHUB_' + 'TOKEN=' + 'Q9'.repeat(8)],
]) assert.throws(() => checkSourceContent('data.json', Buffer.from(content)), {
  message: 'mini2 source content refused: "data.json" (' + rule + ')',
});
checkSourceContent('example.env', Buffer.from('API_' + 'TOKEN=replace-with-real-token-value\nSECRET_FILE=/run/secrets/x'));
// A code expression assigned to a token field is not a credential value (T358 VECloudEditService.cpp).
checkSourceContent('VECloudEditService.cpp', Buffer.from('body->session_' + 'token = request.SessionToken;\n'), { snapshot: true });
for (const [name, id, bytes] of [
  ['key.py', 'base64-private-key-block', Buffer.from(Buffer.from(marker + '\nfixture').toString('base64'))],
  ['session.ts', 'binary-sensitive-name', Buffer.from(marker, 'utf16le')],
  ['notes.txt', 'private-key-block', Buffer.from(marker, 'utf16le')],
  ['server-session-events.json', 'jwt', Buffer.from(['ey' + 'J'+ 'a'.repeat(12), 'ey' + 'J' + 'b'.repeat(12), 'c'.repeat(16)].join('.'))],
  ['employee-auth.test.ts', 'bearer-authorization', Buffer.from('Author' + 'ization: Be' + 'arer ' + 'A'.repeat(20))],
  ['config.yaml', 'url-credentials', Buffer.from('https://' + 'fixture:' + 'z'.repeat(8) + '@example.invalid')],
  ['config.json', 'structured-credential', Buffer.from(JSON.stringify({ ['refresh_' + 'token']: 'z'.repeat(16) }))],
  ['config.yaml', 'structured-credential', Buffer.from('client_' + 'secret: ' + 'z'.repeat(16))],
]) assert.throws(() => checkSourceContent(name, bytes), {
  message: 'mini2 source content refused: ' + JSON.stringify(name) + ' (' + id + ')',
});
checkSourceContent('session.ts', Buffer.from('\0'.repeat(8) + 'a'.repeat(72)));
checkSourceContent('ordinary.png', Buffer.alloc(100));

// Replay the synthetic reviewer matrix against both content paths. Even code-like
// expressions must be refused in docs, data and config files.
const mixed = 'Zk3qP9xLmN2vB7wRtY5uHcJd';
const lettersOnly = 'ZkqPxLmNvBwRtYuHcJdAbCdE';
const sessionMatrix = {
  'quoted-dq': `session = "${lettersOnly}"`,
  'quoted-sq': `session = '${lettersOnly}'`,
  'quoted-dotted': `session = "a.${mixed}"`,
  'unq-plain': `session = ${mixed}`,
  'unq-a.b-random': `session = a.${mixed}`,
  'unq-a.b-random-nodigit': `session = s.${lettersOnly}`,
  'unq-x.y.z-random': `token=v1.${mixed}.${lettersOnly}`,
  'unq-a.b-then-paren': `token=a.${mixed}(`,
  'unq-call': `token=${mixed}(`,
  'unq-call-space': `token=${mixed} (expires 2027)`,
  'json-unq-a.b': `{"token": a.${mixed}}`,
  'sid-a.b-eol': `sid=x.${mixed}\nother=1`,
  'cookie-a.b': `cookie: s.${mixed}`,
  'a.b-trailing-dash': `session = a.${mixed}-x`,
  'yaml-token-a.b': `token: abc.${mixed}`,
  'sessionid-a.b': `sessionid=a.${mixed};`,
  'kube-a.b(bootstrap)': `token: abcdef.${mixed}`,
  'code-member': `session = self.sessionManager.currentSession`,
  'code-call': `token = getToken(user)`,
};
const sessionFormats = {
  'vault-hvs': 'VAULT token=hvs.CAESIJlWh3Kq9xLmN2vB7wRtY5uHcJdZk3qP9xLmN2vB7wRt',
  'vault-yaml': 'token: hvs.CAESIJlWh3Kq9xLmN2vB7wRtY5uHcJdZk3qP9',
  'flask-session': 'session=eyJfcGVybWFuZW50Ijp0cnVlfQ.Zk3qP9.aBcDeFgHiJkLmNoPqRsTuVwXyZ0',
  'sid-a.b': 'sid=x.Zk3qP9xLmN2vB7wRtY5uHcJd',
  'cookie-a.b': 'cookie: s.Zk3qP9xLmN2vB7wRtY5uHcJd',
  'k8s-bootstrap-txt': 'token: abcdef.0123456789abcdef1234',
};
for (const [cases, names] of [
  [sessionMatrix, ['data/x.txt', 'data/x.yaml', 'data/x.json', 'data/x.cfg']],
  [sessionFormats, ['data/notes.txt']],
]) {
  for (const [label, text] of Object.entries(cases)) {
    for (const name of names) {
      for (const snapshot of [false, true]) {
        assert.throws(() => checkSourceContent(name, Buffer.from(text), { snapshot }), {
          message: `mini2 source content refused: ${JSON.stringify(name)} (session-token-value)`,
        }, label);
      }
    }
  }
}
const memberExpression = sessionMatrix['code-member'];
for (const snapshot of [false, true]) {
  for (const expression of [memberExpression, sessionMatrix['code-call']]) {
    for (const encoding of ['utf8', 'utf16le']) {
      checkSourceContent('src/ordinary.cpp', Buffer.from(expression, encoding), { snapshot });
    }
  }
  assert.throws(() => checkSourceContent('src.cpp/data.txt', Buffer.from(memberExpression, 'utf16le'), { snapshot }),
    /session-token-value/);
}
checkSnapshotBinaryText('src/ordinary.cpp', memberExpression, false);

const range = 'm_pendingRenderCallbacks';
const counter = 'm_nextRenderSequenceNumber';
const tokenLabel = 'to' + 'ken';
const scanSourceFixture = (name, content) => checkSourceContent(name, Buffer.from(content), { snapshot: true });
for (const [name, content] of [
  ['src/Fixture.cpp', `for (const auto& session : ${range}) {}`],
  ['src/Fixture.hpp', `for (auto&& session : ${range}) {}`],
  ['src/Fixture.cpp', `${tokenLabel} = ${counter}++;`],
  ['src/Fixture.c', `${tokenLabel} = ${counter}--;`],
  ['src/Fixture.m', `if (${tokenLabel} = ${counter}) {}`],
  ['src/Fixture.mm', `${tokenLabel} = ${counter} ;`],
]) scanSourceFixture(name, content);

const sessionFinding = /session-token-value/;
const opaqueWithPunctuation = `${mixed}~+/${mixed}=`;
for (const [name, content] of [
  ['src/Fixture.cpp', `${tokenLabel} = "${counter}";`],
  ['src/Fixture.cpp', `auto example = R"cpp(${tokenLabel} = ${counter}++;)cpp";`],
  ['src/Fixture.cpp', `// ${tokenLabel} = ${counter}++;`],
  ['src/Fixture.mm', `session = '${counter}';`],
  ['src/Fixture.cpp', `for (const auto& session : "${range}") {}`],
  ['src/Fixture.cpp', `${tokenLabel} = ${opaqueWithPunctuation};`],
  ['src/Fixture.js', `${tokenLabel} = ${counter};`],
  ['config.json', `{"${tokenLabel}": "${mixed}"}`],
  ['config.yaml', `${tokenLabel}: ${mixed}`],
  ['README.md', `${tokenLabel} = ${counter};`],
]) assert.throws(() => scanSourceFixture(name, content), sessionFinding);

const jwtFixture = ['ey' + 'J' + 'a'.repeat(12), 'ey' + 'J' + 'b'.repeat(12), 'c'.repeat(16)].join('.');
assert.throws(() => scanSourceFixture('src/Fixture.cpp', `session = ${jwtFixture};`), /\(jwt\)/);
const binaryAssignment = `\0${tokenLabel} = ${counter}++;\0`;
assert.throws(() => scanSourceFixture('src/Fixture.cpp', binaryAssignment), sessionFinding);
assert.throws(() => checkSnapshotBinaryText('src/Fixture.cpp', binaryAssignment, false), sessionFinding);
assert.throws(() => checkSourceContent('src/Fixture.cpp', Buffer.from(binaryAssignment, 'utf16le'), { snapshot: true }), sessionFinding);
assert.throws(() => checkSnapshotBinaryText('src/Fixture.cpp', binaryAssignment, true), sessionFinding);

const objcSelectors = [
  '[self setPositionInSession:AVCaptureDevicePositionBack];',
  '[self setPositionInSession:AVCaptureDevicePositionFront];',
].join('\n');
checkSourceContent('src/Multicam.m', Buffer.from(objcSelectors), { snapshot: true });

for (const content of [
  `session: "${mixed}"`,
  JSON.stringify({ token: mixed }),
  `sid=${mixed}`,
  `session_id: "${mixed}"`,
  `session-id: "${mixed}"`,
]) {
  for (const name of ['data/session.cfg', 'src/Multicam.m']) {
    assert.throws(() => checkSourceContent(name, Buffer.from(content), { snapshot: true }), {
      message: 'mini2 source content refused: ' + JSON.stringify(name) + ' (session-token-value)',
    });
  }
}
assert.throws(() => checkSnapshotBinaryText('src.cpp/data.txt', memberExpression, false), /session-token-value/);

// Exercise both the whole-file binary path and the streaming binary window path.
for (const [rule, prefix, value, suffix] of [
  ['structured-credential', 'refresh_' + 'token: ', 'z'.repeat(12), ''],
  ['session-token-value', 'session' + 'id = ', mixed, ''],
  ['url-credentials', 'https://fixture:', 'z'.repeat(8), '@build.example.invalid:8443/path'],
]) {
  for (const scan of [
    text => checkSourceContent('Pods/ordinary.a', Buffer.from(text, 'latin1'), { snapshot: true }),
    text => checkSnapshotBinaryText('Pods/ordinary.a', text, false),
  ]) {
    assert.throws(() => scan('\0' + prefix + value + suffix + '\0'), new RegExp(rule));
    for (const separator of ['\0', '\n', '\t', '\x1f', '\x7f', '\xff']) {
      scan('\0' + prefix + separator + value + suffix + '\0');
      scan('\0' + prefix + value.slice(0, 3) + separator + value.slice(3) + suffix + '\0');
    }
  }
}
const urlUserInfo = 'https://fixture:' + 'z'.repeat(8) + '@';
checkSnapshotBinaryText('Pods/ordinary.a', '\0setPass' + 'word:refreshSetting:cacheLookup:\0', false);
const method = 'session' + ':didCompleteRenderingPipeline:';
for (const symbol of [method, '-[RenderObserver ' + method + ']', '+[RenderObserver(Callbacks) ' + method + ']']) {
  checkSnapshotBinaryText('Pods/ordinary.a', '\0' + symbol + '\0', false);
  checkSourceContent('Pods/ordinary.a', Buffer.from('\0' + symbol + '\0'), { snapshot: true });
}
for (const body of [method + mixed, 'session' + ':"' + mixed + ':"', 'session' + ': ' + mixed + ':']) {
  assert.throws(() => checkSnapshotBinaryText('Pods/ordinary.a', '\0' + body + '\0', false), /session-token-value/);
}
assert.throws(() => checkSourceContent('ordinary.json', Buffer.from(method), { snapshot: true }), /session-token-value/);
for (const host of ['', '\0build.invalid', '-build.invalid', 'build..invalid', 'build-.invalid',
  'build_invalid', 'x'.repeat(64) + '.invalid', '[:::1]']) {
  checkSnapshotBinaryText('Pods/ordinary.a', urlUserInfo + host + '\0', false);
}
for (const host of ['localhost', 'build.example.invalid.', '192.0.2.2', '[2001:db8::42]:8443']) {
  assert.throws(() => checkSnapshotBinaryText('Pods/ordinary.a', urlUserInfo + host + '\0', false), /url-credentials/);
}
assert.throws(() => checkSourceContent('ordinary.json', Buffer.from('session =\n' + mixed, 'utf16le'),
  { snapshot: true }), /session-token-value/);

for (const name of ['Vendor/VideoSession.ios.dynamic.library.backup', 'Vendor/libVideoSession_controller.a']) {
  checkSourceContent(name, Buffer.alloc(64), { snapshot: true });
}
for (const name of ['session.json', 'VideoSession.json', 'session.a', 'Video_session.a',
  'Session.so', 'VendorAuthSession.a', 'Cookies.a', 'AuthStore/VideoSession.a']) {
  assert.throws(() => checkSourceContent(name, Buffer.alloc(64), { snapshot: true }), /binary-sensitive-name/);
}

const fixtureUuid = randomUUID();
const uuidExample = 'session' + 'id = ' + fixtureUuid;
const scanUuid = (name, text) => checkSourceContent(name, Buffer.from(text), { snapshot: true });
for (const comment of [
  '// payload {' + uuidExample + '}',
  '/* example\n * ' + uuidExample + '\n */',
  'void fixture(); // ' + uuidExample,
  '// session' + 'id: "' + fixtureUuid.toUpperCase() + '"',
]) scanUuid('Fixture.hpp', comment);
for (const [name, text] of [
  ['Fixture.json', '// ' + uuidExample],
  ['Fixture.md', '/* ' + uuidExample + ' */'],
  ['Fixture.h', uuidExample],
  ['Fixture.cpp', 'auto value = "// ' + uuidExample + '";'],
  ['Fixture.cpp', 'auto value = R"d("\n// ' + uuidExample + '\n)d";'],
  ['Fixture.h', '// ' + uuidExample + '-extra'],
  ['Fixture.h', '// ' + uuidExample.replace(fixtureUuid, fixtureUuid.replace(/-/g, ''))],
  ['Fixture.h', '// session' + 'id = "' + fixtureUuid + ' extra"'],
  ['Fixture.h', '// ' + uuidExample + '\n' + 'session' + 'id = ' + mixed],
]) assert.throws(() => scanUuid(name, text), /session-token-value/);

const allowed=['src/build.cc','CMakeLists.txt'];
checkAllowlist(allowed,[{name:'src/build.cc',mode:'100644'}],['CMakeLists.txt']);
checkAllowlist(allowed, [{ name: 'src/build.cc', mode: '120000' }], []);
assert.throws(() => checkAllowlist(allowed, [{ name: 'src/build.cc', mode: '160000' }], []), {
  message: 'mini2 source mode refused: "src/build.cc" (mode 160000)',
});
assert.throws(()=>checkAllowlist(allowed,[{name:'unlisted.cc',mode:'100644'}],[]));
assert.throws(()=>checkAllowlist(allowed,[],['deleted-token.txt']));
assert.throws(()=>checkAllowlist(allowed,[],[],['src/build.cc']));
assert.throws(()=>checkAllowlist(allowed,[{name:'staged.cc',mode:'100644'}],[]));
const scratch=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'mini2-worktree-')));
try {
  fs.writeFileSync(path.join(scratch,'safe.cc'),'int main() {}');
  const runnerArgs=['--repo',scratch,'--allowlist',path.join(scratch,'allow.json'),'--project','fixture','--task','fixture','--by','fixture','--out',path.join(scratch,'out')];
  assert.equal(args([...runnerArgs,'--claim-timeout','1','--','true']).claimTimeout,'1');
  assert.throws(()=>args([...runnerArgs,'--claim-timeout','-1','--','true']));
  checkWorktree(scratch,['safe.cc','deleted.cc']);
  fs.symlinkSync('safe.cc',path.join(scratch,'changed.cc'));
  checkWorktree(scratch, ['safe.cc', 'changed.cc']);
  fs.mkdirSync(path.join(scratch,'directory.cc'));
  assert.throws(()=>checkWorktree(scratch,['directory.cc']));
} finally { fs.rmSync(scratch,{recursive:true,force:true}); }
step('upload checks');
const transfer = fs.mkdtempSync(path.join(os.tmpdir(), 'mini2-transfer-'));
try {
  const repo = fs.realpathSync(fs.mkdirSync(path.join(transfer, 'fixture'), { recursive: true }));
  const env = { ...process.env, DEVBOX_CACHE_DIR: transfer };
  const savedCache = process.env.DEVBOX_CACHE_DIR;
  process.env.DEVBOX_CACHE_DIR = transfer;
  try {
    const git = (...args) => execFileSync('git', ['-C', repo, ...args], { env, stdio: ['ignore', 'pipe', 'ignore'] });
    git('init', '-q');
    git('config', 'user.name', 'Fixture');
    git('config', 'user.email', 'fixture@example.invalid');
    cleanNames.push('a.cc', 'z.txt');
    for (const name of cleanNames) {
      const file = path.join(repo, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, name === '.npmrc' ? 'registry=https://registry.invalid/\n' : '// Fixture source\n');
    }
    cleanNames.push('00-image.data');
    const binary = Buffer.alloc(100);
    fs.writeFileSync(path.join(repo, '00-image.data'), binary);
    git('add', '--all');
    git('commit', '-qm', 'clean source');
    const state = { cancel: 0, children: new Set(), values: [] };
    const temp = fs.mkdtempSync(path.join(transfer, 'snapshot-'));
    const source = await snapshot({ repo, ref: 'HEAD' }, temp, state);
    const bundle = await makeBundle(source, [], state);
    const verify = (commit, file, patchFile) => checkUploads({
      allowed: cleanNames, bundle: file, patchFile, commit,
      temp: fs.mkdtempSync(path.join(transfer, 'verify-')), execute, state,
    });
    await verify(source.commit, bundle);
    const binaryPatch = path.join(transfer, 'alias.patch');
    const session = path.join(repo, 'session.ts');
    fs.writeFileSync(session, binary);
    fs.writeFileSync(binaryPatch, git('diff', '--binary', 'HEAD'));
    await assert.rejects(verify(source.commit, bundle, binaryPatch), {
      message: 'mini2 source content refused: "session.ts" (binary-sensitive-name)',
    });
    git('restore', '--', 'session.ts');

    // Identical bytes under a source name must not exempt the data file.
    for (const name of ['a.cc', 'z.txt']) fs.writeFileSync(path.join(repo, name), memberExpression);
    const sharedBlobPatch = path.join(transfer, 'shared-blob.patch');
    fs.writeFileSync(sharedBlobPatch, git('diff', '--binary', 'HEAD'));
    await assert.rejects(verify(source.commit, bundle, sharedBlobPatch), {
      message: 'mini2 source content refused: "z.txt" (session-token-value)',
    });
    git('restore', '--', 'a.cc', 'z.txt');

    // Scan the saved patch, even if the current source was cleaned afterward.
    const target = path.join(repo, 'session.ts');
    fs.writeFileSync(target, '\0' + marker + '\n');
    const patchFile = path.join(transfer, 'worktree.patch');
    fs.writeFileSync(patchFile, git('diff', '--binary', 'HEAD'));
    git('add', '--all');
    git('commit', '-qm', 'fixture with marker');
    git('revert', '--no-edit', 'HEAD');
    await assert.rejects(verify(source.commit, bundle, patchFile), {
      message: 'mini2 source content refused: "session.ts" (private-key-block)',
    });

    // Make the fixture bundle directly so the earlier devbox gate cannot
    // reject it before this scenario exercises the mini2 upload check.
    const historicalBundle = path.join(transfer, 'history.bundle');
    git('branch', 'export');
    git('bundle', 'create', historicalBundle, 'refs/heads/export');
    await assert.rejects(verify(git('rev-parse', 'HEAD').toString().trim(), historicalBundle), {
      message: 'mini2 source content refused: "session.ts" (private-key-block)',
    });
  } finally {
    if (savedCache === undefined) delete process.env.DEVBOX_CACHE_DIR;
    else process.env.DEVBOX_CACHE_DIR = savedCache;
  }
} finally { fs.rmSync(transfer, { recursive: true, force: true }); }

step('symlinks');
// Exercise the runner's full source pipeline and the remote checkout on fixture data.
const linkTransfer = fs.mkdtempSync(path.join(os.tmpdir(), 'mini2-links-'));
const previousCache = process.env.DEVBOX_CACHE_DIR;
process.env.DEVBOX_CACHE_DIR = linkTransfer;
try {
  const repo = fs.realpathSync(fs.mkdirSync(path.join(linkTransfer, 'fixture'), { recursive: true }));
  const git = (...argv) => execFileSync('git', ['-C', repo, ...argv], { stdio: ['ignore', 'pipe', 'ignore'] });
  git('init', '-q');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'core.symlinks', 'true');
  fs.mkdirSync(path.join(repo, 'src'));
  fs.writeFileSync(path.join(repo, 'src', 'main.swift'), '// Fixture source\n');
  fs.symlinkSync('src', path.join(repo, 'directory.swift'));
  fs.symlinkSync('directory.swift/main.swift', path.join(repo, 'file.swift'));
  fs.symlinkSync('./main.swift', path.join(repo, 'src', 'sibling.swift'));
  git('add', '--all');
  git('commit', '-qm', 'fixture with in-tree symlinks');
  const names = ['src/main.swift', 'directory.swift', 'file.swift', 'src/sibling.swift'];
  const state = { cancel: 0, children: new Set(), values: [] };
  const temp = prefix => fs.mkdtempSync(path.join(linkTransfer, prefix));
  const pack = async ref => {
    const source = await snapshot({ repo, ref, mini2Source: true }, temp('snapshot-'), state);
    const commit = await squashSnapshot(source, state);
    const bundle = await makeBundle(source, [], state);
    return { bundle, commit, patchFile: source.patchFile };
  };
  const verify = (source, allowed = names) => checkUploads({
    ...source, allowed, execute, state, temp: temp('verify-'),
  });
  const replaceLink = (name, target) => {
    const file = path.join(repo, name);
    fs.unlinkSync(file);
    fs.symlinkSync(target, file);
  };
  const refusal = (name, rule) => ({ message: `mini2 symlink refused: "${name}" (${rule})` });
  const outsideAllowlist = refusal('directory.swift', 'path is unsafe or outside the allowlist');
  assert.throws(() => checkAllowlist(['src/main.swift'], [{ name: 'directory.swift', mode: '120000' }], []), outsideAllowlist);
  assert.throws(() => checkAllowlist(names, [], [], ['file.swift']), {
    message: 'mini2 untracked source refused: "file.swift" (only tracked sources are allowed)',
  });
  const treeRows = () => sourceTreeRows(git('ls-tree', '-rz', 'HEAD').toString());
  checkWorktree(repo, names);
  await checkCommittedSymlinks(repo, treeRows());
  const committed = await pack('HEAD');
  await verify(committed);
  await assert.rejects(verify(committed, names.filter(name => name !== 'directory.swift')), outsideAllowlist);

  replaceLink('src/sibling.swift', '../file.swift');
  const pathText = 'staged target.data';
  fs.writeFileSync(path.join(repo, pathText), '// Fixture target\n');
  fs.symlinkSync(pathText, path.join(repo, 'staged.data'));
  git('add', '--', 'staged.data', pathText);
  checkWorktree(repo, [...names, 'staged.data', pathText]);
  const patched = await pack('worktree');
  await verify(patched, [...names, 'staged.data', pathText]);
  const run = temp('checkout-');
  fs.copyFileSync(patched.bundle, path.join(run, 'source.bundle'));
  fs.copyFileSync(patched.patchFile, path.join(run, 'worktree.patch'));
  const checkout = remotePython(`import sys
namespace = {'__name__': 'fixture'}
exec(sys.stdin.read(), namespace)
from pathlib import Path
workspace = namespace['checkout_source'](Path(sys.argv[1]), {
    'commit': sys.argv[2], 'uploads': {'worktree.patch': {}},
})
assert (workspace/'directory.swift').is_symlink() and (workspace/'directory.swift').is_dir()
assert (workspace/'file.swift').is_symlink() and (workspace/'file.swift').is_file()
assert (workspace/'src'/'sibling.swift').is_symlink()
assert (workspace/'src'/'sibling.swift').readlink() == Path('../file.swift')
assert (workspace/'staged.data').is_symlink() and (workspace/'staged.data').is_file()
`, run, patched.commit);
  assert.equal(checkout.status, 0, checkout.stderr);
  git('reset', '--hard', 'HEAD');

  for (const [target, rule] of [
    ['/fixture-outside', 'target must be relative'],
    ['../fixture-outside', 'target escapes tree'],
    ['src/../.env', 'unsafe resolved target path'],
    ['src/line\nfeed', 'invalid target path'],
  ]) {
    replaceLink('file.swift', target);
    assert.throws(() => checkWorktree(repo, names), refusal('file.swift', rule));
    await assert.rejects(verify(await pack('worktree')), refusal('file.swift', rule));
    git('add', '--', 'file.swift');
    git('commit', '-qm', 'fixture with refused symlink');
    await assert.rejects(verify(await pack('HEAD')), refusal('file.swift', rule));
    git('reset', '--hard', 'HEAD^');
  }

  for (const [name, target, rule] of [
    ['file.swift', 'missing/../../fixture', 'target escapes tree'],
    ['src/sibling.swift', '../..', 'target escapes tree'],
    ['file.swift', '.git', 'target enters Git metadata'],
  ]) {
    replaceLink(name, target);
    const source = await pack('worktree');
    const rejected = temp('checkout-refused-');
    fs.copyFileSync(source.bundle, path.join(rejected, 'source.bundle'));
    fs.copyFileSync(source.patchFile, path.join(rejected, 'worktree.patch'));
    const result = remotePython(`import sys
namespace = {'__name__': 'fixture'}
exec(sys.stdin.read(), namespace)
from pathlib import Path
try:
    namespace['checkout_source'](Path(sys.argv[1]), {
        'commit': sys.argv[2], 'uploads': {'worktree.patch': {}},
    })
except RuntimeError as error:
    assert str(error) == sys.argv[3], str(error)
else:
    raise AssertionError('unsafe symlink accepted')
`, rejected, source.commit, refusal(name, rule).message);
    assert.equal(result.status, 0, result.stderr);
    git('restore', '--', name);
  }

  const npmConfig = '.npmrc';
  const npmFile = 'npm/npmrc';
  fs.mkdirSync(path.join(repo, 'npm'));
  fs.writeFileSync(path.join(repo, npmFile), '_password=fixture-only\n');
  fs.symlinkSync(npmFile, path.join(repo, npmConfig));
  git('add', '--', npmFile, npmConfig);
  git('commit', '-qm', 'fixture with npm configuration link');
  const npmNames = [...names, npmFile, npmConfig];
  const npmRefusal = refusal(npmConfig, 'npm configuration must be a regular file');
  for (const name of [npmConfig, '.yarnrc', '.yarnrc.yml']) {
    assert.throws(() => checkAllowlist([...names, name], [{ name, mode: '120000' }], []),
      refusal(name, 'npm configuration must be a regular file'));
  }
  assert.throws(() => checkWorktree(repo, npmNames), npmRefusal);
  const checker = new URL('../lib/devbox-source-check.py', import.meta.url).pathname;
  const npmScan = spawnSync('python3', ['-B', checker, repo, 'HEAD', 'HEAD', '--mini2-source'], { encoding: 'utf8' });
  assert.equal(npmScan.status, 1);
  assert.match(npmScan.stderr, /symlinked npm configuration refused/);
  const invalidOption = spawnSync('python3', ['-B', checker, repo, 'HEAD', 'HEAD', '--unknown'], { encoding: 'utf8' });
  assert.equal(invalidOption.status, 1);
  assert.match(invalidOption.stderr, /unsupported source checker options/);
  git('branch', 'export');
  const npmBundle = path.join(linkTransfer, 'npm.bundle');
  git('bundle', 'create', npmBundle, 'refs/heads/export');
  await assert.rejects(verify({ bundle: npmBundle, commit: git('rev-parse', 'HEAD').toString().trim() }, npmNames), npmRefusal);
  git('reset', '--hard', 'HEAD^');
  for (const form of ['_password=fixture-only', '"_password": fixture-only', "export //registry.invalid/:'_password': fixture-only"]) {
    assert.throws(() => checkSourceContent('config.txt', Buffer.from(form)), /npm-credential/);
  }

  const gradleFile = 'docs/props.txt';
  fs.mkdirSync(path.join(repo, 'docs'));
  fs.writeFileSync(path.join(repo, gradleFile), 'storePassword=fixture-only\n');
  fs.symlinkSync(gradleFile, path.join(repo, 'gradle.properties'));
  git('add', '--', gradleFile, 'gradle.properties');
  const gradleNames = [...names, gradleFile, 'gradle.properties'];
  await assert.rejects(verify(await pack('worktree'), gradleNames), /source content refused: "gradle\.properties"/);
  git('commit', '-qm', 'fixture with Gradle configuration link');
  const gradleRefusal = /source content refused: "gradle\.properties"/;
  await assert.rejects(verify(await pack('HEAD'), gradleNames), gradleRefusal);
  await assert.rejects(checkCommittedSymlinks(repo, treeRows()), gradleRefusal);
  git('reset', '--hard', 'HEAD^');

  fs.symlinkSync('Bearer ' + 'q'.repeat(20), path.join(repo, 'text.data'));
  git('add', '--', 'text.data');
  assert.throws(() => checkWorktree(repo, [...names, 'text.data']), /source content refused: "text\.data" \(bearer-value\)/);
  await assert.rejects(verify(await pack('worktree'), [...names, 'text.data']), /source content refused: "text\.data" \(bearer-value\)/);
  git('reset', '--hard', 'HEAD');

  // The linked directory changes the meaning of the remaining path components.
  replaceLink('src/sibling.swift', '../directory.swift');
  replaceLink('file.swift', 'src/sibling.swift/../../file.swift');
  assert.throws(() => checkWorktree(repo, names), refusal('file.swift', 'target escapes tree'));
  await assert.rejects(verify(await pack('worktree')), refusal('file.swift', 'target escapes tree'));
} finally {
  if (previousCache === undefined) delete process.env.DEVBOX_CACHE_DIR;
  else process.env.DEVBOX_CACHE_DIR = previousCache;
  fs.rmSync(linkTransfer, { recursive: true, force: true });
}

// Deleted history files (W1081: a removed .cxx/hash_key.txt) are neither checked against nor shipped to mini2:
// the upload is one parentless commit of the current tree.
step('squashed upload');
const squash = fs.mkdtempSync(path.join(os.tmpdir(), 'mini2-squash-'));
try {
  const repo = fs.realpathSync(fs.mkdirSync(path.join(squash, 'fixture'), { recursive: true }));
  const env = { ...process.env, DEVBOX_CACHE_DIR: squash };
  const savedCache = process.env.DEVBOX_CACHE_DIR;
  process.env.DEVBOX_CACHE_DIR = squash;
  try {
    const git = (...input) => execFileSync('git', ['-C', repo, ...input], { env, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
    git('init', '-q'); git('config', 'user.name', 'Fixture'); git('config', 'user.email', 'fixture@example.invalid');
    const removed = 'apps/android/app/.cxx/Debug/n5b5e1r2/hash_key.txt';
    assert.equal(safeSourcePath(removed), false);
    fs.mkdirSync(path.join(repo, path.dirname(removed)), { recursive: true });
    fs.writeFileSync(path.join(repo, removed), 'build cache\n');
    fs.writeFileSync(path.join(repo, 'main.swift'), '// Fixture source\n');
    git('add', '--all'); git('commit', '-qm', 'with build cache');
    git('rm', '-q', '--', removed); git('commit', '-qm', 'drop build cache');
    const state = { cancel: 0, children: new Set(), values: [] };
    const temp = fs.mkdtempSync(path.join(squash, 'snapshot-'));
    const source = await snapshot({ repo, ref: 'HEAD' }, temp, state);
    const commit = await squashSnapshot(source, state);
    assert.notEqual(commit, source.commit);
    const bundle = await makeBundle(source, [], state);
    await checkUploads({ allowed: ['main.swift'], bundle, commit, temp: fs.mkdtempSync(path.join(squash, 'verify-')), execute, state });
    const shipped = execFileSync('git', ['bundle', 'list-heads', bundle]).toString();
    assert.match(shipped, new RegExp('^' + commit + ' refs/heads/export'));
    const clone = path.join(squash, 'clone.git');
    execFileSync('git', ['clone', '-q', '--bare', '--branch', 'export', '--', bundle, clone]);
    assert.equal(execFileSync('git', ['-C', clone, 'rev-list', '--count', 'HEAD']).toString().trim(), '1');
    assert.equal(execFileSync('git', ['-C', clone, 'rev-parse', 'HEAD^{tree}']).toString().trim(), git('rev-parse', 'HEAD^{tree}'));
  } finally {
    if (savedCache === undefined) delete process.env.DEVBOX_CACHE_DIR;
    else process.env.DEVBOX_CACHE_DIR = savedCache;
  }
} finally { fs.rmSync(squash, { recursive: true, force: true }); }

step('recovery');
const recovery=fs.mkdtempSync(path.join(os.tmpdir(),'mini2-recovery-'));
try {
  const { directory:out, runId }=claimOutputDirectory(path.join(recovery,'output'));
  const root=path.join(recovery,'resources');
  const slot='mini2-exec-1', by='fixture', generation=randomUUID();
  const candidate={out,by,runId,slot,generation};
  const lease={...candidate,dispatch:'bound',remote_cleanup_required:'1',host:os.hostname(),pid:process.pid,pid_start:'retired-generation'};
  const pending=path.join(root,'mini2-pending',slot), hold=path.join(pending,'hold');
  fs.mkdirSync(hold,{recursive:true});
  fs.writeFileSync(path.join(root,'resources.tsv'),`${slot}\tremote\topen\t-\tMini2 bytedance@Bytedances-Mac-mini.local\n`);
  const write=(file,data)=>fs.writeFileSync(file,JSON.stringify(data));
  write(path.join(hold,'lease.json'),lease);
  write(path.join(pending,'pending.json'),{lease});
  write(path.join(out,'intent.json'),{runId,lease});
  const calls=[];
  let state='missing';
  const runRemote=async (op,data)=>{
    calls.push(op);
    if (op==='inspect') return JSON.stringify([{runId,state,terminal:state==='terminal'?
      {exit:0,cleanupReady:false,failure:'new-surviving-processes'}:null}]);
    assert.equal(op,'clean');
    assert.deepEqual(data,{runId,slot,artifactsVerified:false,neverLaunchedOnly:true});
    return JSON.stringify({runId,clean:true,neverLaunched:true});
  };
  const runControl=(exe,args)=>execute(exe,args,{env:{...process.env,RES_DIR:root}});
  await assert.rejects(reconcileRun(out,by,{candidate:{...candidate,generation:randomUUID()},runRemote,runControl}),/identity mismatch/);
  await assert.rejects(reconcileRun(out,by,{candidate,runRemote,runControl}),{recoveryReason:'no-receipt'});
  state='launched';
  await assert.rejects(reconcileRun(out,by,{candidate,runRemote,runControl}),{recoveryReason:'artifact-request-unknown'});
  state='terminal';
  await assert.rejects(reconcileRun(out,by,{candidate,runRemote,runControl}),{recoveryReason:'cleanup-not-ready'});
  assert.ok(fs.existsSync(hold));
  assert.deepEqual(calls,['inspect','inspect','inspect']);
  state='prepared';
  assert.equal(await reconcileRun(out,by,{candidate,runRemote,runControl}),0);
  assert.equal(fs.existsSync(pending),false);
  const summary=JSON.parse(fs.readFileSync(path.join(out,'summary.json'),'utf8'));
  assert.equal(summary.clean,true);
  assert.equal(summary.autoReconciled,true);
  assert.equal(await reconcileRun(out,by,{runRemote,runControl}),0);
  assert.deepEqual(calls,['inspect','inspect','inspect','inspect','clean']);

  // Dead-owner recovery must cancel this exact launched run before returning
  // its pending generation; ordinary reconciliation above never cancels it.
  fs.mkdirSync(hold,{recursive:true});
  write(path.join(hold,'lease.json'),lease);
  write(path.join(pending,'pending.json'),{lease});
  const stopped=[];
  const stopRemote=async (op,data)=>{
    stopped.push(op);
    if (op==='inspect') {
      assert.deepEqual(data,{runs:[{runId,slot}],probe:false});
      return JSON.stringify([{runId,state:stopped.length===1?'launched':'clean',
        scratch:[],receipt:{runId,clean:true}}]);
    }
    if (op==='request_cancel') {
      assert.deepEqual(data,{runId,slot});
      return JSON.stringify({runId,requested:true});
    }
    assert.equal(op,'collect');
    assert.deepEqual(data,{runId,artifacts:[]});
    return JSON.stringify({receipt:{runId,exit:143}});
  };
  assert.equal(await reconcileRun(out,by,{candidate,stopOwned:true,runRemote:stopRemote,runControl}),0);
  assert.deepEqual(stopped,['inspect','request_cancel','collect','inspect']);
  assert.equal(fs.existsSync(pending),false,'return only the cancelled run\'s pending generation');
} finally { fs.rmSync(recovery,{recursive:true,force:true}); }

// A lost execute reply does not replay the build or conceal the transport error without a receipt.
{
  const runId=randomUUID(), calls=[];
  const error=Object.assign(Error('SSH reply lost'),{exitCode:255});
  const launch=async ()=>{ calls.push('launch'); throw error; };
  const readback=async (op,data)=>{ calls.push(op); assert.deepEqual(data,{runId,artifacts:[]}); };
  await assert.rejects(terminalAfterExecute(launch,readback,runId,{},()=>false),error);
  assert.deepEqual(calls,['launch','collect']);
  calls.length=0;
  await assert.rejects(terminalAfterExecute(launch,readback,runId,{},()=>true),error);
  assert.deepEqual(calls,['launch']);
  const evidence={}, result={receipt:{runId,exit:1}};
  assert.deepEqual(await terminalAfterExecute(launch,async (...args)=>{
    await readback(...args); return JSON.stringify(result);
  },runId,evidence,()=>false),result);
  assert.equal(evidence.executeTransportExit,255);
}

const pendingOutput=fs.mkdtempSync(path.join(os.tmpdir(),'mini2-pending-output-'));
try {
  const {directory:out,runId}=claimOutputDirectory(path.join(pendingOutput,'output'));
  const slot='mini2-exec-1', by='fixture', generation=randomUUID();
  const candidate={out,by,runId,slot,generation};
  const intent=path.join(out,'intent.json');
  const receipt={runId,exit:0,cleanupReady:true};
  const clean={runId,clean:true};
  const artifact={path:'verified/result',size:7,sha256:createHash('sha256').update('fixture').digest('hex')};
  fs.writeFileSync(intent,JSON.stringify({runId,lease:candidate}));
  fs.writeFileSync(path.join(out,'summary.json'),JSON.stringify({runId,clean:false,error:'lost execute reply'}));
  const calls=[];
  let state='missing', content='tampered', directory=true, replyLost=true;
  const runRemote=async (op,data,options)=>{
    calls.push(op);
    if (op==='inspect') {
      assert.deepEqual(data,{runs:[{runId,slot}],probe:false});
      return JSON.stringify([{runId,state,terminal:receipt,...(state==='clean'?{receipt:clean,scratch:[]}:{})}]);
    }
    if (op==='collect') {
      assert.deepEqual(data,{runId,artifacts:[artifact.path]});
      if (directory) throw Object.assign(Error('not a regular file'),{recoveryReason:'artifact-rejected:directory'});
      return JSON.stringify({receipt,artifacts:[artifact]});
    }
    if (op==='fetch') { fs.writeFileSync(options.outputFile,data.file==='build.log'?'fixture log\n':content); return; }
    assert.equal(op,'finish');
    assert.deepEqual(data,{runId,artifactsVerified:true});
    assert.equal(fs.readFileSync(path.join(out,'artifacts',artifact.path),'utf8'),'fixture');
    assert.equal(JSON.parse(fs.readFileSync(path.join(out,'summary.json'),'utf8')).clean,false);
    state='clean';
    if (replyLost) throw Error('lost cleanup reply');
    return JSON.stringify(clean);
  };
  let returned=0;
  const runControl=async (_,args)=>{
    assert.deepEqual(args.slice(2,-1),['return-pending',slot,'--by',by,'--receipt']);
    assert.deepEqual(JSON.parse(fs.readFileSync(args.at(-1),'utf8')),{...clean,generation});
    returned++; return {code:0};
  };
  const run=extra=>reconcileRun(out,by,{candidate,runRemote,runControl,...extra});
  await assert.rejects(run(),/terminal evidence missing/);
  state='terminal';
  await assert.rejects(run(),/original artifact request unknown/);
  assert.deepEqual(calls,['inspect','inspect']);
  fs.writeFileSync(intent,JSON.stringify({runId,lease:candidate,requestedArtifacts:[artifact.path]}));
  await assert.rejects(run({manual:true,noArtifacts:true}),/cannot waive/);
  await assert.rejects(run(),{recoveryReason:'artifact-rejected:directory'});
  directory=false;
  await assert.rejects(run(),/artifact retention mismatch/);
  assert.equal(returned,0);
  assert.ok(!calls.includes('finish'));
  content='fixture';
  await assert.rejects(run(),/lost cleanup reply/);
  assert.equal(returned,0);
  replyLost=false;
  assert.equal(await run(),0);
  assert.equal(returned,1);
  assert.deepEqual(calls.slice(-2),['finish','inspect']);
  assert.equal(JSON.parse(fs.readFileSync(path.join(out,'summary.json'),'utf8')).autoReconciled,true);
} finally { fs.rmSync(pendingOutput,{recursive:true,force:true}); }

const waiverOutput=fs.mkdtempSync(path.join(os.tmpdir(),'mini2-waiver-output-'));
const owner='9850afbb-edd7-492b-b885-913ccbf40020';
const ownerKeys=['ORCHESTRATOR_OWNER','CODEX_WORKER_OWNER','CODEX_WORKER_NAME','CODEX_WORKER_TASK_DIR'];
const savedOwner=Object.fromEntries(ownerKeys.map(k=>[k,process.env[k]]));
try {
  assert.throws(()=>requireWaiverOwner({}),/rules owner session/);
  assert.throws(()=>requireWaiverOwner({ORCHESTRATOR_OWNER:owner,CODEX_WORKER_NAME:'fixture'}),/not a worker/);
  for (const field of ownerKeys) delete process.env[field];
  process.env.ORCHESTRATOR_OWNER=owner;  // Synthetic owner-session fixture, no live state.
  const {directory:out,runId}=claimOutputDirectory(path.join(waiverOutput,'output'));
  const slot='mini2-exec-1', by='fixture', generation=randomUUID();
  const candidate={out,by,runId,slot,generation};
  fs.writeFileSync(path.join(out,'intent.json'),JSON.stringify({runId,lease:candidate,requestedArtifacts:['old-directory']}));
  fs.writeFileSync(path.join(out,'summary.json'),JSON.stringify({runId,clean:false}));
  const boot='fixture-boot', reason='Owner confirmed superseded output is not needed';
  const terminal={exit:0,cleanupReady:true,failure:null,boot};
  let state='launched', readbackClear=false, cleaned, returned=0;
  const commands=[];
  const runRemote=async (op,data)=>{
    commands.push(op);
    if (op==='inspect') return JSON.stringify([{runId,state,terminal:state==='launched'?null:terminal,
      receipt:cleaned,boot,sameBoot:true,scratch:readbackClear?[]:['work'],openFiles:{status:'clear'},
      recorded:{leader:{alive:false},supervisor:{alive:false}}}]);
    assert.equal(op,'waive_cleanup');
    assert.equal(data.boot,boot); assert.equal(data.runId,runId); assert.equal(data.slot,slot);
    const waiver=JSON.parse(fs.readFileSync(path.join(out,'artifact-waiver.json'),'utf8'));
    assert.deepEqual(data.waiver,waiver); assert.equal(waiver.reason,reason);
    assert.equal(waiver.approver,owner); assert.ok(Number.isFinite(Date.parse(waiver.at)));
    cleaned={runId,clean:true,artifactWaiver:waiver}; state='clean';
    return JSON.stringify(cleaned);
  };
  const runControl=async (_,args)=>{
    assert.deepEqual(args.slice(2,-1),['return-pending',slot,'--by',by,'--receipt']);
    const proof=JSON.parse(fs.readFileSync(args.at(-1),'utf8'));
    assert.equal(proof.generation,generation); assert.deepEqual(proof.artifactWaiver,cleaned.artifactWaiver);
    assert.deepEqual(proof.waiverReadback.scratch,[]); returned++; return {code:0};
  };
  const req=extra=>reconcileRun(out,by,{candidate,runRemote,runControl,...extra});
  await assert.rejects(req({waiverReason:''}),/nonempty/);
  await assert.rejects(req({waiverReason:reason}),/clean terminal/);
  assert.deepEqual(commands,['inspect']);
  state='terminal';
  await assert.rejects(req({waiverReason:reason}),/independent waiver cleanup readback failed/);
  assert.equal(returned,0);
  await assert.rejects(req(),{recoveryReason:'owner-waiver-pending'});
  await assert.rejects(req({waiverReason:'different approval'}),/does not match this approval/);
  readbackClear=true;
  assert.equal(await req({waiverReason:reason}),0);
  assert.equal(returned,1);
  assert.deepEqual(commands.slice(-3),['inspect','waive_cleanup','inspect']);
} finally {
  for (const key of ownerKeys) {
    if (savedOwner[key]===undefined) delete process.env[key]; else process.env[key]=savedOwner[key];
  }
  fs.rmSync(waiverOutput,{recursive:true,force:true});
}

// VAK W1142: a run that failed during preparation (remote `git apply` 128) has no receipt; manual reconcile
// cleans the never-launched run and returns the lease instead of failing on collect.
const prepFail=fs.mkdtempSync(path.join(os.tmpdir(),'mini2-prepfail-'));
try {
  const { directory:out, runId }=claimOutputDirectory(path.join(prepFail,'output'));
  const root=path.join(prepFail,'resources');
  const slot='mini2-exec-1', by='fixture', generation=randomUUID();
  const lease={out,by,runId,slot,generation,dispatch:'bound',remote_cleanup_required:'1'};
  const pending=path.join(root,'mini2-pending',slot), hold=path.join(pending,'hold');
  fs.mkdirSync(hold,{recursive:true});
  fs.writeFileSync(path.join(root,'resources.tsv'),`${slot}\tremote\topen\t-\tMini2 bytedance@Bytedances-Mac-mini.local\n`);
  const write=(file,data)=>fs.writeFileSync(file,JSON.stringify(data));
  write(path.join(hold,'lease.json'),lease);
  write(path.join(pending,'pending.json'),{lease});
  write(path.join(out,'intent.json'),{runId,lease});
  write(path.join(out,'summary.json'),{runId,clean:false,error:'mini2 execute failed (exit 1)'});
  const calls=[];
  const runControl=(exe,args)=>execute(exe,args,{env:{...process.env,RES_DIR:root}});
  let launched=true;
  const runRemote=async (op,data)=>{
    calls.push(op);
    if (op==='collect') throw Error('mini2 collect failed (exit 1); inspect named masked operation log');
    if (op==='inspect') {
      assert.deepEqual(data,{runs:[{runId,slot}],probe:false});
      return JSON.stringify([{runId,state:'missing'}]);
    }
    assert.equal(op,'clean'); assert.deepEqual(data,{runId,artifactsVerified:false,neverLaunchedOnly:true});
    if (launched) throw Error('retained: cleanup unproved');
    return JSON.stringify({runId,clean:true,neverLaunched:true});
  };
  await assert.rejects(reconcileRun(out,by,{runRemote,runControl}),/mini2 collect failed/);
  assert.ok(fs.existsSync(hold));
  launched=false;
  assert.equal(await reconcileRun(out,by,{runRemote,runControl}),0);
  assert.equal(fs.existsSync(pending),false);
  const summary=JSON.parse(fs.readFileSync(path.join(out,'summary.json'),'utf8'));
  assert.equal(summary.clean,true); assert.equal(summary.neverLaunched,true);
  assert.deepEqual(calls,['collect','clean','inspect','collect','clean']);
} finally { fs.rmSync(prepFail,{recursive:true,force:true}); }

// A queued claim shows its reason while it still waits, and its final error stays one line.
{
  const {showWaiting}=await import('../mini2-run.mjs'), shown=[], original=console.error;
  let result;
  console.error=line=>shown.push([line,result===undefined]);
  try {
    result=await execute('python3',['-c','import sys; print("mini2: waiting: load, needs 8 cores",file=sys.stderr); print("mini2: mini2 admission closed: load",file=sys.stderr); sys.exit(2)'],{interceptStderr:showWaiting});
  } finally { console.error=original; }
  assert.deepEqual(shown,[['mini2-run: waiting: load, needs 8 cores',true]]);
  assert.equal(result.stderr,'mini2: mini2 admission closed: load\n');
}

// A refused simulator boot names the setting that the caller's own entry point accepts.
{
  const {printSimBootHint}=await import('../mini2-run.mjs'), shown=[], original=console.error;
  console.error=line=>shown.push(line);
  try {
    printSimBootHint({exit:64},{purpose:'unsigned Darwin build'});
    printSimBootHint({exit:64,simBootRefused:true},{purpose:'unsigned Darwin build'});
    printSimBootHint({exit:64,simBootRefused:true},{purpose:'full-package build'});
  } finally { console.error=original; }
  assert.equal(shown.length,2);
  assert.match(shown[0],/^mini2-run: .*--sim-boot cold .*--sim-boot warm .*--need xcode-ios-sim-compile/);
  assert.match(shown[1],/^heavy-build: .*HEAVY_BUILD_SIM_BOOT=cold .*HEAVY_BUILD_SIM_BOOT=warm .*HEAVY_BUILD_NEED=xcode-ios-sim-compile/);
}

for(const file of ['test_bytecode.py','test_mini2_link.py','test_mini2_control.py','test_mini2_remote.py','test_local_control.py','test_dynamic_fix.py','test_host_samples.py','test_placement.py']) {
  step(file);
  const result=spawnSync('python3',['-B','scripts/test/fixtures/stall-dump.py','150','scripts/res/test/'+file,'-v'],{stdio:['ignore','pipe','pipe'],encoding:'utf8',timeout:170000,killSignal:'SIGKILL'});
  assert.equal(result.status,0,file+': '+(result.error?.message??'')+'\n'+result.stdout+result.stderr);
}
step('output-shapes.mjs');
const shapes=spawnSync('node',['scripts/res/test/output-shapes.mjs'],{stdio:['ignore','pipe','pipe'],encoding:'utf8',timeout:170000,killSignal:'SIGKILL'});
assert.equal(shapes.status,0,(shapes.error?.message??'')+shapes.stdout+shapes.stderr);
step('snapshot');
console.log('PASS mini2 transport, admission, alarm, identity and cleanup contracts');
// Round-2 review SHOULD 1: ordinary source using _password/_authToken identifiers crosses; npm-style data files do not.
{
  const { checkSourceContent: scan } = await import('../lib/mini2-source.mjs');
  for (const [name, text] of [['Login.swift', '    _password = State(initialValue: password)\n'], ['form.ts', '  _password: string;\n'], ['x.js', '  _authToken: token,\n']])
    scan(name, Buffer.from(text));
  assert.throws(() => scan('npm/npmrc', Buffer.from('_password=c2VjcmV0UGFzczEyMzQ=\n')), /npm-credential/);
}
// An npm credential whose whole value is one environment or CI variable reference is not a secret.
{
  const { configContentFindings } = await import('../lib/devbox-transfer-check.mjs');
  const file = 'pipelines/publish.yaml', scan = (text, options) => checkSourceContent(file, Buffer.from(text), options);
  const literal = 'fake' + 'Literal00', key = '_auth' + 'Token';
  const keys = [key, '_auth', '_pass' + 'word', '//registry.invalid/:' + key, '//registry.invalid/:_pass' + 'word', "'//registry.invalid/:" + key];
  const references = ['$FAKE_NAME', '${FAKE_NAME}', '${{ secrets.FAKE_NAME }}', '${{env.FAKE_NAME}}'];
  for (const name of keys) for (const reference of references) {
    for (const value of [reference, `"${reference}"`, `'${reference}'`, ` ${reference}`]) {
      for (const tail of ['', '\n', '\r\n', "'", "' \\\n  && echo done\n", ' \\\n', ';\n', "' &&\n", '" | \\\n', ' \t\n']) {
        const text = `steps:\n  ${name}=${value}${tail}`;
        assert.doesNotThrow(() => scan(text), text);
        assert.doesNotThrow(() => scan(text, { snapshot: true }), text);
        assert.deepEqual(configContentFindings(file, Buffer.from(text)), [], text);
      }
    }
  }
  const refused = [literal, `"${literal}"`, `${literal}$FAKE_NAME`, `$FAKE_NAME-${literal}`, `\${FAKE_NAME}${literal}`,
    `$FAKE_NAME''${literal}`, `$FAKE_NAME ${literal}`, `$FAKE_NAME; ${literal}`, `$FAKE_NAME$FAKE_OTHER`,
    `\${FAKE_NAME:-${literal}}`, `\${FAKE_NAME:=${literal}}`, `\${FAKE_NAME-${literal}}`, '${FAKE_NAME:-}',
    '$(fake-command)', '"$(fake-command)"', '`fake-command`', `$FAKE_NAME\\\n${literal}`, `"$FAKE_NAME"\\\n${literal}`,
    "${{ '" + literal + "' }}", `\${{ secrets.FAKE_NAME || '${literal}' }}`, `\${{ secrets.FAKE_NAME }}${literal}`, '$1', '$', '${}'];
  for (const name of keys) {
    for (const value of refused) assert.throws(() => scan(`  ${name}=${value}\n`), /\(npm-credential(?:-config)?\)$/, `${name}=${value}`);
    for (const lines of [['$FAKE_NAME', literal], [literal, '$FAKE_NAME']]) {
      assert.throws(() => scan(lines.map(value => `  ${name}=${value}\n`).join('')), /\(npm-credential(?:-config)?\)$/);
    }
  }
}

// Exercise the format-1 gate, transfer bytes and relocation against the embedded remote helper.
const offline = fs.mkdtempSync(path.join(os.tmpdir(), 'mini2-offline-'));
try {
  const { prepareSnapshot, snapshotNameFinding, sweepSnapshot, validateSnapshotManifest } = await import('../lib/mini2-snapshot.mjs');
  for (const name of benignNames) assert.equal(snapshotNameFinding(name, 'file'), undefined, name);
  for (const name of ['auth_token', 'Session data', 'sessionStore.json', 'sso.data']) {
    assert.ok(snapshotNameFinding(name, 'file'), name);
  }
  for (const name of ['sso', 'oauth', 'api-keys', 'session', 'token', 'Session.bundle']) {
    assert.equal(snapshotNameFinding(name, 'directory'), undefined, name);
    assert.equal(snapshotNameFinding(name + '/ordinary.data', 'file'), undefined, name);
  }
  for (const name of ['CredentialStore', 'CookieDirectory', 'SecretStore', 'PasswordStore', 'PasswdStore',
    'signing', 'KeyStore', 'KeyChain', '.env', '.ENV.production', 'auth', '.auth', '.gnupg', '.netrc', '.npmrc',
    'Session Storage', 'Local Storage', 'IndexedDB', 'Cookies', 'Login Data']) {
    assert.equal(snapshotNameFinding(name, 'directory'), undefined, name);
    assert.equal(snapshotNameFinding(name + '/ordinary.ts', 'file'), undefined, name);
    assert.equal(snapshotNameFinding(name + '/nested/ordinary.json', 'file'), 'restricted configuration directory', name);
  }
  for (const name of ['apikey', 'accesstoken.json', 'authtoken', 'mytoken.txt', 'sessionid', 'prefixRefreshKeys.dat']) {
    assert.ok(snapshotNameFinding(name, 'file'), name);
    assert.equal(safeSourcePath(name), false, name);
    assert.equal(snapshotNameFinding(name + '.ts', 'file'), undefined, name);
    assert.equal(safeSourcePath(name + '.ts'), true, name);
  }
  for (const name of ['Login Data', 'Cookies', 'Web Data']) {
    assert.equal(snapshotNameFinding('Default/' + name, 'file'), 'browser profile filename', name);
  }
  for (const name of ['LensOneKeyHDR.model', 'HMDSession.model', 'VESession.backup', 'VEScanSession.a']) {
    assert.equal(snapshotNameFinding(name, 'file'), undefined, name);
    assert.ok(snapshotNameFinding(name, 'symlink'), name);
    assert.equal(safeSourcePath(name), false, name);
  }
  for (const ext of ['h', 'm', 'mm', 'swift', 'c', 'cc', 'cpp', 'js', 'ts', 'java', 'kt']) {
    assert.equal(snapshotNameFinding('CookieJar.' + ext, 'file'), undefined);
  }
  assert.equal(snapshotNameFinding('CookieJar.h', 'symlink'), undefined);
  assert.equal(safeSourcePath('CookieJar.h'), false);
  for (const name of ['.netrc', '.npmrc', '.yarnrc', '.yarnrc.yml', '.yarnrc.fixture', '.pypirc', '.git-credentials',
    'test.p12', 'test.pfx', 'test.mobileprovision', 'test.keychain-db',
    'test.pem', 'test.key', 'private-key.txt', '.env.local', 'CookieJar.data', '.ssh/config', '.git/config']) {
    assert.ok(snapshotNameFinding('ordinary/' + name, 'file'), name);
  }
  for (const name of ['id_rsa.pub', 'id_ed25519.fixture', 'id_ecdsa', 'id_ecdsa.pub', 'id_dsa', 'id_dsa.old']) {
    assert.equal(snapshotNameFinding('ordinary/' + name, 'file'), 'reserved configuration filename', name);
    assert.equal(safeSourcePath('ordinary/' + name), false, name);
  }
  const source = path.join(offline, 'source');
  const tree = path.join(source, 'tree');
  const manifest = path.join(source, 'snapshot.json');
  const state = { cancel: 0, children: new Set(), values: [] };
  const sha = bytes => createHash('sha256').update(bytes).digest('hex');
  const entries = {};
  const persist = (fields = {}) => {
    const bytes = JSON.stringify({ format: 1, status: 'candidate', gaps: [], entries, ...fields });
    fs.writeFileSync(manifest, bytes);
    return sha(bytes);
  };
  const put = (name, bytes, mode = 0o644) => {
    fs.writeFileSync(path.join(tree, name), bytes, { mode });
    fs.chmodSync(path.join(tree, name), mode);
    entries[name] = { kind: 'file', bytes: Buffer.byteLength(bytes), sha256: sha(bytes), mode };
  };
  const link = (name, target) => {
    fs.symlinkSync(target, path.join(tree, name));
    entries[name] = { kind: 'symlink', target, bytes: 0, sha256: sha(target) };
  };
  const drop = name => {
    fs.unlinkSync(path.join(tree, name));
    delete entries[name];
  };
  fs.mkdirSync(path.join(tree, 'Pods'), { recursive: true, mode: 0o700 });
  entries.Pods = { kind: 'directory', mode: 0o700, bytes: 0 };
  put('Pods/compile.sh', '#!/bin/sh\nprintf fixture\\n\n', 0o755);
  put('Pods/' + 'ó'.repeat(120), '');
  link('compile', 'Pods/compile.sh');
  link('Pods/alias', '../compile');
  const options = ['--by', 'fixture', '--project', 'fixture', '--task', 'fixture'];
  const pin = persist();
  const accepted = ['--snapshot', manifest, '--snapshot-sha256', pin];
  assert.equal(args([...options, ...accepted, '--', 'true']).snapshotSha256, pin);
  const settingArgs = [
    '--build-setting', 'GCC_TREAT_WARNINGS_AS_ERRORS=YES',
    '--build-setting', 'OTHER_CFLAGS=-DNAME=a=b -I/path with spaces',
    '--build-setting', 'GCC_TREAT_WARNINGS_AS_ERRORS=NO',
    '--build-setting', 'WARNING_CFLAGS=',
  ];
  const buildSettings = args([...options, ...accepted, ...settingArgs, '--', 'xcodebuild build']).buildSettings;
  assert.deepEqual(buildSettings, {
    GCC_TREAT_WARNINGS_AS_ERRORS: 'NO',
    OTHER_CFLAGS: '-DNAME=a=b -I/path with spaces',
    WARNING_CFLAGS: '',
  });
  for (const setting of ['NO_EQUALS', '=value', '0SETTING=1', 'Lower=1', 'INVALID-NAME=1', 'SETTING\n=1']) {
    assert.throws(() => args([...options, ...accepted, '--build-setting', setting, '--', 'true']), /requires NAME=VALUE/);
  }
  for (const name of ['CODE_SIGNING_ALLOWED', 'CODE_SIGN_IDENTITY', 'OTHER_CODE_SIGN_FLAGS',
    'PROVISIONING_PROFILE_SPECIFIER', 'DEVELOPMENT_TEAM', 'PRODUCT_BUNDLE_IDENTIFIER',
    'DERIVED_DATA_PATH', 'CONFIGURATION_BUILD_DIR', 'SYMROOT', 'OBJROOT', 'DSTROOT',
    'BUILD_ROOT', 'CLANG_MODULE_CACHE_PATH', 'XCODE_XCCONFIG_FILE']) {
    assert.throws(() => args([...options, ...accepted, '--build-setting', name + '=value', '--', 'true']),
      new RegExp('cannot override ' + name));
  }
  for (const extra of [['--repo', source], ['--ref', 'HEAD'], ['--allowlist', manifest]]) {
    assert.throws(() => args([...options, ...accepted, ...extra, '--', 'true']), /exclusive/);
  }
  assert.throws(() => args([...options, '--snapshot', manifest, '--', 'true']), /required together/);
  const prepare = (pin = persist()) => prepareSnapshot({ snapshot: manifest, snapshotSha256: pin },
    fs.mkdtempSync(path.join(offline, 'pack-')), execute, state);
  const staged = await prepare(pin);
  assert.deepEqual((await prepare(pin)).evidence, staged.evidence);
  assert.equal(staged.evidence.entryCount, 5);
  assert.equal(staged.evidence.tarSha256, sha(fs.readFileSync(staged.uploads['snapshot.tar'])));
  const run = fs.mkdtempSync(path.join(offline, 'relocated-'));
  for (const [name, file] of Object.entries(staged.uploads)) fs.copyFileSync(file, path.join(run, name));
  const remoteCheck = (body, input = staged.evidence, root = run) => remotePython(`
import sys, json
from pathlib import Path
scope = {'__name__': 'fixture'}
exec(sys.stdin.read(), scope)
run = Path(sys.argv[1])
evidence = json.loads(sys.argv[2])
${body}
`, root, JSON.stringify(input));
  const relocated = remoteCheck(`
work = scope['unpack_snapshot'](run, evidence)
assert (work/'compile').readlink() == Path('Pods/compile.sh')
assert (work/'Pods'/'alias').resolve() == (work/'Pods'/'compile.sh').resolve()
assert (work/'Pods'/'compile.sh').stat().st_mode & 0o777 == 0o755
assert (work/'Pods'/'compile.sh').read_bytes().startswith(b'#!/bin/sh')
`);
  assert.equal(relocated.status, 0, relocated.stderr);
  assert.match(fs.readFileSync(path.join(run, 'work', 'compile'), 'utf8'), /fixture/);
  if (process.platform === 'darwin') {
    step('sandboxed launch');
    const checkedLaunch = remoteCheck(`
import errno, os, shlex, shutil, socket, subprocess
from unittest.mock import patch

fixture_home = run/'setup path'
fixture_home.mkdir()
(fixture_home/'.mini2-env.sh').write_text('export MINI2_FIXTURE_SETUP=ready\\n')
scope['metrics'] = lambda: dict(load5=0, availableGiB=32, pressure=1, freeGiB=100)
scope['checkout_source'] = lambda root, _data: root/'work'
with socket.socket() as listener, patch.object(Path, 'home', return_value=fixture_home):
    listener.bind(('127.0.0.1', 0))
    listener.listen()
    probe = """
import errno, os, socket, subprocess, sys
assert os.environ['MINI2_FIXTURE_SETUP'] == 'ready'
snapshot = sys.argv[1] == 'snapshot'
try:
    with socket.create_connection(('127.0.0.1', PORT), timeout=2):
        connected = True
except OSError as error:
    assert error.errno in (errno.EACCES, errno.EPERM), error
    connected = False
assert connected != snapshot, 'unexpected TCP result'
try:
    resolved = bool(socket.getaddrinfo('example.com.', 443))
except socket.gaierror:
    resolved = False
assert resolved != snapshot, 'unexpected DNS result'
if snapshot:
    result = subprocess.run(['/usr/bin/sandbox-exec', '-p', '(version 1)(allow default)', '/usr/bin/true'])
    assert result.returncode != 0, 'nested sandbox unexpectedly succeeded'
""".replace('PORT', str(listener.getsockname()[1]))
    for source in ('git', 'snapshot'):
        target = run/source
        target.mkdir()
        if source == 'git':
            (target/'work').mkdir()
        else:
            for file in ('snapshot.json', 'snapshot.tar'):
                shutil.copyfile(run/file, target/file)
        scope['location'] = lambda _run_id: target
        data = dict(runId=source, diskGiB=2, timeoutSec=20,
                    command=shlex.join(['/usr/bin/python3', '-B', '-c', probe, source]))
        data.update(dict(commit='fixture') if source == 'git' else dict(snapshot=evidence))
        if source == 'snapshot':
            data['buildSettings'] = ${JSON.stringify(buildSettings)}
        (target/'intent.json').write_text(json.dumps(data))
        scope['execute_owned'](data)
        receipt = json.loads((target/'receipt.json').read_text())
        assert receipt['exit'] == 0, (target/'build.log').read_text()
        if source == 'snapshot':
            assert receipt['buildSettings'] == data['buildSettings']
            assert receipt['networkProbes'] == dict(tcp='denied', dns='denied')
            assert receipt['nestedSandboxDenied'] is True
        else:
            assert 'networkProbes' not in receipt
            assert 'buildSettings' not in receipt
`);
    assert.equal(checkedLaunch.status, 0, checkedLaunch.stderr);
  }
  step('snapshot refusals');
  const corrupt = fs.mkdtempSync(path.join(offline, 'corrupt-'));
  fs.copyFileSync(staged.uploads['snapshot.json'], path.join(corrupt, 'snapshot.json'));
  const tar = fs.readFileSync(staged.uploads['snapshot.tar']);
  tar[100] ^= 1;
  fs.writeFileSync(path.join(corrupt, 'snapshot.tar'), tar);
  const remoteRefusal = remoteCheck("scope['unpack_snapshot'](run, evidence)", staged.evidence, corrupt);
  assert.equal(remoteRefusal.status, 1);
  assert.match(remoteRefusal.stderr, /tar SHA-256 mismatch/);

  const hardLinkTar = fs.mkdtempSync(path.join(offline, 'hard-link-tar-'));
  fs.copyFileSync(staged.uploads['snapshot.json'], path.join(hardLinkTar, 'snapshot.json'));
  fs.copyFileSync(staged.uploads['snapshot.tar'], path.join(hardLinkTar, 'original.tar'));
  const hardLinkRefusal = remoteCheck(`
import hashlib, tarfile
with tarfile.open(run/'original.tar') as original, tarfile.open(run/'snapshot.tar', 'x') as archive:
    for item in original:
        if item.isfile() and item.size == 0:
            item.type = tarfile.LNKTYPE
            item.linkname = 'Pods/compile.sh'
            archive.addfile(item)
        else:
            archive.addfile(item, original.extractfile(item) if item.isfile() else None)
raw = (run/'snapshot.tar').read_bytes()
evidence.update(tarBytes=len(raw), tarSha256=hashlib.sha256(raw).hexdigest())
scope['unpack_snapshot'](run, evidence)
`, staged.evidence, hardLinkTar);
  assert.equal(hardLinkRefusal.status, 1);
  assert.match(hardLinkRefusal.stderr, /tar entry type, mode or target mismatch/);

  assert.throws(() => validateSnapshotManifest(path.join(source, '.netrc'), pin, 12), /expected a file named snapshot.json/);
  await assert.rejects(prepare('0'.repeat(64)), /manifest SHA-256 mismatch/);
  for (const fields of [{ gaps: [{}] }, { status: 'incomplete' }]) {
    await assert.rejects(prepare(persist(fields)), /zero gaps/);
  }
  assert.throws(() => validateSnapshotManifest(manifest, persist(), 1e-10), /size cap/);
  fs.writeFileSync(path.join(tree, 'extra'), '');
  await assert.rejects(prepare(), /extra.*extra entry/);
  fs.unlinkSync(path.join(tree, 'extra'));
  fs.writeFileSync(path.join(tree, 'Pods', 'compile.sh'), 'x'.repeat(entries['Pods/compile.sh'].bytes));
  await assert.rejects(prepare(), /compile\.sh.*SHA-256/);
  put('Pods/compile.sh', '#!/bin/sh\nprintf fixture\\n\n', 0o755);

  for (const [target, reason] of [
    ['../outside', /escapes tree/],
    ['/tmp/outside', /must be relative/],
    ['.git/../Pods/compile.sh', /Git metadata/],
    ['Pods/alias/../../compile', /target escapes tree|non-directory/],
  ]) {
    link('invalid', target);
    await assert.rejects(prepare(), reason);
    drop('invalid');
  }
  const fifo = 'Pods/fifo';
  put(fifo, '');
  fs.unlinkSync(path.join(tree, fifo));
  execFileSync('mkfifo', [path.join(tree, fifo)]);
  await assert.rejects(prepare(), /Pods\/fifo.*type or mode mismatch/);
  drop(fifo);

  const hardLink = 'Pods/hard-link.sh';
  fs.linkSync(path.join(tree, 'Pods/compile.sh'), path.join(tree, hardLink));
  entries[hardLink] = { ...entries['Pods/compile.sh'] };
  const hardLinkStage = await prepare();
  const hardLinkRun = fs.mkdtempSync(path.join(offline, 'hard-link-source-'));
  for (const [name, file] of Object.entries(hardLinkStage.uploads)) fs.copyFileSync(file, path.join(hardLinkRun, name));
  const hardLinkRelocated = remoteCheck(`
work = scope['unpack_snapshot'](run, evidence)
original, duplicate = work/'Pods/compile.sh', work/'Pods/hard-link.sh'
assert original.read_bytes() == duplicate.read_bytes()
assert original.stat().st_ino != duplicate.stat().st_ino
`, hardLinkStage.evidence, hardLinkRun);
  assert.equal(hardLinkRelocated.status, 0, hardLinkRelocated.stderr);
  drop(hardLink);

  link('intermediate', '.GIT/hidden');
  link('through-intermediate', 'intermediate');
  const linkRefusal = remoteCheck(`
scope['snapshot_link'](Path(evidence), 'through-intermediate')
`, tree);
  assert.equal(linkRefusal.status, 1);
  assert.match(linkRefusal.stderr, /through-intermediate.*symlink enters Git metadata/);
  drop('through-intermediate');
  drop('intermediate');

  put('Pods/fixture.swift', Buffer.from('pass' + 'word="' + '0'.repeat(12) + '"'));
  await assert.rejects(prepare(), /Pods\/fixture\.swift.*content refused|content refused.*Pods\/fixture\.swift/);
  drop('Pods/fixture.swift');
  for (const content of [
    'https://' + 'fixture-user' + '@code.byted.org/team/repo',
    'https://code.byted.org/team/repo?ref=develop&access_' + 'token=fixture',
    'https://code.byted.org/team/repo?access_' + 'token=fixture',
  ]) {
    put('Pods/fixture.txt', content);
    await assert.rejects(prepare(), /fixture\.txt.*code-host-/);
    drop('Pods/fixture.txt');
  }
  put('Pods/archive.a', Buffer.from('\0fixture\0' + marker + '\0', 'latin1'));
  await assert.rejects(prepare(), /archive\.a/);
  drop('Pods/archive.a');
  fs.mkdirSync(path.join(tree, 'CookieDirectory'), { mode: 0o700 });
  entries.CookieDirectory = { kind: 'directory', mode: 0o700, bytes: 0 };
  put('CookieDirectory/CookieJar.h', '/* fixture source */');
  link('CookieAlias.h', 'CookieDirectory/CookieJar.h');
  await prepare();
  for (const name of ['CookieDirectory/CookieJar.h', 'HMDSession.model']) {
    put(name, Buffer.from('pass' + 'word="' + '0'.repeat(12) + '"'));
    await assert.rejects(prepare(), /content refused/);
    if (name === 'CookieDirectory/CookieJar.h') put(name, '/* fixture source */');
    else drop(name);
  }
  const synthetic = 'Q9'.repeat(12);
  const letters = 'nBVxQmWDafCzPRkNgHLuEsJt';
  const netrc = `machine service.invalid login fixture password ${synthetic}\n`;
  const cookieHeader = '# Netscape HTTP Cookie File\n';
  const cookieRow = `.example.invalid\tTRUE\t/\tTRUE\t0\tsessionid\t${synthetic}\n`;
  const gradle = `storeFile=release.jks\nstorePassword=${synthetic}\nkeyAlias=rel\nkeyPassword=${synthetic}\n`;
  const aws = `[default]\naws_access_key_id = ${synthetic}\naws_secret_access_key = ${synthetic}\n`;
  const textSession = `session = "${letters}"`;
  assert.throws(() => checkSourceContent('data/session.txt', Buffer.from(textSession), { snapshot: true }), /session-token-value/);
  // Replay every probe2 case through actual snapshot preparation, not just its extension-routed scanner.
  for (const [name, body, rule = 'unsafe input path: restricted configuration directory'] of [
    ['signing/release.properties', gradle],
    ['keystore/release.properties', `storePassword=${synthetic}\n`],
    ['credentials/aws', aws],
    ['credentials/aws.ini', `[default]\naws_secret_access_key = ${synthetic}\n`],
    ['secrets/netrc.txt', netrc],
    ['.env/production', `DB_PASS=${synthetic}\nAPP_KEY=base64:${synthetic}\n`],
    ['auth/state.txt', cookieHeader + cookieRow],
    ['secrets/docker.json', JSON.stringify({ auths: { 'registry.invalid': { auth: synthetic + '==' } } })],
    ['secrets/pypi.cfg', `[pypi]\nusername = __token__\npassword = ${synthetic}\n`],
    ['Default/Session Storage/000003.log', `\0SQLite format 3\x01${letters}`],
    ['data/session.txt', textSession, 'unsafe input path: sensitive name requires source or approved text format'],
    ['data/x.json', JSON.stringify({ token: letters + 'Ay' }), 'session-token-value'],
    // Exercise the content rules under ordinary names, independently of the parent restrictions.
    ['data/payload.txt', textSession, 'session-token-value'],
    ['data/payload', aws, 'aws-shared-credentials'],
    ['data/payload', `aws_secret_access_key = ${synthetic}\n`, 'aws-shared-credentials'],
    ['data/payload', 'aws_session_token = fixture\n', 'aws-shared-credentials'],
    ['data/payload', netrc, 'netrc-password'],
    ['data/payload', `machine service.invalid\n  login fixture\n  password ${synthetic}\n`, 'netrc-password'],
    ['data/payload', 'machine other.invalid login fixture ' + netrc, 'netrc-password'],
    ['data/payload', `default login fixture password ${synthetic}`, 'netrc-password'],
    ['data/payload', `  signing.password = ${synthetic}`, 'gradle-signing-property'],
    ['data/payload', `  signing.secretKeyRingFile: ${synthetic}`, 'gradle-signing-property'],
    ['data/payload', cookieHeader, 'netscape-cookie-jar'],
    ['data/payload', cookieRow, 'netscape-cookie-row'],
    ['data/payload', '#HttpOnly_' + cookieRow, 'netscape-cookie-row'],
    ['data/payload', gradle, 'gradle-signing-password'],
    ['data/payload.cpp', `keyPassword = ${synthetic}\n`, 'gradle-signing-password'],
    ['data/payload', `storepassword=${synthetic}\n`, 'gradle-signing-password'],
    ['data/payload', `session = "${letters}.more"`, 'session-token-value'],
    ['data/payload', `session = start.${letters}-more`, 'session-token-value'],
  ]) {
    const parents = [];
    for (let parent = path.posix.dirname(name); parent !== '.'; parent = path.posix.dirname(parent)) parents.unshift(parent);
    for (const parent of parents) {
      fs.mkdirSync(path.join(tree, parent), { mode: 0o700 });
      entries[parent] = { kind: 'directory', mode: 0o700, bytes: 0 };
    }
    put(name, body);
    const gate = rule.startsWith('unsafe input path:') ? 'snapshot' : 'source content';
    await assert.rejects(prepare(), { message: `mini2 ${gate} refused: ${JSON.stringify(name)} (${rule})` });
    drop(name);
    for (const parent of parents.reverse()) {
      fs.rmdirSync(path.join(tree, parent));
      delete entries[parent];
    }
  }
  put('VECloudEditService.cpp', 'body->session_token = request.SessionToken;\nbody->session_token = readSessionIdentifierFromRequest ();\n');
  await prepare();
  drop('VECloudEditService.cpp');

  const objcMessage = 'RowDescriptorPassword: [FixtureViewController class],';
  for (const name of ['Dictionary.m', 'Dictionary.mm']) put(name, objcMessage);
  await prepare();
  // Only unquoted, complete Objective-C expressions qualify. Keep the data
  // rule unchanged and ensure later literals still produce findings.
  put('Dictionary.json', objcMessage);
  put('Dictionary.m', objcMessage + '\npassword: ' + synthetic + '\n' + marker);
  const findings = [];
  const sweep = await sweepSnapshot(manifest, persist(), 12, (name, rule, line, count) => {
    findings.push([name, rule, line, count]);
  });
  assert.equal(sweep.entryCount, Object.keys(entries).length);
  assert.ok(findings.some(([name, rule, line]) =>
    name === 'Dictionary.json' && rule === 'structured-credential' && line === 1));
  assert.deepEqual(findings.filter(([name]) => name === 'Dictionary.m'), [
    ['Dictionary.m', 'private-key-block', 3, undefined],
    ['Dictionary.m', 'structured-credential', 2, undefined],
    ['Dictionary.m', 'PRIVATE_KEY_BLOCK', undefined, 1],
  ]);
  assert.ok(!findings.some(([name]) => name === 'Dictionary.mm'));
  drop('Dictionary.json');
  await assert.rejects(prepare(), /Dictionary\.m.*private-key-block/);
  put('Dictionary.m', 'RowDescriptorPassword: "[FixtureViewController class]",');
  await assert.rejects(prepare(), /Dictionary\.m.*structured-credential/);
  for (const name of ['Dictionary.m', 'Dictionary.mm']) drop(name);

  const member = 'recordingPipelineContext_';
  const declaration = `    const auto session = ${member};`;
  put('Reference.cpp', declaration + '\n');
  await prepare();
  put('Reference.json', declaration);
  await assert.rejects(prepare(), /Reference\.json.*session-token-value/);
  drop('Reference.json');
  for (const body of [
    `session = ${member};`,
    'const auto session = ' + letters + ';',
  ]) {
    put('Reference.cpp', body);
    await prepare();
  }
  for (const body of [
    `const auto session = "${member}";`,
    'auto source = "' + declaration + '";',
  ]) {
    put('Reference.cpp', body);
    await assert.rejects(prepare(), /Reference\.cpp.*session-token-value/);
  }
  drop('Reference.cpp');

  put('.netrc', 'fixture');
  await assert.rejects(prepare(), /\.netrc.*unsafe input path/);
} finally { fs.rmSync(offline, { recursive: true, force: true }); }
console.log('PASS mini2 snapshot pin, content gates, deterministic transfer, relocation and real launch TCP/DNS isolation');
