import { setTimeout as delay } from 'node:timers/promises';
import { openTranscript } from './hook-context.mjs';

// All orchestrators speak to the same user, who requested Chinese replies.
export const REPLY_LANGUAGE_REMINDER = '给用户的回复一律用中文';
export const REPLY_LANGUAGE_BLOCK_REASON = '上一条回复不是中文：请用中文重写给用户的那段内容（代码、命令、路径保持原样）';
const MIN_NON_HAN_LETTERS = 12;
const TRANSCRIPT_TAIL_BYTES = 2 * 1024 * 1024;
const TRANSCRIPT_RETRY_DELAYS = [20, 40, 80, 160];

function removeFences(text) {
  let fence;
  const prose = [];
  for (const line of text.split('\n')) {
    const marker = /^\s*(?:>\s*)*(?:[-*+]\s+|\d+\.\s+)?(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = null;
    } else if (marker) {
      fence = marker[1];
    } else {
      prose.push(line);
    }
  }
  return prose.join('\n');
}

const commandLine = /^\s*(?:>\s*)*(?:\$\s+|(?:git\s+(?:add|branch|checkout|cherry-pick|commit|diff|fetch|log|merge|push|rebase|restore|rev-parse|show|status|switch|worktree)\b|(?:node|python3?|npm|pnpm|yarn|npx|uv|pip3?|cargo|swift|xcodebuild|adb|ssh|curl|bytedcli|lark-cli|codex-worker|res|env)\s+(?:-\S+|\S*[/.=]\S+)|(?:npm|pnpm|yarn)\s+(?:run|test|install)\b))/;

// Measure letters after removing formatting and common technical literals. Keep link labels
// and multiword table cells because they can contain prose.
export function replyLanguageStats(text) {
  const prose = removeFences(text)
    .replace(/(?<!`)(`+)(?!`)([^`\n]*?)\1(?!`)/g, ' ')
    .split('\n')
    .filter(line => !commandLine.test(line))
    .join('\n')
    .replace(/\]\([^\s)]+\)/g, ']')
    .replace(/(?:https?:\/\/|file:\/\/|www\.)[^\s<>)。，！；：？、“”‘’（）【】《》]+/gu, ' ')
    .replace(/(?<![\p{L}\d/])(?:(?:[A-Za-z]:)?[/\\]|(?:\.{1,2}|~|\$[\w{}]+)\/)[\p{L}\p{N}\p{M}_.@%+~:$={}/\\-]+|(?<![\w.@%+~-])[\w.@%+~-]+(?:\/[\w.@%+~-]+)+\/?:?\d*/gu, ' ')
    .replace(/\b(?:Claude\s+)?(?:Opus|Sonnet|Haiku)(?:[ -]+\d+(?:\.\d+)*)?\b|\b(?:GPT|o[134]|DeepSeek|Kimi|Gemini|Codex)[-. \t]*(?:\d[\w.-]*|[VvKk]\d[\w.-]*)?(?:[- ](?:Codex|Flash|Pro|Thinking|Mini))?\b/gi, ' ')
    .replace(/(?<![\w-])--[\w-]+|\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b|\b[0-9a-f]{7,64}\b/gi, ' ')
    .replace(/\b(?:[\w$]+(?:[_.:][\w$]+)+|[a-z\d]+[A-Z][\w$]*|[A-Z]+\d+[A-Z\d]*|API|CLI|CPU|HTTP|HTTPS|ID|JSON|PPE|SDK|SHA|URL|UUID|VAK)\b/g, ' ')
    .replace(/\b\w+(?:-\w+)+\b/g, word => /\d/.test(word) ? ' ' : word);
  const letters = (prose.match(/\p{L}/gu) || []).length;
  const han = (prose.match(/\p{Script=Han}/gu) || []).length;
  return { letters, han };
}

export function shouldRewriteReply(text) {
  const { letters, han } = replyLanguageStats(text);
  return letters - han >= MIN_NON_HAN_LETTERS && 2 * han < letters;
}

export const visibleReply = message => Array.isArray(message?.content)
  ? message.content.filter(block => block?.type === 'text' && typeof block.text === 'string').map(block => block.text).join('\n')
  : typeof message?.content === 'string' ? message.content : '';

export const isFinalAssistant = message => message
  && message.stop_reason !== 'tool_use'
  && !(Array.isArray(message.content) && message.content.some(block => block?.type === 'tool_use'));

async function transcriptTail(fd, size, sessionId) {
  const start = Math.max(0, size - TRANSCRIPT_TAIL_BYTES);
  const tail = Buffer.alloc(size - start);
  const { bytesRead } = await fd.read(tail, 0, tail.length, start);
  const lines = tail.subarray(0, bytesRead).toString('utf8').split('\n');
  return function* rows() {
    for (let i = lines.length - 1; i >= (start === 0 ? 0 : 1); i--) {
      if (!lines[i].trim()) continue;
      let row;
      try { row = JSON.parse(lines[i]); } catch { yield null; continue; }
      const session = row?.sessionId ?? row?.session_id;
      if (row && !row.isSidechain && (!session || session === sessionId)) yield row;
    }
  };
}

function previousBlockWasLanguage(rows) {
  for (const row of rows) {
    if (!row) continue;
    if (row.type === 'system' && row.subtype === 'stop_hook_summary') {
      return Array.isArray(row.hookErrors) && row.hookErrors.includes(REPLY_LANGUAGE_BLOCK_REASON);
    }
    const attachment = row.attachment;
    if (row.type === 'attachment' && attachment?.type === 'hook_blocking_error' && attachment.hookEvent === 'Stop') {
      return attachment.blockingError?.blockingError === REPLY_LANGUAGE_BLOCK_REASON;
    }
    // An actual prompt (including a queued task notification) starts a new Stop cycle.
    if (row.type === 'user' && !row.isMeta && row.rowSource !== 'hook'
      && !row.message?.content?.some?.(block => block.type === 'tool_result')) break;
  }
  return false;
}

// Claude may store one completion as several assistant rows with the same message ID.
// Start at the newest main-chain reply and follow only its parents within that response.
function finalAssistantText(rows, expectedId) {
  const text = [];
  let messageId, parent;
  for (const row of rows) {
    if (!row) return undefined;
    if (messageId && row.uuid !== parent) continue;
    if (row.type === 'user') break;
    if (row.type !== 'assistant') continue;
    if (messageId && row.message?.id !== messageId) break;
    if (!messageId && expectedId && expectedId !== row.uuid && expectedId !== row.message?.id) return undefined;
    if (!isFinalAssistant(row.message)) return undefined;
    text.push(visibleReply(row.message));
    messageId = row.message.id;
    parent = row.parentUuid;
    if (!messageId || !parent) break;
  }
  return text.length ? text.reverse().join('\n') : undefined;
}

export async function readStopReply(input) {
  const supplied = typeof input.last_assistant_message === 'string' ? input.last_assistant_message : undefined;
  const active = input.stop_hook_active === true;
  if (supplied !== undefined && !active) return supplied;
  const fd = await openTranscript(input.transcript_path);
  if (!fd) return supplied ?? '';
  try {
    let size;
    for (const wait of [0, ...TRANSCRIPT_RETRY_DELAYS]) {
      if (wait) await delay(wait);
      const stat = await fd.stat();
      if (!stat.isFile()) break;
      if (size === stat.size) continue;
      size = stat.size;
      const rows = await transcriptTail(fd, size, input.session_id);
      if (active && previousBlockWasLanguage(rows())) return '';
      const reply = supplied ?? finalAssistantText(rows(), input.last_assistant_message_id);
      if (reply !== undefined) return reply;
      // Stop can start before Claude's transcript writer flushes the assistant row.
    }
    return '';
  } finally { await fd.close(); }
}
