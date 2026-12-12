#!/usr/bin/env node
import { orchestrator } from './lib/hook-context.mjs';
import { hookOutput, readSeen, validRulesSession } from './lib/rules-delivery.mjs';
import { readStopReply, REPLY_LANGUAGE_BLOCK_REASON, REPLY_LANGUAGE_REMINDER, shouldRewriteReply } from './lib/reply-language.mjs';
import { readReplyLanguageInput } from './lib/reply-language-input.mjs';
import { hookDeadlineMs } from './lib/hook-deadline.mjs';

// Fail open on unavailable transcript/registry I/O and keep Stop within the host deadline.
const deadline = setTimeout(() => process.exit(0), hookDeadlineMs('replyLanguage'));
try {
  const input = await readReplyLanguageInput(process.stdin);
  if (!validRulesSession(input.session_id)) process.exit(0);
  const event = input.hook_event_name;
  if (!['Stop', 'UserPromptSubmit'].includes(event)) process.exit(0);
  if (!await orchestrator(input, await readSeen().catch(() => ({})))) process.exit(0);
  if (event === 'UserPromptSubmit') {
    await hookOutput({ hookSpecificOutput: { hookEventName: event, additionalContext: REPLY_LANGUAGE_REMINDER } });
  } else if (shouldRewriteReply(await readStopReply(input))) {
    await hookOutput({ decision: 'block', reason: REPLY_LANGUAGE_BLOCK_REASON });
  }
} catch {} finally { clearTimeout(deadline); }
