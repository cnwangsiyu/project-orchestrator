#!/usr/bin/env node
import { readHookInput } from '../lib/hook-input.mjs';
import { reapProcessTurn } from '../lib/worker-process.mjs';

const [thread, run, shared] = process.argv.slice(2);
const input = await readHookInput(process.stdin, () => {}).catch(() => null);
if (input?.session_id === thread && !input.agent_id && ['Stop', 'SessionEnd'].includes(input.hook_event_name)) {
  await reapProcessTurn('claude', thread, run, shared, { close: input.hook_event_name === 'SessionEnd' });
}
