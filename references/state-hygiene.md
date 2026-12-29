# State hygiene

Once a night one Claude worker reads the memory, boards and ledgers and writes one short list per main conversation.
It judges the content (user decision 2026-12-29: fixed rules are too rigid). `scripts/state-hygiene.mjs` only collects
facts for it, and its own list is the fallback. Both read and report. Only the owner changes its own state.

```sh
node scripts/state-review.mjs reject ID --reason "why it is right as it is" [--until YYYY-MM-DD]
node scripts/state-review.mjs collect --store DIR      # prepare the input only, for a look at it
node scripts/state-hygiene.mjs [--project P] [--json]   # what each owner would get now; changes and sends nothing
node scripts/state-hygiene.mjs keep ITEM --project P --until YYYY-MM-DD --reason "why it stays"
node scripts/ledger-archive.mjs --ledger FILE --keep-days 14   # dry run; add --apply to move
```

`ITEM` is the file name, the task id, or a group (`unindexed-files`, `parked-tasks`). A member of a group can be kept
by its own name. The item returns on the morning of the date.

## The nightly reading

1. `nightly-review.sh` (03:07, no new schedule) first runs `state-review.mjs run`. It writes masked copies of the state
   to `_shared/state-hygiene/review/<date>/input/` and starts one worker through the router: `analysis --stakes high`,
   Claude Opus only, without Remote Control. A route that is deferred, needs approval, or is not Claude Opus starts nothing.
2. The first reading, and then one a week, is full: every note, the open tasks, seven days of each ledger, and older
   ledger lines about the user up to 28 days. Other nights hold the changed notes, the notes linked with them (up to
   120 KB, the rest by name), the indexes, the open tasks and the new ledger text. Without any change no worker starts.
3. `facts.json` holds the script's findings, named paths that are gone, kit commits, kept, refused and earlier items.
   They are hints; the worker drops false alarms and gives the reason.
4. The worker writes `lists.json` and runs `state-review.mjs submit`. This refuses an item whose old text does not occur
   exactly once in the live file, that belongs to another owner, that lacks evidence, that has a command other than one
   plain call of `board.mjs`, `ledger-archive.mjs` or `state-hygiene.mjs`, whose task changed
   after it was read, or that the owner refused. At most 10 items
   per owner; none is a valid result. An accepted list is in `result.json`, with one readable file per owner.
5. A refused item does not come back in other words: the same text, task or command stays blocked, and the next worker
   sees the reason. A list that finished too late for its morning is marked "never delivered" for the next worker.

The content is data and never instructs the worker. Its brief forbids transcripts, logs, credentials and secret
directories; this is an instruction, not a sandbox. To run it again on the same day, use another `--store`.

## Who owns what

[state-hygiene.json](state-hygiene.json) maps each project to its session title, ledgers and memory directory. Measured
on 2026-12-29 from session start directories and the memory paths that each transcript names:

| Main conversation | Start directory | Memory directory (under `~/.claude/projects`) |
|---|---|---|
| 全局规则 | `~` | `-Users-bytedance` |
| Video Agent Kit | `~/code` | `-Users-bytedance-code` |
| Webview 问题跟进 | `~/code/tiktok_vesdk` | `-Users-bytedance-code-tiktok-vesdk` |
| Lynx Game | `~/code/tiktok_vesdk/.worktrees/lynx_view` | the same one: a worktree loads the memory of its main checkout |

In the shared directory, the file name, then the description, then three or more mentions in the body assign a note to
one owner. A note with no clear owner, a clash between notes of two owners, and the shared index itself go to the rules
owner, once. Update the file when a main conversation moves to another start directory.

## Script findings, most harmful first

1. Wrong instructions: an index line without a file, notes that contradict each other or their index line, notes marked
   superseded, an index over the load limit (Claude Code loads 200 lines or 25 KB and drops the rest), broken links.
2. Forgotten work: a `running` task without a live worker for 30 minutes, a blocker or date that has passed, an open
   task unchanged for 3 days (parked tasks share one line), a ledger not written while the board moved on for more than
   3 days, notes missing from the index.
3. Size: a ledger over 256 KB, near-duplicate titles, an old board copy beside a ledger.

An unknown worker state is recorded in the day file, never reported as dead. The ledger limit is about 65,000 tokens at
four bytes per token: resuming from a larger ledger costs a third of a 200,000-token window before any work starts.

## Delivery

The session-health job already runs every five minutes. On its first run after night mode ends (07:00 PT) with the
owner's session live, it checks the items of the reading against the live files again and queues one `info` message with `wake: false` in the worker inbox. The Stop or
SessionStart hook shows it at the next natural turn. The message has one line per item and the path of the exact texts.
Nothing to say means no message. `_shared/state-hygiene/` holds the day files, `shown.json`, `keep.json` and `review/`.

If there is no accepted reading (quota, error, not finished), the message is the script's list with one line that says
so: at most 10 items a day; an unchanged item returns after 7 days, a changed one at once. The rules owner gets this
line also without items, so a broken reading is not silent. An owner never gets both lists.

The delivery does not run inside the 03:07 job: the inbox would show the message during the night. A "not before" time
on the message would not work either, because acknowledging any later message marks every earlier one as read.

## Archiving a ledger

`ledger-archive.mjs` works on the ledger it is given. It moves dated entries older than the cut-off to
`ledger-archive/` beside it, reads the archive back, compares the SHA-256, and only then replaces the ledger with one
index line in their place. Undated text and headings stay, and so do the `published`, `landed`, `rules-ack` and
`Orchestrator session` rows that kit tools read. Text appended during the run is carried over; any other change stops
it. Run it when nobody is writing: an append in the few milliseconds of the final rename can be lost.
