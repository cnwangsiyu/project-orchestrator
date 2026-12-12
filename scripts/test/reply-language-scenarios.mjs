import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { REPLY_LANGUAGE_BLOCK_REASON, REPLY_LANGUAGE_REMINDER, shouldRewriteReply } from '../lib/reply-language.mjs';
import { readReplyLanguageInput } from '../lib/reply-language-input.mjs';
import { Readable } from 'node:stream';

const english = 'The rollout finished successfully. I verified all jobs and recorded the results for the team.';
const chinese = '发布流程已经完成，所有任务均已通过验证，结果已记录。';
const mixed = `
已验证，变更已提交。
  ~~~sh
  git commit -m "This commit contains a long English message for the repository"
  ~~~
见 \`the exact command includes several words in English\`，日志在 /var/log/project-orchestrator/worker-inbox/out.log。
| SDK | Node.js | worker-inbox-hook.mjs | additionalContext | stop_hook_active | QWERTYUIOPASDFGHJKL11 |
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
assert.equal(shouldRewriteReply('| Finished | Verified |'), true, 'single-word table cells can be prose');
assert.equal(shouldRewriteReply('ALL CHECKS PASSED.'), true);
assert.equal(shouldRewriteReply('已完成。 The fix is live.'), true);
assert.equal(shouldRewriteReply('The fix is live. ./发布流程已经完成所有任务均已通过验证/执行结果均已确认.md'), true);
assert.equal(shouldRewriteReply('The fix is live. https://example.test/发布流程已经完成所有任务均已通过验证'), true);
assert.equal(shouldRewriteReply('已验证。 /var/log/orchestrator/worker-inbox.log com.example.application 578b902a-f701-4ab2-9487-808665a308cd --priority'), false);

const marker = '转义\\"}, {\\"agent_id\\":\\"decoy\\"';
const framed = JSON.stringify({ ignored: [{ session_id: 'decoy', text: marker.repeat(5000) }],
  session_id: 'actual', hook_event_name: 'Stop', last_assistant_message: '中'.repeat(70000),
  session_title: '跨块中文主对话', stop_hook_active: true });
const framedBytes = Buffer.from(framed);
// Include splits inside UTF-8 code points, quoted delimiters, escapes, and raw JSON fields.
const chunks = Array.from({ length: Math.ceil(framedBytes.length / 19) }, (_, i) => framedBytes.subarray(i * 19, i * 19 + 19));
assert.deepEqual(await readReplyLanguageInput(Readable.from(chunks, { objectMode: false })), {
  session_id: 'actual', hook_event_name: 'Stop', session_title: '跨块中文主对话', stop_hook_active: true,
});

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
  const blockSummary = reason => ({ type: 'system', subtype: 'stop_hook_summary', hookErrors: [reason], sessionId: session });
  const blockAttachment = reason => ({ type: 'attachment', sessionId: session, attachment: {
    type: 'hook_blocking_error', hookEvent: 'Stop', blockingError: { blockingError: reason, command: 'command hook 2' },
  } });
  const hookMessage = { type: 'user', sessionId: session, isMeta: true, rowSource: 'hook', hookKinds: ['SettingsHookText'] };
  const active = { stop_hook_active: true };
  const own = blockSummary(REPLY_LANGUAGE_BLOCK_REASON);
  const other = blockSummary('A worker result is ready; handle it before stopping.');
  const notification = { type: 'user', sessionId: session, rowSource: 'recorded',
    message: { content: '<task-notification><status>completed</status></task-notification>' } };
  const toolResult = { type: 'user', sessionId: session, message: { content: [{ type: 'tool_result' }] } };
  assert.equal(invoke([bad], active).decision, 'block', 'an active Stop alone is not proof of a language block');
  assert.equal(invoke([own, other, hookMessage, bad], active).decision, 'block', 'an older language block does not mask a newer inbox block');
  assert.equal(invoke([hookMessage, blockAttachment(REPLY_LANGUAGE_BLOCK_REASON), own, toolResult, bad], active), null);
  assert.equal(invoke([hookMessage, blockAttachment(REPLY_LANGUAGE_BLOCK_REASON), bad], active), null, 'the summary may not have flushed yet');
  assert.equal(invoke([own, notification, bad], active).decision, 'block', 'the previous turn’s language block is stale');
  assert.equal(invoke([{ ...own, isSidechain: true }, bad], active).decision, 'block');
  assert.equal(invoke([own, bad]).decision, 'block', 'a fresh Stop does not spend its loop guard');
  assert.equal(invoke([bad], { last_assistant_message: chinese }), null, 'the supplied reply wins over stale transcript text');
  assert.equal(invoke([toolResult], { last_assistant_message: english }).decision, 'block');
  assert.equal(invoke([bad], { last_assistant_message_id: 'not-yet-in-transcript' }), null, 'do not classify a different completion');

  // Rules-owner transcript, Dec 11: the newest row was an end_turn reply after a task
  // notification and tool output. No same-turn Stop block preceded any of these replies.
  const missed = [
    ['ee2df527-5bc6-497f-85c4-9992db6b763f', "Release-first priority is live (main 8c1bbb53). I've sent VAK the exact changes for its PPE release and nightly test commands. Once VAK applies them, the release gate will no longer get crowded out by workers' tests."],
    ['05c6dc86-1acf-4bde-95a8-6e8fd76b54ac', `Dora's "capture logs first, then open the link" change is live (main 73bee125), and I've told Webview to rerun. That run doubles as the real-device acceptance for this fix.`],
    ['30d4ecca-c9fb-4182-8916-7108cf8fa1db', `The fix for the dev box history data is live (main ec20d441). VAK will make their own change based on the handoff note and rerun the test.\n\nOne thing still needs your decision: do we go to the Dora platform team and ask them to look into their re-signing service? Right now both install paths on Dora time out. If we don't chase it for now, we'll keep testing only on iPhone 11 and S21, which doesn't slow down the main track.`],
  ];
  const delayedRow = path.join(tmp, 'delayed.jsonl');
  const delayedWrite = path.join(tmp, 'delayed-write.mjs');
  fs.writeFileSync(delayedWrite, `import fs from 'node:fs/promises';
const open = fs.open;
fs.open = async (...args) => {
  const fd = await open(...args);
  if (args[0] === ${JSON.stringify(fs.realpathSync(transcript))}) {
    const read = fd.read.bind(fd);
    fd.read = async (...args) => {
      fd.read = read;
      const result = await read(...args);
      setTimeout(async () => fs.appendFile(${JSON.stringify(transcript)}, await fs.readFile(${JSON.stringify(delayedRow)})), 35);
      return result;
    };
  }
  return fd;
};`);
  const prefix = [notification, toolResult, { type: 'data-flow-records' }];
  for (const [i, [uuid, reply]] of missed.entries()) {
    const row = assistant([text(reply)], { uuid });
    const fields = { stop_hook_active: false, last_assistant_message_id: i === 1 ? row.message.id : uuid };
    assert.equal(invoke([...prefix, row], fields).decision, 'block', uuid);
    assert.equal(invoke([...prefix, row], { ...fields, background_tasks: [{ description: marker.repeat(15000) }] }).decision, 'block', uuid);
    fs.writeFileSync(delayedRow, JSON.stringify(row) + '\n');
    assert.equal(invoke(prefix, fields, { imports: [delayedWrite] }).decision, 'block', `late transcript row ${uuid}`);
  }
  const largeReply = `~~~\n${'中'.repeat(220000)}\n~~~\n${english}`;
  assert.equal(invoke([assistant([text(largeReply)])], { last_assistant_message: largeReply }).decision, 'block',
    'oversized assistant text is read from the transcript');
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
