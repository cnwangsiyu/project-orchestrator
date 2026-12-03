#!/usr/bin/env node
import { REPLY_LANGUAGE_REMINDER } from './lib/reply-language.mjs';
import { validRulesSession } from './lib/rules-delivery.mjs';
import { registeredWorker } from './lib/hook-context.mjs';
import { claimWakeRequest } from './lib/session-health-paths.mjs';

try {
  let raw = '';
  for await (const chunk of process.stdin) {
    raw += chunk;
    if (Buffer.byteLength(raw) > 65536) process.exit(0);
  }
  const { session_id, hook_event_name, source, agent_id } = JSON.parse(raw);
  if (hook_event_name === 'SessionStart' && source === 'resume' && !agent_id && validRulesSession(session_id)) {
    if (!await registeredWorker(session_id) && claimWakeRequest(session_id)) {
      console.error(`Session health restarted this orchestrator. Process the worker inbox notices from SessionStart, including finished results, then continue your normal duties.\n\n${REPLY_LANGUAGE_REMINDER}`);
      process.exitCode = 2;
    }
  }
} catch {}
