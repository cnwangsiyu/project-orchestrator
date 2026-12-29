# State hygiene

`scripts/state-hygiene.mjs` finds what is untidy in the memory, board and ledger of each main conversation. It reads
and reports. Only the owner changes its own state. It uses no model.

```sh
node scripts/state-hygiene.mjs [--project P] [--json]   # what each owner would get now; changes and sends nothing
node scripts/state-hygiene.mjs keep ITEM --project P --until YYYY-MM-DD --reason "why it stays"
node scripts/ledger-archive.mjs --ledger FILE --keep-days 14   # dry run; add --apply to move
```

`ITEM` is the file name, the task id, or a group (`unindexed-files`, `parked-tasks`). A member of a group can be kept
by its own name. The item returns on the morning of the date.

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

## Items, most harmful first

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
owner's session live, it scans and queues one `info` message with `wake: false` in the worker inbox. The Stop or
SessionStart hook shows it at the next natural turn. Nothing to say means no message. At most 10 items a day; an
unchanged item returns after 7 days, a changed one at once. `_shared/state-hygiene/` holds the day files, `shown.json`
and `keep.json`.

It does not run inside the 03:07 nightly review: the inbox would show the message during the night. A "not before" time
on the message would not work either, because acknowledging any later message marks every earlier one as read.

## Archiving a ledger

`ledger-archive.mjs` works on the ledger it is given. It moves dated entries older than the cut-off to
`ledger-archive/` beside it, reads the archive back, compares the SHA-256, and only then replaces the ledger with one
index line in their place. Undated text and headings stay, and so do the `published`, `landed`, `rules-ack` and
`Orchestrator session` rows that kit tools read. Text appended during the run is carried over; any other change stops
it. Run it when nobody is writing: an append in the few milliseconds of the final rename can be lost.
