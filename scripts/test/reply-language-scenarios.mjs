import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { REPLY_LANGUAGE_REMINDER, shouldRewriteReply } from '../lib/reply-language.mjs';

const english = 'The rollout finished successfully. I verified all jobs and recorded the results for the team.';
const chinese = '发布流程已经完成，所有任务均已通过验证，结果已记录。';
const mixed = `
已验证，变更已提交。
  ~~~sh
  git commit -m "This commit contains a long English message for the repository"
  ~~~
见 \`the exact command includes several words in English\`，日志在 /var/log/project-orchestrator/worker-inbox/out.log。
| SDK | Node.js | worker-inbox-hook.mjs | additionalContext | stop_hook_active | QWERTYUIOPASDFGHJKL |
Claude Opus 4.6、DeepSeek-V4.1-Flash
https://example.test/keep/the/url/without/letters
`;
assert.equal(shouldRewriteReply(english), true);
assert.equal(shouldRewriteReply(chinese), false);
assert.equal(shouldRewriteReply(mixed), false);
assert.equal(shouldRewriteReply(''), false);
assert.equal(shouldRewriteReply(`\`\`\`text\n${english}\n\`\`\``), false);
assert.equal(shouldRewriteReply('git commit -m "Keep this English commit message exactly as it was originally written"'), false);
assert.equal(shouldRewriteReply(`See [${english}](https://example.test/docs)`), true);
assert.equal(shouldRewriteReply('| Status | Details |\n|---|---|\n| Done | ' + english + ' |'), true);

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'reply-language-'));
const script = fileURLToPath(new URL('../reply-language-hook.mjs', import.meta.url));
const config = path.join(tmp, 'claude');
const shared = path.join(tmp, 'shared');
const transcript = path.join(config, 'projects', 'transcript.jsonl');
const session = 'fixture-session';
const text = value => ({ type: 'text', text: value });
const assistant = (content, fields = {}, stop_reason = 'end_turn') => ({
  sessionId: session, type: 'assistant', message: { id: 'msg', stop_reason, content }, ...fields,
});

try {
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.mkdirSync(shared);
  const invoke = (rows, fields = {}, { imports = [], env = {} } = {}) => {
    fs.writeFileSync(transcript, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
    const result = spawnSync(process.execPath, [...imports.flatMap(file => ['--import', file]), script], {
      timeout: 5000, encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: config, RULES_SHARED: shared, ...env },
      input: JSON.stringify({ session_id: session, transcript_path: transcript,
        hook_event_name: 'Stop', session_title: '测试主对话', ...fields }),
    });
    assert.equal(result.status, 0, result.error?.message);
    assert.equal(result.stderr, '');
    return result.stdout ? JSON.parse(result.stdout) : null;
  };
  const good = assistant([text(chinese)], { uuid: 'good' });
  const bad = assistant([text(english)], { uuid: 'bad' });
  assert.equal(invoke([bad]).decision, 'block');
  const slowInput = path.join(tmp, 'slow-input.mjs');
  fs.writeFileSync(slowInput, `const iterator = process.stdin[Symbol.asyncIterator].bind(process.stdin);
process.stdin[Symbol.asyncIterator] = async function* () {
  await new Promise(resolve => setTimeout(resolve, 300));
  yield* iterator();
};`);
  assert.equal(invoke([bad], {}, { imports: [slowInput], env: { HOOK_DEADLINE_MS: '' } }).decision, 'block',
    'the language check still runs after 300 ms of hook work');
  assert.equal(invoke([bad], {}, { imports: [slowInput], env: { HOOK_DEADLINE_MS: '25' } }), null,
    'genuine overruns still fail open');
  for (const rows of [
    [good], [assistant([text(mixed)])], [assistant([text('')])],
    [assistant([text(`~~~\n${english}\n~~~`)])],
    [good, { ...bad, isSidechain: true }],
    [good, { ...bad, sessionId: 'other-session' }],
    [bad, assistant([{ type: 'thinking', thinking: english }])],
    [bad, assistant([text(english), { type: 'tool_use' }], {}, 'tool_use')],
    [bad, { type: 'user', sessionId: session }],
  ]) assert.equal(invoke(rows), null);
  assert.equal(invoke([bad], { stop_hook_active: true }), null);
  assert.equal(invoke([bad], { session_title: '普通对话' }), null);
  assert.equal(invoke([bad], { agent_id: 'agent' }), null);
  assert.equal(invoke([bad], { transcript_path: path.join(tmp, 'outside.jsonl') }), null);

  // Sharded completions share their API message ID, but only the parent chain belongs to the final reply.
  const parent = assistant([text(english.slice(0, 37))], { uuid: 'parent' });
  const child = assistant([text(english.slice(37))], { uuid: 'child', parentUuid: 'parent' });
  assert.equal(invoke([parent, { ...bad, uuid: 'detour' }, child]).decision, 'block');
  const previous = { ...bad, message: { ...bad.message, id: 'previous', stop_reason: 'tool_use' } };
  assert.equal(invoke([previous, { ...bad, uuid: 'next', parentUuid: 'bad' }]).decision, 'block');

  assert.equal(invoke([], { hook_event_name: 'UserPromptSubmit' }).hookSpecificOutput.additionalContext, REPLY_LANGUAGE_REMINDER);
  fs.writeFileSync(path.join(shared, 'orchestrators.txt'), '已登记的对话\n');
  assert.equal(invoke([bad], { session_title: '已登记的对话' }).decision, 'block');
  fs.mkdirSync(path.join(shared, 'worker-context', 'fixture'), { recursive: true });
  fs.writeFileSync(path.join(shared, 'worker-context', 'fixture', session + '.json'),
    JSON.stringify({ thread: session, account: 'fixture', owner: 'fixture-owner' }));
  assert.equal(invoke([bad]), null);
  console.log('reply language scenarios: PASS');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
