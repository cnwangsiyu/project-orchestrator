#!/usr/bin/env node
import { autoupdate } from './skill-autoupdate.mjs';
import { REPLY_LANGUAGE_REMINDER } from './lib/reply-language.mjs';
import { orchestrator, readSmall } from './lib/hook-context.mjs';
import { digestFile, parseDigest } from './lib/global-rules.mjs';
import { fileURLToPath } from 'node:url';
import { validRulesSession, readSeen, withRulesDelivery, hookOutput, cleanupRulesDelivery } from './lib/rules-delivery.mjs';
import { pushWorkerRules } from './lib/worker-rules-push.mjs';

process.on('uncaughtException', () => process.exit(0));
process.on('unhandledRejection', () => process.exit(0));
// Async disk operations cannot block this fail-open deadline (template timeout: 2s).
const startedAt = Date.now();
const timeout = async () => {
  await Promise.race([cleanupRulesDelivery(), new Promise(resolve => setTimeout(resolve, 40))]);
  process.exit(0);
};
let deadline = setTimeout(timeout, 700);
try {
  let raw = '';
  for await (const part of process.stdin) { raw += part; if (Buffer.byteLength(raw) > 65536) throw Error('input too large'); }
  const input = JSON.parse(raw);
  if (!input || input.hook_event_name !== 'SessionStart' || !['startup', 'resume', 'compact', 'fork', 'clear'].includes(input.source)
    || !validRulesSession(input.session_id)) process.exit(0);
  const seen = await readSeen().catch(() => null);
  if (!await orchestrator(input, seen ?? {})) process.exit(0);
  await autoupdate();
  // SessionStart fires again on resume and compact. Context restoration is
  // independent of the version/acknowledgement shared with the Stop hook.
  const [source, playbook] = await Promise.all([readSmall(digestFile()),
    readSmall(fileURLToPath(new URL('../references/owner-playbook.md', import.meta.url)), 8192)]);
  const digest = parseDigest(source);
  const orchestratorRules = digest.orchestrator && `## Orchestrator Rules\n${digest.orchestrator}`;
  let emitted = false;
  const emit = async (rules, lines = [], fallback) => {
    await hookOutput({ hookSpecificOutput: { hookEventName: 'SessionStart',
      additionalContext: [rules?.reason ?? fallback ?? 'No changes since the version you last saw.',
        rules?.first ? '' : orchestratorRules, ...lines, playbook.trim(), REPLY_LANGUAGE_REMINDER].filter(Boolean).join('\n\n') } });
    emitted = true;
    if (rules) rules.delivered = true;
  };
  if (!seen) await emit(null, [], 'Rules acknowledgement unavailable; current orchestrator rules follow.');
  else {
    try {
      await withRulesDelivery(input, seen, { initial: true, digest }, async rules => {
        const lines = rules ? await pushWorkerRules({ owner: input.session_id, digest: rules.digest, onWork: () => {
          clearTimeout(deadline);
          deadline = setTimeout(timeout, Math.max(1, startedAt + 1600 - Date.now()));
        } }).catch(() => ['NOT DELIVERED worker rules (tracking state unavailable)']) : [];
        await emit(rules, lines);
      });
    } catch {
      if (!emitted) await emit(null, [], 'Rules acknowledgement unavailable; current orchestrator rules follow.');
    }
  }
} catch {} finally { clearTimeout(deadline); }
