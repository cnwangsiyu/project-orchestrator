#!/usr/bin/env node
import { sameBoardProject } from './lib/board-projects.mjs';
import { isMain } from './lib/is-main.mjs';
import { parseOptions, redact, oneLine } from './lib/task-storage.mjs';
import { addQuestion, updateQuestion, readQueue, queueOpen } from './lib/user-queue.mjs';
import { answerBoardCard } from './board/card-answer.mjs';
import { deferNightItem, recordNightDecision, nightQueueFile, readNightQueue, morningBatch, recentNightDecisions, mustAskKinds } from './lib/night-queue.mjs';
import { isNightMode, nightCardDenial } from './lib/night-mode.mjs';
import { readCardLog } from './board/card-log.mjs';
import path from 'node:path';

const usage = `usage: user-queue.mjs add --project p --question "..." --option A --option B [--recommended A] --default "<if unanswered>" --deadline ISO [--task t] [--raised-by <session id>] [--check kerberos-tgt]
       user-queue.mjs list [--open|--all] [--project p] [--json]
       user-queue.mjs card <id> | close <id>
       user-queue.mjs answer <queue-id|board-card-id> --choice "<user's words>" [--note "..."] [--approved yes|no]
       user-queue.mjs defer-night --project p [--task t] --kind CATEGORY --question "<non-secret decision>"
       user-queue.mjs decide-night --project p [--task t] --what "..." --why "..." --undo "..."
       user-queue.mjs morning --project p
Night categories: ${mustAskKinds.join(', ')}.
Device-scoped answers require --approved yes|no. The owning orchestrator records the user's decision. See references/task-board.md.`;

export async function main(argv = process.argv.slice(2)) {
  if (argv.includes('--help') || argv.includes('-h')) { console.log(usage); return 0; }
  const { opts, pos } = parseOptions(argv, { values: ['project', 'question', 'option', 'recommended', 'default', 'deadline', 'task', 'raised-by', 'choice', 'note', 'approved', 'kind', 'what', 'why', 'undo', 'check'],
    booleans: ['open', 'all', 'json'] });
  const [cmd, id, ...extra] = pos;
  if (extra.length || !['add', 'list', 'card', 'answer', 'close', 'defer-night', 'decide-night', 'morning'].includes(cmd)) throw Error(usage);
  if (opts.check !== undefined && cmd !== 'add') throw Error('--check is only valid on add');
  if (opts.approved !== undefined && (cmd !== 'answer' || !['yes', 'no'].includes(opts.approved))) {
    throw Error('--approved yes|no is only valid on answer');
  }
  if (cmd === 'defer-night' || cmd === 'decide-night' || cmd === 'morning') {
    if (id || !opts.project) throw Error(`${cmd} needs --project and no id`);
    if (cmd === 'defer-night') console.log(JSON.stringify(deferNightItem(opts)));
    else if (cmd === 'decide-night') console.log(JSON.stringify(recordNightDecision(opts)));
    else {
      const now = Date.now(), rows = readNightQueue();
      const { cards } = await readCardLog(path.dirname(nightQueueFile()), now);
      const batch = morningBatch(opts.project, rows, cards, now);
      console.log(JSON.stringify({ batch, decisions: recentNightDecisions(opts.project, rows, now) }, null, 2));
    }
    return;
  }
  if (['add', 'card'].includes(cmd) && isNightMode()) throw Error(nightCardDenial());
  if (cmd === 'add') {
    if (id) throw Error('add takes no id');
    console.log(addQuestion({ project: opts.project, question: opts.question, options: opts.option, recommended: opts.recommended,
      default: opts.default, deadline: opts.deadline, task: opts.task, raisedBy: opts['raised-by'], check: opts.check })); return;
  }
  if (cmd === 'list') {
    if (id || opts.open && opts.all) throw Error('list takes --open or --all, not both');
    const items = readQueue().filter(item => (!opts.project || sameBoardProject(item.project, opts.project)) && (opts.all || queueOpen(item)));
    if (opts.json) console.log(JSON.stringify(redact(items), null, 2));
    else for (const item of items) console.log(`${item.id}\t${item.project}${item.task ? `/${item.task}` : ''}\t${item.status}${item.cardedAt ? ' carded' : ''}\t${oneLine(item.question, 300)}\tdeadline=${item.deadline}`);
    return;
  }
  if (!id) throw Error(`${cmd} needs an id`);
  if (cmd === 'answer') {
    const fields = { choice: opts.choice, note: opts.note ?? '', ...(opts.approved !== undefined && { approved: opts.approved === 'yes' }) };
    if (!answerBoardCard(id, fields)) updateQuestion(id, cmd, fields);
  } else updateQuestion(id, cmd);
  console.log(`${cmd}: ${id}`);
}
if (isMain(import.meta.url)) {
  try { await main(); } catch (error) { console.error(`user-queue: ${error.message}`); process.exitCode = 1; }
}
