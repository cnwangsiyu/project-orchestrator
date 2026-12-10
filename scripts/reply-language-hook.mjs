#!/usr/bin/env node
import { orchestrator } from './lib/hook-context.mjs';
import { hookOutput, readSeen, validRulesSession } from './lib/rules-delivery.mjs';
import { finalAssistantText, REPLY_LANGUAGE_REMINDER, shouldRewriteReply } from './lib/reply-language.mjs';
import { hookDeadlineMs } from './lib/hook-deadline.mjs';

// Fail open on unavailable transcript/registry I/O and keep the hook off the critical path.
const deadline = setTimeout(() => process.exit(0), hookDeadlineMs('replyLanguage'));
try {
  let raw = '';
  for await (const chunk of process.stdin) {
    raw += chunk;
    if (Buffer.byteLength(raw) > 65536) process.exit(0);
  }
  const input = JSON.parse(raw);
  if (!validRulesSession(input?.session_id)) process.exit(0);
  const { hook_event_name: event, stop_hook_active: active } = input;
  if (!['Stop', 'UserPromptSubmit'].includes(event) || (event === 'Stop' && active === true)) process.exit(0);
  if (!await orchestrator(input, await readSeen().catch(() => ({})))) process.exit(0);
  if (event === 'UserPromptSubmit') {
    await hookOutput({ hookSpecificOutput: { hookEventName: event, additionalContext: REPLY_LANGUAGE_REMINDER } });
  } else if (shouldRewriteReply(await finalAssistantText(input))) {
    await hookOutput({ decision: 'block', reason: '上一条回复不是中文：请用中文重写给用户的那段内容（代码、命令、路径保持原样）' });
  }
} catch {} finally { clearTimeout(deadline); }
