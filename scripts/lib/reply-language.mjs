import { openTranscript } from './hook-context.mjs';

// All orchestrators speak to the same user, who requested Chinese replies.
export const REPLY_LANGUAGE_REMINDER = '给用户的回复一律用中文';
const MIN_LETTERS = 40;
const TRANSCRIPT_TAIL_BYTES = 512 * 1024;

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
    .map(line => {
      if (!line.includes('|')) return line;
      return line.split('|').map(cell => /^\s*[*_~]*[\w./:@+-]+[*_~]*\s*$/.test(cell) ? '' : cell).join(' ');
    })
    .join('\n')
    .replace(/(?:https?:\/\/|file:\/\/|www\.)[^\s<>)\p{Script=Han}]+/gu, ' ')
    .replace(/(?<![\w/])(?:(?:[A-Za-z]:)?[/\\]|(?:\.{1,2}|~|\$[\w{}]+)\/)[\w.@%+~:$={}/\\-]+|(?<![\w.@%+~-])[\w.@%+~-]+(?:\/[\w.@%+~-]+)+\/?:?\d*/g, ' ')
    .replace(/\b(?:Claude\s+)?(?:Opus|Sonnet|Haiku)(?:[ -]+\d+(?:\.\d+)*)?\b|\b(?:GPT|o[134]|DeepSeek|Kimi|Gemini|Codex|gpt)[-.\s]*(?:\d[\w.-]*|[VvKk]\d[\w.-]*)?(?:[- ](?:Codex|Flash|Pro|Thinking|Mini))?\b/gi, ' ')
    .replace(/(?<![\w-])--[\w-]+|\b(?:[a-f\d]{7,64}|[\w$]+(?:[_.:-][\w$]+)+|[a-z\d]+(?:[A-Z][\w$]*)|[A-Z\d]{2,})\b/g, ' ');
  const letters = (prose.match(/\p{L}/gu) || []).length;
  const han = (prose.match(/\p{Script=Han}/gu) || []).length;
  return { letters, han };
}

export function shouldRewriteReply(text) {
  const { letters, han } = replyLanguageStats(text);
  return letters >= MIN_LETTERS && 2 * han < letters;
}

export const visibleReply = message => Array.isArray(message?.content)
  ? message.content.filter(block => block?.type === 'text' && typeof block.text === 'string').map(block => block.text).join('\n')
  : typeof message?.content === 'string' ? message.content : '';

export const isFinalAssistant = message => message
  && message.stop_reason !== 'tool_use'
  && !(Array.isArray(message.content) && message.content.some(block => block?.type === 'tool_use'));

// Claude may store one completion as several assistant rows with the same message ID.
// Read backwards from its newest main-chain row, following only its parents within that response.
export async function finalAssistantText(input) {
  const fd = await openTranscript(input.transcript_path);
  if (!fd) return '';
  try {
    const stat = await fd.stat();
    if (!stat.isFile() || stat.size === 0) return '';
    const start = Math.max(0, stat.size - TRANSCRIPT_TAIL_BYTES);
    const tail = Buffer.alloc(stat.size - start);
    const { bytesRead } = await fd.read(tail, 0, tail.length, start);
    const lines = tail.subarray(0, bytesRead).toString('utf8').split('\n');
    const text = [];
    let messageId, parent;
    for (let i = lines.length - 1; i >= (start === 0 ? 0 : 1); i--) {
      if (!lines[i].trim()) continue;
      let row;
      try { row = JSON.parse(lines[i]); } catch { return ''; }
      if (row?.isSidechain || (row?.sessionId && row.sessionId !== input.session_id)) continue;
      if (messageId && row?.uuid !== parent) continue;
      if (row?.type === 'user') break;
      if (row?.type !== 'assistant') continue;
      if (messageId && row.message?.id !== messageId) break;
      if (!isFinalAssistant(row.message)) return '';
      text.push(visibleReply(row.message));
      messageId = row.message.id;
      parent = row.parentUuid;
      if (!messageId || !parent) break;
    }
    return text.reverse().join('\n');
  } finally { await fd.close(); }
}
