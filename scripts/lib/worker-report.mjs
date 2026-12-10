import fs from 'node:fs';
import { parseReviewVerdict } from './review-contract.mjs';
import { blockedEnvironmentFinal } from './worker-result.mjs';

const header = /^(DONE|BLOCKED)\r?\n(?:[ \t]*\r?\n)*## Summary[ \t]*\r?\n/;
const prefix = { flags: fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK, bytes: 64 * 1024 };

export function reportInstruction(file, finalOnly = false) {
  const target = finalOnly ? `Use your final message as the report; the launcher writes it to ${file}.`
    : `Write the report to ${file}; the launcher's final-message output is separate.`;
  return `${target} The first line is exactly DONE or BLOCKED, followed by a nonempty ## Summary of at most 20 lines (outcome, commits, checks and remaining work). Keep any required result marker on its own line.`;
}

export function workerReport(file, since) {
  let fd;
  try {
    fd = fs.openSync(file, prefix.flags);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return { problem: 'not a regular report file' };
    if (Number.isFinite(since) && stat.mtimeMs < since) return { problem: 'report predates this attempt' };
    const buf = Buffer.alloc(prefix.bytes);
    const text = buf.subarray(0, fs.readSync(fd, buf, 0, buf.length, 0)).toString('utf8');
    const match = header.exec(text);
    if (!match) return { problem: 'expected DONE or BLOCKED on line 1, then ## Summary' };
    const summary = text.slice(match[0].length).split(/^#{1,6} +/m, 1)[0].trim();
    if (!summary || summary.split(/\r?\n/).length > 20) return { problem: 'expected a nonempty ## Summary of at most 20 lines' };
    const review = parseReviewVerdict(text);
    return { status: match[1], review: blockedEnvironmentFinal(text) ? null : review.declared ? review : undefined };
  } catch (error) { return { problem: error.code === 'ENOENT' ? 'report artifact missing' : 'report artifact unreadable' }; }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}

export function classifyWorkerReport(row) {
  if (!(row.event === 'finished' || row.event === 'needs-user' && row.status === 'completed')) return row;
  const { status, problem, review = row.reportReview } = row.reportFile ? workerReport(row.reportFile, row.reportSince) : {};
  if (!row.reportFile && !review?.notice) return row;
  if (!problem && review?.notice && !blockedEnvironmentFinal(row.finalLine ?? '')) {
    return { ...row, event: 'finished', reportStatus: 'DONE', reportReview: review, reportProblem: review.notice,
      finalLine: `MERGE-WITH-NOTES: ${review.notice}` };
  }
  const finalStatus = /^(?:\S+\s+)?(DONE|BLOCKED|QUESTION)\b/.exec(row.finalLine?.trim() ?? '')?.[1];
  const blocked = row.event === 'needs-user' || ['BLOCKED', 'QUESTION'].includes(finalStatus);
  const expected = blocked ? 'BLOCKED' : finalStatus;
  const why = problem ?? (expected && status !== expected ? 'report status disagrees with the worker final status' : null);
  if (why && blocked) return { ...row, event: 'needs-user', reportProblem: why };
  if (why) return { ...row, event: 'incomplete-report', reportStatus: 'INCOMPLETE-REPORT', reason: why,
    finalLine: `INCOMPLETE-REPORT: ${why}; expected ${row.reportFile}` };
  return { ...row, event: status === 'BLOCKED' ? 'needs-user' : row.event, reportStatus: status, ...(review?.declared ? { reportReview: review } : {}) };
}
