# Codex CLI as a worker

Use this whenever `scripts/route.mjs` puts a task on Codex — mostly coding (implementation, build/test/deploy and debugging runs, code review), plus bulk extraction, quick lookups, drafts and image generation. The router also prints the exact launch command, with the account, model, effort and sandbox filled in. Codex runs on the user's ChatGPT plans, not on Claude credit.

**Which launcher:** use `scripts/codex-worker.mjs` through the hub (below) by default, since only it can steer, interrupt and re-attach. Use plain `codex exec` for short one-shot runs that will never need steering (the router's `exec` rows: lookups, extraction, drafts, image generation and the `second-opinion` row; the paired second opinions of `review-high` and `design` run as hub workers). Verified 2026-10-30 on codex-cli 0.166.0. The model catalog changes, so re-check it with `codex debug models` before relying on the ids below.

## Launch, resume, follow

Terminal network/stream errors report `transport-failed` (no quality attempt or retry floor); `start`/`turn`/`wait` issue one same-thread continuation after 60 seconds with `[transport-retry]` alerts, then stop with the exact manual command if it also fails. `--no-auto-continue`, held leases, exhausted/stalled lanes, or unconfirmed quota/state suppress it; repeated transport failures demote the lane for 30 minutes.

Keep route.mjs's `run-tracked.sh` wrapper for one-shot execs; the raw examples below describe the underlying CLI,
not a substitute for the durable launcher. Every worker is a tracked background task or covered by an armed
owner watcher, never detached with `&`. See [worker inbox and owner identity](worker-inbox.md);
on wake handle finished workers first and re-arm `codex-worker watch --owner <session-id>` if workers remain.

Followers and `watch` check numeric daily-quota snapshots every minute. TTADK daily usage and TRAE model buckets emit one `quota-warning` per owner at 80% (info) and 90% (wake), per reset period, with burn over 30–60 minutes, exhaustion estimate, reset and running turns. State in `worker-quota-warnings.json` survives restarts and concurrent followers; `quota.mjs --running` displays it. With a running company turn, snapshots older than 15 minutes query only the requested company accounts through their normal signed-in `usage` interface in a noninteractive child, bounded to 30 seconds and one refresh per 10 minutes across processes (`worker-quota-refresh.json`). Three consecutive failures emit one info note per owner/UTC day; accounts whose normal interface provides no numeric quota are marked unavailable with one info note per owner/account/day, until their numeric snapshot changes. The tick never invokes an export command or the broad account refresher. Monitoring failures never affect the turn or reroute workers.

Incomplete hub turns report `TRUNCATED` and exit 11: output-limit stops, unconfirmed disconnects, unfinished final items, or held worker res leases. A confirmed terminal read with a complete final answer is normal even when the completion event was lost. Commentary phase alone reports `uncertain`, exits normally, and sends a nonwaking info note; it needs additional evidence to become `TRUNCATED`. A required final marker is contractual completion evidence. Empty historical hub views supply no final-item evidence. Partial output and the reporting/redaction path remain intact; an owner risk wake includes held leases and a same-thread continuation command. Inspect current work and use that command explicitly; no automatic continuation is added. History and `quota.mjs --running` retain the classification.

General worker rules currently specify no required ending marker. Proposed cutover: owner adopts an exact final `WORKER-END` line through a worker-rules digest bump, then enables marker enforcement for launches carrying that acknowledged contract. This change leaves general marker enforcement off; review seats keep their existing `REVIEW-RESULT` contract.

`quota.mjs --running` shows `QUEUED position=<n>` for waiting and queued transport states, including low-priority buckets. Hard-task max escalations whose company model class is stalled/exhausted offer personal Astra at xhigh under the standing hard-task approval, explain that max was unavailable and list the stalled max alternatives. An executed max floor and personal max approval remain enforced; a failed personal quality step still needs its own repeat decision.

Watcher and hook alert lines start with `[queue-stalled]`, `[quota-warning]` or `[truncated]`. Filters use the leading tag; printed commands, identifiers, paths, and message text retain their original wording.
Both launchers automatically redact `--log` and `--out` at turn end after hub-idle and two-second writer checks. Durable rollouts are never rewritten, on any account, including after retirement (a retired thread may be reattached). Instead, an owner-only `.worker-redacted-<original-filename>.out` snapshot is written next to each original, outside provider rollout/JSONL discovery. Its first row records the source file identity; our model, board and usage readers prefer a fresh snapshot and fall back to the current source when it becomes stale. Size guards still measure the original. `redacted: log=N rollout=N out=N` and the non-waking info note remain; `rollout=N` counts masking in the copies. Do not read or upload raw rollouts as evidence. Manual `redact-log` remains available for other logs.

With fallback enabled, the five-minute notice is advisory unless the live no-work switch condition is met: 20 minutes elapsed, measured remaining wait above 20 minutes after at least five minutes of non-zero drain, five minutes without movement, or exhausted priority quota with unknown remaining wait after five minutes. Missing ETA and a faster alternative alone do not authorize switching. Choose and verify the replacement, confirm its dispatch, recheck the source for work, then interrupt it. Failed dispatch retains the source and re-arms the notice. A manual command racing an automatic choice returns that choice's receipt. An explicit wait snoozes the episode; mid-turn requeues require the owner's choice.

The compact wake prints a complete `queue-choice --notice <id> --best` command only when an eligible alternative exists; otherwise it explains that the turn stays queued and gives the owner waiting, approval/exclusion review, and explicit park guidance. It re-evaluates executable options using the company lane order before personal quota, then compares eligible lanes by expected finish. Confirmed no-work queues carry capacity evidence, so the unstarted source model does not become a quality attempt. At saved reroute depth 2, switching returns exit 10 and retains the queue; wait and park remain available. The full inbox event includes wait/switch/park commands with quota cost and context retention. A previously listed switch that disappears resolves to the current first switch in the same quota class. The command reports the requested ID and the option actually used. Run the selected `codex-worker.mjs --account <source> queue-choice --thread <thread> --turn <turn> --owner <owner> --notice <notice-id> --option <option-id>` in a tracked invocation. For mid-turn switch/park, the follower confirms no tool call is running before interrupting; otherwise it refuses and reminders continue. Model switches start a fresh thread, including on the same account, so dispatch can be acknowledged while the source is still queued. The successor receives the same brief and the immediate predecessor handoff preamble. Uncommitted files remain for the successor to inspect. Explicit TRAE floor choices, the two-hop limit, approval and resource checks remain.

Switch submissions exit 3 with `pending: true`, a `choiceId`, and a receipt read command. The follower revalidates the offered lane and finishes dispatch independently; the watcher delivers one terminal applied or failed event for that choice. Do not submit again just because the first response is pending.

User decision, 2026-11-24: “以效率优先，不以节省额度优先”. Compare expected finishes using measured queue delay and attributable account/model/effort history where available. Personal main requires a current scoped or standing approval. Its weekly use and projected use at reset are informational.

Standing-approved personal options carry their decision reference through launch auditing. Gated Astra/Claude/Fable/max options remain blocked until the user approves: the notice gives a scoped `approval.mjs add` command with the specific extra gate flags, then the same choice command accepts `--user-ok <returned approval id>`. Use the actual user decision and expiry; the notice does not grant approval. Wait preserves the current turn; park cancels a confirmed queued turn without launching a replacement. If the follower has exited, the choice command attaches a follower using the saved launch.

The five-minute notice remains advisory for a moving initial queue. Automatic switching becomes eligible at 20 minutes without work, or earlier when remaining wait exceeds 20 minutes from non-zero drain measured over five minutes, or after five minutes without movement. Exhausted priority quota permits an earlier switch with too-long/stalled wait or unknown wait after five minutes. Options follow the normal route order. The follower revalidates the choice and all dispatch guards, obtains a replacement acceptance receipt, then rechecks and interrupts the source. A rejected start retains the source and re-arms the notice. Work in progress suppresses automatic switching. An explicit initial-queue wait cannot extend the 20-minute deadline; the same deadline applies on both hops.

If a personal-quota gate finds a current approval for the same account, task and project with different route arguments, the router prints the closest approval ID, the argument differences and a corrected `approval.mjs add` command. Use it only when the underlying user decision covers those arguments. New TTADK routes preserve a daily reserve equal to the larger of 5% of the daily limit or the median cumulative input of finished same-category runs from the last 14 days. With fresh usage below the reserve, the router looks for company capacity and then applies the standing fallback policy. This admission check leaves running turns alone.

- **Launch** new routed tasks with [the detached launcher](worker-operations.md#identity-launch-and-follow)
  and an armed owner watch. For a manual harness-tracked launch from the worker's workspace
  (Bash with `run_in_background`), use the routed command. The underlying exec shape is:
  `CODEX_HOME=<account home> codex exec -C <workspace> -s <sandbox> -m <model> -c model_reasoning_effort='"<effort>"' --json -o <task dir>/codex-last.md "<one line pointing at the brief>" < /dev/null > <task dir>/codex.jsonl 2>&1`
  - `CODEX_HOME` picks the account (see Several Codex accounts); without it the run spends `main`.
  - Never launch it with a trailing `&` inside a normal Bash call. That run gives no exit notification, so a failure goes unnoticed. In one case a usage-limit stop sat unseen until the user asked.
  - Always redirect stdin from `/dev/null`. Otherwise Codex waits on "Reading additional input from stdin".
  - Outside a git repo, add `--skip-git-repo-check` (to `exec` and `exec resume`).
  - The session id is the `thread_id` in the first JSONL events. Record it in the ledger next to the cwd and brief, because Codex sessions don't appear in `claude agents` or `ListAgents`.
- **Resume** the same worker for its next task, so its context survives:
  `CODEX_HOME=<same account home> codex exec resume [--skip-git-repo-check] <session uuid> [-m <model>] -c model_reasoning_effort='"<effort>"' --json -o <file> "<what changed + new task>" < /dev/null`
  - Run it from the original workspace, also as a background task.
  - A worker can only be resumed after its current run has ended.
  - `-m` switches the model for the resumed run, for example to escalate.
  - Threads live in their account's home: resume with the same `CODEX_HOME`. (A re-login inside one home keeps its threads.)
- **Follow**: the background task's exit is the completion signal. The final answer is in the `-o` file. Check how the run ended in the JSONL: the last `turn.completed`, or a `turn.failed` with its error.
  - On a usage limit, the run ends with `turn.failed` and "You've hit your usage limit".
  - Run `quota.mjs --fresh`: it says whether another account, a reset card or a wait is next. Resume once it's sorted.
  - First verify any write whose result is unknown, before redoing it.
- **Queue a message for a worker:** `codex queue --thread <session uuid> --message "<text>"` (codex-cli 0.166). Tested 2026-10-30 with `codex exec`: a message queued while the run is going is NOT seen by that run. It is delivered at the next `codex exec resume` of the thread. So it works as a mailbox (peers or the orchestrator can leave instructions anytime), not live steering. `--resume` tries to resume the thread on the local app-server daemon. Live mid-run delivery for daemon-hosted sessions is unverified. To change course now, stop the run and resume.
- **Long commands:** run preflights, builds, device runs and repeated suites through one detached watched wrapper that owns its children, parent watch and resource cleanup. Reuse `scripts/devbox-run.mjs` or `scripts/mini2-run.mjs` for remote commands and `scripts/heavy-build.sh` for local builds. Keep its log and publish an exit-code file atomically (write a temporary file, then rename it). Arm completion notification and end the turn, or make one blocking call: `node <skill>/scripts/wait-done.mjs <exit-file> --timeout 3600`. This watches the parent directory and also checks the exit file every second and at the deadline. It returns the command's exit code once published; a missing file at the deadline returns 124, while an empty file is reported as invalid. Create the parent directory before waiting to enable filesystem notifications. Use a fresh exit-file path for every run. Mask task logs before reading them. Never use sleep/poll loops or repeated short checks across model turns.
- **Task reuse:** start refuses a second live or unconfirmed worker with the same project/task name; route planning remains available while a worker is live. `--replace` is an explicit replacement override; it does not stop the predecessor. Existing managed cutovers retain their settlement checks. An idle thread below its context cap produces a `codex-worker --account <account> turn --thread <thread>` suggestion; use that existing thread for follow-up work.
- **Context and cost:** known Codex personal/TTADK and TRAE models compact at at most 240K, retaining lower limits for smaller windows. Model windows and routing order remain the same. Unknown models retain provider defaults. To compare UTC daily usage next week, run `node <skill>/scripts/worker-cost.mjs --lane trae=/path/to/trae/sessions --lane ttadk=/path/to/ttadk/sessions --since 2026-12-10`. It prints requests, mean input context, share over 272K and polling-turn share. Polling is inferred from tool patterns; missing turn IDs are reported as inferred turns. Cached input is included in context.
- **No Codex Claude Code plugin** (removed 2026-10-30 at the user's request): use `codex exec` or `scripts/codex-worker.mjs` (below). Add any missing capability (e.g. a review mode) to codex-worker, not via the plugin. Never use the model alias `spark`, which maps to a retired model.

## Live steering: codex-worker + an app-server hub (verified 2026-10-30, codex-cli 0.166)

**Hub recovery / persistence (user, 2026-11-13):** probe `codex-worker --account <name> list --limit 1` first;
start with `codex-worker --account <name> hub` only if unreachable, and tell the global-rules owner. An empty
successful list is reachable, not a restart signal. [KeepAlive templates and owner-only install commands](rules-enforcement.md#opt-in-launchd-hubs)
cover ttadk including its proxy, trae, and configured personal accounts; `hub --foreground` owns children under launchd, not Claude.

`codex exec` can't be steered mid-run, but the app-server protocol can: `turn/steer` injects a message into the running turn (taken
into account in that same turn), and `turn/interrupt` stops it. `scripts/codex-worker.mjs` wraps this. Every command connects to its account's
hub over WebSocket (`--account <name>`, default `main`), so the process that started a worker and the one that steers it can differ.

- **Hub**, one per account, localhost only, reused by every orchestrator. `codex-worker.mjs --account <name> hub` checks it and, if it's down,
  starts it detached (log in `<account home>/hub.log`) so it outlives your session. Running workers die if the hub dies. `CODEX_HUB` overrides the URL. The hub has no
  authentication: any local process can start or steer a thread on it, so keep it on 127.0.0.1 and only on a machine you trust. (The managed daemon's unix socket speaks WebSocket too; Node's
  WebSocket can't dial a unix socket, hence the TCP hub.)
- **After a re-login or plan change, restart that account's hub.** (To use another account, add it as a profile — see Several Codex accounts — rather than re-logging the main home.) It keeps the login it started with; after a re-login,
  hub calls can fail with `401 ... token_expired` (seen 2026-10-30 after the upgrade to Pro). Restart it only while no
  worker runs on it — `codex-worker.mjs --account <name> list` shows every thread `notLoaded` — by stopping that account's
  `codex app-server --listen <its hub>` process and running `codex-worker.mjs --account <name> hub`; quota identity is public registry metadata plus the hub's usage account id. A missing hub leaves login/identity unknown; never inspect login files to diagnose it. Tell the other orchestrators first. `codex exec` runs read the
  login fresh and aren't affected.
- **Start** a worker as a harness background task (its exit is the completion signal; it exits 0 on completed, 1 on
  failed/interrupted):
  `node ~/.agents/skills/project-orchestrator/scripts/codex-worker.mjs --account <name> start --cwd <workspace> --model <id> --effort <e> --sandbox <s> --name <worker> --log <task dir>/codex.jsonl --out <task dir>/codex-last.md "<one line pointing at the brief>"`
  `--effort` and `--sandbox` are required. Its first stdout line is `thread=<id> turn=<id>`. Record the thread in the ledger.
  On exit it prints `turn <status>`, the thread's token usage and `final: <first line of the final message>` — so the
  completion notice already carries the worker's `[<id>] DONE | QUESTION | …` line — and writes the whole final message to `--out`.
- **Stall alarm** (verified 2026-11-04). `start`, `turn` and `wait` exit with code **4** and print `stalled: …` when the
  turn has had no events of its own for `--stall-min` minutes (default 30; `0` turns it off).
  - The turn keeps running on the hub; the alarm only wakes you.
  - A running shell command can be quiet; inspect the actual turn and progress before declaring it stalled. Workers may not delegate.
    First check `status` and this turn's tools/output/progress, then report to its owner.
  - Then re-attach with `wait` as a background task, or steer or interrupt the turn.
  - It exists because a worker once sat silent for 18h with nobody noticing (video-agent W222).
- **Re-attach** after the orchestrator restarted (its background tasks, including the `start`/`turn` follower, are gone, but
  the turn keeps running on the hub): `codex-worker.mjs --account <name> wait --thread <id> --log <file> --out <file>`, again as a background
  task. It exits like `start` when the turn ends, or at once if it already has. Several clients can follow one turn.
- **Find** a thread whose id the ledger lost: `codex-worker.mjs --account <name> list [--cwd <workspace>] [--search <name>]` (hub and `codex exec`
  threads, newest first: id, updated, status, source, name, cwd).
- **Steer** the running turn: `codex-worker.mjs --account <name> steer --thread <id> "<message>"`. This is the messaging channel: relay peer requests,
  device handoffs and plan changes this way.
- **Interrupt**: `codex-worker.mjs --account <name> interrupt --thread <id>`. **New task** on the same thread: `codex-worker.mjs --account <name> turn --thread <id>
  --effort <e> --log <file> --out <file> [--model <id>] [--sandbox <s>] "<what changed + new task>"` (also as a background
  task); `--model`, `--effort` and `--sandbox` change it for this and later turns, e.g. read-only research, then a write task.
  **Status**: `codex-worker.mjs --account <name> status --thread <id>`.
- The log is app-server notifications: agent text is `item/completed` with `item.type == "agentMessage"`; the end is
  `turn/completed` with `turn.status`.
- Workers started this way use `approvalPolicy: never`, so the sandbox is their only bound; choose it by the rule under
  Permissions below. Nobody answers at the hub: codex-worker refuses every server request validly, and if a worker asks
  the user a question it is told to end the turn with a `QUESTION` final message (in tests, hub workers had no
  question tool at all).

## Several Codex accounts and reset cards (user, 2026-11-03)

**Accounts run side by side; nobody switches logins.** Each account is a profile in
`~/.claude/orchestrator/_shared/codex-accounts.json` with its own `CODEX_HOME` (so its own login) and its own hub port.
`main` is `~/.codex` on port 47321.

- **Add an account:** run `codex-worker.mjs account-add <name>`. It creates `~/.codex-<name>`, symlinks the main home's
  `config.toml`, `AGENTS.md`, `skills` and `rules` into it, and assigns the next hub port. The user then logs it in once
  with `! CODEX_HOME=~/.codex-<name> codex login`. After that, start its hub with
  `codex-worker.mjs --account <name> hub`. `codex-worker.mjs accounts` lists the profiles.
- **Name the account on every command.** `--account <name>` works with every codex-worker command (start, turn, wait,
  steer, interrupt, status, list, hub, usage, reset-credit-use). For `codex exec`, prefix `CODEX_HOME=<home>`.
- **Threads belong to their account.** Resume, steer and wait on the same account that started the thread. Record the
  account in the ledger next to the thread id. Memories and session history are per home; the shared `AGENTS.md`
  bridge still applies to every account.
- **Pick the account with `quota.mjs`.** It reads every account live through its hub. If a hub is down, it projects
  that account from its last reading and says so.
  - Its `lean` names the account for new Codex work: the one whose unused quota is lost first (its reset, or an
    earlier expiring card).
  - It flags a login whose hub still runs the old account. Restart that hub once no thread runs on it.

**Reset cards ("rate-limit reset credits").** `codex-worker.mjs [--account <name>] reset-credits` lists an account's
cards with their expiry. Redeeming a card puts the account's windows back to 0% and restarts their clock now. So the
card gains about `used + time-left/window − 1` windows:

- It is worth the most when the window is spent early in its cycle. With cards in hand, Codex is front-loaded.
- The quota comes first, then the cards (user, 2026-11-03). `quota.mjs` suggests a card only when:
  - every account is at ≥99%, or
  - a card would otherwise expire. A card that expires before its window resets sets a deadline to spend that
    account by, with a break-even usage below which the card isn't worth redeeming.
- Send a separate decision card for each reset. On its `asked` row in `board/cards.ndjson`, set `action: "reset-redemption"` and `scope: {"account": "<name>", "cardId": "<credit-id>"}`. Record the user's actual choice with `node scripts/user-queue.mjs answer <card-id> --choice "<user's words>" --approved yes|no`. Do not redeem if unanswered or declined.
- Redeem with `codex-worker.mjs [--account <name>] reset-credit-use --key <new uuid> --credit <id> --user-ok <card-id>` within 24 hours of approval. Reuse the same key only to retry that exact attempt. `approval.mjs add --reset-redemption` is optional for recording the approval against a route; the redemption command takes the board card ID, not the route grant ID.
- After redeeming, run `quota.mjs --fresh`.

## TTADK (company gateway) as a Codex account (user, 2026-11-07)

TTADK serves the company's model gateway, which includes GPT-6.1 Sol. It runs the same Codex binary, so `codex exec`,
resume, the read-only sandbox and hub workers behave as with a ChatGPT account (verified 2026-11-06/07).

TTADK is a company lane. Both company accounts participate in expected-finish ranking; capability-only work stays on a compatible harness.

### Setup on a new machine

1. Install the CLI: `npm install -g @byted/ttadk@latest --registry=https://bnpm.byted.org`.
2. Log in to SSO once. The user runs `! ttadk auth login sso`. The session lasts about two weeks; `quota.mjs` warns 72 hours (three days) before it ends.
3. Run `node <this skill>/scripts/codex-worker.mjs ttadk-setup`. It:
   - checks `ttadk`, the SSO status and at least one usable qualified Codex model in the fresh catalog; Sol is preferred when listed, but its absence does not invalidate other usable models;
   - creates `~/.codex-ttadk` with the gateway provider config (auth through `ttadk get_params --sso sso`);
   - symlinks `AGENTS.md`, `skills` and `rules` from `~/.codex`;
   - registers account `ttadk` (kind `ttadk`) on the next hub port.
4. Start its hub: `codex-worker.mjs --account ttadk hub`. Hub workers need it; `codex exec` runs don't.
5. For browser work, also run `codex-worker.mjs --account ttadk browser-setup` (see the next section).

### Models and routing

- **Models:** the gateway's codex list is `ttadk models -f json` (agents including `codex`). As of 2026-11 it has
  `gpt-6.1-sol` and `gpt-5.6-terra`, but no Luna, Astra or GPT-6.1 Terra. The image tool isn't served either.
- Company lanes win a finish-time tie within three minutes. Browser tasks require a ready compatible bridge and desktop tasks require the native computer-use capability.
- **Web search, through a local proxy (verified 2026-11-07).** Image input works on the gateway as is; web search
  needs this setup. Every TTADK worker gets it, as on ChatGPT accounts and Claude Code, where it is on by default.
  - *Why:* Codex sends its hosted `web_search` tool only to OpenAI's own provider; to TTADK it sends none ("NO WEB
    SEARCH TOOL", also with `web_search = "live"`). With `supports_standalone_web_search = true` it calls OpenAI's
    `/alpha/search` endpoint instead, which the gateway doesn't have (404). The gateway does run the hosted tool when a
    Responses request carries it: a direct call returned `web_search_call` items.
  - *How:* `scripts/ttadk-search-proxy.mjs` listens on 127.0.0.1 only and adds `{ type: "web_search" }` to every
    `POST /responses`; everything else passes through unchanged (SSO auth and headers included). `ttadk-setup` points
    the account's own provider (`ttadk_app`) at it and registers `searchPort` (hub port + 100) on the account.
  - *Use:* nothing per task. `hub`, `start`, `turn` and `wait` bring the proxy up when it isn't running, and exit 6
    with `proxy-unavailable:` when they can't; the task is then re-routed with `--exclude-account ttadk`. A TTADK
    `codex exec` bypasses codex-worker, so route.mjs prefixes it with `codex-worker --account ttadk proxy`.
    `codex-worker --account ttadk proxy` also starts or checks it by hand.
  - *Dependency:* every TTADK model call now goes through the proxy, so a proxy that can't start takes TTADK out (and
    the routing falls back), not just search.
  - *Privacy:* every worker brief, on any vendor, says that search queries go to the public internet and must not carry
    internal code, internal project or product names, people, internal URLs or secrets.
  - *Measured:* the codex release question answered correctly (0.167.0, published 2026-11-06, checked against the
    GitHub API): 20s on a hub worker, 14s with `codex exec`; browser use unchanged. Log: `<home>/search-proxy.log`
    (method, path, status; never headers or bodies).
  - *Tried first:* a separate provider for research only, which needed a second app-server, because a thread can't
    switch providers inside one hub (turn/start: "This chat uses ttadk_search, but your current provider is
    ttadk_app"). Dropped, since official Codex and Claude Code search on every task anyway (user, 2026-11-07).
  - *Alternatives considered:* Ferry (a colleague's local gateway onto TRAE's models, with its own `/alpha/search`)
    rides the user's personal TRAE quota, and TRAE bans heavy unattended use, so it is not used for workers.
- **Quality:** a 40-run benchmark against ChatGPT's GPT-6.1 Sol showed equal pass rates, the same reasoning-token
  scaling with effort, and equal output speed. Small calls carry about 5s of extra latency.

### Health and fallback

`quota.mjs` and `route.mjs` treat TTADK as usable when the `ttadk` CLI is present, the SSO session is active and the
gateway lists a healthy, qualified Codex model. The hub being down only matters for hub workers, and the router says to start it.

There is no concurrency cap (user, 2026-11-07):
- The gateway limits queries per minute. About 90 per minute sustained was fine; a burst of 20 simultaneous starts got
  throttled.
- **Token quota (measured 2026-11-08).** Not unlimited: each user gets a fixed number of tokens per day, about 500M
  (input + output, cached input counted in full; models weigh differently, Sol ×1), plus an hourly cap, shared by all
  models. Over it the gateway answers 403 `quota exceeded: Daily Limits exceeded. Resets at <ISO>` (16:00 UTC for the
  daily one) to every model. A day of TTADK-first work used it up in about 8 hours. The proxy records the limit in
  `<ttadk home>/quota-limit.json`; `quota.mjs` then shows TTADK paused until the reset, and `route.mjs` routes normal
  work that TTADK would take to personal quota behind a "needs the user's OK" gate: the orchestrator asks the user once
  whether to go on now or wait for the reset (user, 2026-11-08). "Go on": launch, and pass `--urgent` for TTADK's work
  until the reset; "wait": hold it until then. Only a matching stored scoped approval authorizes personal quota on a company device; urgency alone does not. High stakes ask too (user, 2026-11-09). `codex-worker` prints
  `quota-exhausted:` for such a failure: don't retry, and don't try another TTADK model. Usage dashboard:
  `https://gdp-portal.bytedance.net/llmbox/dashboard` (extra quota can be requested there; that is the user's call).
- **Where the daily number comes from (user-approved 2026-11-13).** `quota.mjs` reads TTADK's own quota from
  `GET https://llmbox-global.byteintl.net/api/v1/user/quota` (the LLMBox dashboard's API; response shape from its
  frontend, not yet confirmed against a live account) and prints `ttadk day 37% used (185M / 500M) resets …`; at ≥80%
  the lean warns that TRAE takes over when it runs out. The token comes from the ttadk CLI itself
  (`ttadk auth token jwt`, falling back to `ttadk auth token sso` for LLMBox's `Authorization: Bearer at-…`), is used in
  memory for this one read-only query and dropped: **the approved exception to the credential rule, scoped to this query
  inside `quota.mjs`/`lib/state.mjs`**. No worker may open, print or copy it, and it is never written to the quota cache,
  a log or an error. A failed or unidentifiable read sets `usage:null` and `usageError` (short reason, e.g.
  `llmbox HTTP 401`); it never affects TTADK's health, and `route.mjs` does not use the number yet.
- **A rate-limited run is retried once on TTADK.** `codex-worker` prints a `rate-limited:` line when a turn fails that
  way.
- If the retry fails too, or the run fails for TTADK reasons (SSO, auth, gateway error), re-route with
  `route.mjs … --exclude-account ttadk`.
- **A hub that answers but can't start threads** (any account; 2026-11-08: `-32603: thread startup task stopped
  before completing`, hub.log `provider auth cwd must resolve`, after the hub's working directory was removed).
  `quota.mjs` checks two things that cost nothing: the hub process's working directory still exists, and hub.log has no
  panic in the last 30 minutes since the hub's last start (a one-off panic ages out, 2026-11-09). When either fails it marks the account (TTADK: unavailable; ChatGPT: not live) and
  prints the restart: once its running turns finish, `kill <pid>; cd ~ && codex-worker.mjs --account <name> hub`.
  `hub` itself starts from `$HOME`. The real probe, one tiny thread (`start --cwd ~ --effort low --sandbox read-only
  "Reply OK"`), takes seconds, so run it only after a start fails that way, and in the nightly review.
- Record repeated TTADK trouble in the ledger; the nightly review reads it.

### Data

The guide states no data-security rules, and a compliance question about it was taken offline. Use it for TikTok/ByteDance
engineering work. Ask the user before sending other companies' or personal data through it.

## TRAE CLI as the second company account (user, 2026-11-08)

Rank authorized Codex lanes by expected finish. Compare measured starts before an unmeasured fallback and retain approvals for both the primary and second reviewer.
User, 2026-11-13: restrictions are unrelated to our concurrency/quota; never lower concurrency for fear of queueing.
For LLM use, only QPM/TPM throughput limits matter; impose no total-cost caps. Provider daily buckets and queues
remain routing telemetry, not local spending/concurrency caps. Reports must name the concrete worker model
(e.g. `TRAE GPT-6.1-Sol high`), not just "TRAE".

- **What it is.** TRAE CLI (`traecli` / `traex`) is the company's official agent CLI (the compliance FAQ lists it as
  cleared), a fork of Codex maintained by the TRAE team, with its own model pool, separate from TTADK's. Models include
  GPT-6.1-Sol, GPT-6-Astra (often queued), GPT-5.6 Sol/Terra, GPT-5.5, Seed and DeepSeek-V4.1-Flash; TRAE gpt-5.6-luna and Gemini are excluded; no Opus on this
  account, no Kimi.
- **Same harness as Codex for GPT-6.1-Sol** (compared 2026-11-08): the same "You are Codex…" base prompt (about 28 lines
  differ, in the plugin/app section), the same tools (code mode, unified exec, freeform apply_patch, multi-agent v2, web
  search). A 5-check test (fix + tests + AGENTS.md, web search, skills, image input, resume) passed on GPT-6.1-Sol and
  Gemini 3.1 Pro, and `traex app-server` worked unchanged as a codex-worker hub.
- **Browser on TRAE uses a different bridge.** TRAE still cannot use the ChatGPT Chrome / Computer Use plugins (their
  extension accepts only the OpenAI-signed Codex client, which we do not work around), so desktop `computer-use` and
  image generation stay on TTADK / ChatGPT / Claude. For `browser`, TRAE can drive the user's
  signed-in Chrome through Microsoft's Playwright Extension bridge when the user-pasted token file exists.
  `ui-browser` uses headless isolated Chrome for public/local UI checks. Other TRAE threads disable Playwright unless
  the launch explicitly requests a browser with `--browser-origins`.
- **Playwright Extension setup** (once per machine): install Chrome extension
  `mmlmfjhmonkocbjadbfplnigmagldckm`, copy the token shown by the extension to
  `~/.trae/playwright-extension-token`, and `chmod 600` that file. The token is created and pasted by the user; workers
  and setup code never extract it from Chrome or a profile, and capability checks only test that the file exists.
  `PLAYWRIGHT_EXTENSION_TOKEN_FILE` overrides the path for tests. Browser threads default to Chrome profile directory
  `Profile 1`; route/launch code can override it with `--chrome-profile-dir <name>`.
- **Setup** (once per machine): install (`sh -c "$(curl -fsSL https://code.byted.org/api/tos-proxy/download/traex_install.sh)"`),
  `traecli login --git-code` (no browser needed; `--sso` otherwise), then `codex-worker.mjs trae-setup` (registers
  account `trae`, hub port next free; writes into `~/.trae/traecli.toml`: `commit_attribution = ""`, `web_search = "live"`,
  network in workspace-write, `hatch-pet` off as on the main home; installs the same
  document plugins as the other accounts: documents, pdf, spreadsheets, presentations, template-creator, visualize) and
  `codex-worker.mjs --account trae hub` (starts `traex app-server`). Rerun `trae-setup` after a ChatGPT app update.
  Setup omits the global headless Playwright block by default. `trae-setup --headless-playwright` opts into it for
  direct CLI use. To remove the block written by earlier setup versions from an existing `~/.trae/traecli.toml`, rerun
  `codex-worker.mjs trae-setup --no-headless-playwright` (default setup also removes it). Setup backs up the config
  first and removes only its marked Playwright block; independently configured servers are preserved.
- **Same skills and instructions as the other Codex workers** (checked 2026-11-08): TRAE reads `~/.agents/skills`
  itself, and after `trae-setup` the skill list matches a TTADK worker's except TRAE's own two company plugins
  (`traex-guide`, `ai-contribution`, kept). Like every Codex worker it has no global AGENTS.md or Claude memory: the
  brief and the repo's own AGENTS.md carry the context.
- **Use.** Hub workers: `codex-worker.mjs --account trae start … --model GPT-6.1-Sol` (lower-case ids are mapped).
  One-shot: `traecli exec -C <dir> -s <sandbox> -m GPT-6.1-Sol -c model_reasoning_effort='"high"' --json -o <file> "<prompt>"`.
  `route.mjs` prints both. Sessions live in `~/.trae/cli/sessions`.
- **Health.** `quota.mjs` reads the account as healthy when the CLI is present, logged in and lists the current Sol or one
  of its fallback models (model-routing.md, "Fallback models on the company account"), its hub is sound, and it isn't
  paused. A popular model can sit "Queued for capacity": a hub worker then prints `queued: position N (state)` from
  TRAE's `queue/status` notifications (see "Queue position" below); let it wait, and interrupt only a worker with no
  events at all for 15 minutes, or an exec run, then re-route with `--exclude-model <its family>`.
- **Queue position** (user, 2026-11-13; 954 `queue/status` notifications in one 13-minute wait). Over the hub TRAE sends
  `queue/status` `{threadId, turnId, state: queued|waiting|ready, position, message}` while a turn waits in its model
  queue. `codex-worker start|turn|wait` prints `queued: position N (state)` on a state change or a ≥10% position move (at
  most one line a minute) and `queue cleared after Mm` when it becomes ready; `status --thread` shows the last state
  (or `no queue info`). These notifications carry the thread id, so they count as progress for the stall alarm — a queued
  worker is waiting, not stalled. `traecli exec` shows none of this (no hub), which is why an exec run still uses the
  15-minute no-progress rule.
  For company balancing, the follower also samples each model family's latest `{t, position, state, lowPriority}` into
  `<trae home>/queue-state.json`. Writes are atomic and coalesced to at most one per minute across workers. A `high`
  observation retains a position above 300 for 30 minutes even after a later ready event. Other threads' events are
  ignored. This is best-effort telemetry: it never holds a worker or reduces concurrency. `quota.mjs` reads it live,
  ignores observations older than 30 minutes, and appends it to each quota refresh snapshot with per-model CLI load.
- **Automatic queue handoff** (user, 2026-11-14). `route.mjs` passes `--route-args '<JSON argv>'`,
  `--auto-reroute-depth N` and, on slow/unknown lanes, `--queue-patience-min M --alt '<alternative>'`.
  Enabled initial company queues use the shared fixed 20-minute handoff predicate, with remaining wait above 20 minutes measured over at least five minutes or five minutes
  without movement permitting an earlier switch. Exhausted quota with unknown wait qualifies only after five minutes. Forecasts remain admission
  evidence before launch. Policy-disabled legacy patience compares elapsed wait and supported drain forecasts
  with its bounded deadline. The generic stall alarm defers to queue patience. The follower calls `route.mjs`
  with original flags, the same `--failures`, an `--exclude-lane account:model`
  for the slow lane and depth N+1. `--queue-alternative` retains the structured route alternative, so TTADK may run
  the same model after its reset. Reroutes remove `--fresh`; quota identity never parses credential files. It launches a fresh company hub thread with the same brief and a git status/diff
  continuation header, follows that child, and returns its result to the original caller. Each hop prints
  `rerouted: <from> (queued P, waited M min) → <to>` and logs a `kind:'reroute'` plus the child's launch.
  A fresh successor (including a thread-size handoff) gets a masked preamble built from local task artifacts and
  predecessor notes: paths and sizes, standing constraints, and reported commit SHAs that may exist only
  in local worktrees. Same-account successors can also receive quoted `task.md` contents (up to 8 KiB) and
  a short, current final-message excerpt unless either block triggers the content detector. Cross-account
  successors get the paths, not the excerpts. Only text after the unquoted owner-message boundary is the
  owner's new instruction; `reroute.json` stores that message without the preamble. The follower prints
  `reroute-handoff: added successor preamble` and links the confirmed new thread to the task board.
  A same-thread continuation does not get a preamble or a new board link.
  Unavailable TRAE models at thread/turn start and first-request vendor restrictions (983) use the same guards.
  Never automatically hop after tools, reasoning or output; a ready hint alone does not prove work. Never hop background tasks; at most two automatic hops.
  A held resource or unknown resource-bound metadata stops the handoff: the owning wrapper returns its holds
  on exit, never another task's holds. Acquire device/build resources only after the first model response.
  Queue replacements acknowledge dispatch before source interruption, with an acceptance budget aligned to
  the 300-second hub setup deadline. Source interruption uses a three-second RPC budget and bounded readback.
  An unknown interruption records source-unconfirmed and keeps the source follower attached while it resolves the
  two exact turns. Unverified rollback blocks the task with an owner alert naming both workers. The next owner
  mine/watch pass reconciles durable cutovers after controller loss. Staged results publish only after commitment.
  Router/start failure retains the queued source and re-arms its notice. `reroute.json` retains selected options,
  candidate traces and source/successor identities,
  route argv and the continuation prompt for recovery; a followed child's later deferral record remains authoritative.
  Failed automatic choices retry after 2, 4, 8, 16 and at most 30 minutes; reminders cannot shorten the delay
  and only the first failure wakes the owner. A manual receipt prints pending until acceptance and cutover settle.
  Approval/personal quota stops with `reroute-needs-user`, exit 8; deferral writes `reroute.json` with the full
  route and `deferUntil`, exit 9, for the orchestrator's timer (no worker timer or long sleep); depth limit exits 10.
  A policy block is never resent to GPT. Only an already `--security`/`--adversarial` route can auto-hop, with
  `--adversarial` added and `--defensive` removed. Signing is never automatically launched by a Codex worker.
  Legacy launches without route args keep exit 7 handoff behaviour. Outcome chains are derived from hop records;
  nightly `routing.automaticReroutes` reports waits and observed faster/slower/unknown starts, not assumed speedups.
  Required company second opinions are followed separately with their routed read-only sandbox and separate reports;
  any personal secondary pick also stops the hop for approval, even when the original route carried `--urgent`.
- **Per-model daily quota** (user-approved 2026-11-13). The hub answers the read-only `model/internalUsage/read` with
  `{dailyUsage:[{quotaKey, quotaLimit, quotaUsed, quotaRemaining, usagePercent, isDepleted, periodStart, resetTime}],
  usage:{usage_percent, quota_remaining, quota_limit, is_depleted, reset_time}}` — one independent daily (24 h) bucket per
  model, plus the aggregate weekly pool (TUI "Weekly quota"). Amounts are strings, times unix seconds;
  `model/list` maps each model to its `businessMetadata.internal_daily_quota_key` (null for Seed, DeepSeek and older GPTs:
  no daily bucket). `codex-worker.mjs --account trae usage` prints this as `{kind:'trae', dailyUsage, usage, modelQuotas}`;
  `state.mjs` stamps the normalized quota with `sampledAt`; daily readings older than 30 minutes or without a valid
  sample time are unknown, even if resetTime is still in the future. Cached reads preserve the original timestamp.
  `quota.mjs` shows one row per model with a daily bucket plus the weekly row. A depleted bucket (`isDepleted`) moves only
  that model into TRAE's **low-priority queue** (`queue/status` `modelQuotaLowPriority: true`; requests then wait with
  positions in the hundreds). For new dispatches compare completion within the task's tier (see model-routing.md,
  "Difficulty-tiered company model choice"): hard work stays on Sol/Astra, normal work keeps its quota-bearing 5.6
  order then bucket-free DeepSeek, and light work prefers bucket-free models. Per-model fresh queue/progress evidence
  controls the estimate; depletion alone proves no delay. A faster reset produces an explicit ledger/timer dispatch,
  and a launch with missing lane evidence carries queue patience. Never launch a duplicate of an accepted queued turn.
  Keep parallel task concurrency unchanged. A bucket at ≥80% with priority quota left starts now unless fresh lane
  congestion changes the completion estimate. `account/rateLimits/read` does not work for this login.
- **Pause after failures** (`scripts/lib/trae-health.mjs`, user 2026-11-08). codex-worker records every failed or
  stalled TRAE turn and clears the record on a completed one. Failures count **per model family** (gpt, deepseek,
  gemini, seed…; 2026-11-10: TRAE restricted only GPT while the others kept working): a paused family's models drop out
  of `route.mjs`'s choices and the next family takes the work. Auth failures, and failures noted without `--model`,
  pause the whole account: then `quota.mjs` shows TRAE unavailable and `route.mjs` skips it (TTADK if usable, else the
  personal-quota OK gate). codex-worker knows each thread's model (`<trae home>/thread-models.json`), so a later `turn`
  or `wait` records against the right family. Pauses by kind (user, 2026-11-08):
  - transient — queue full (`request queue size is exceed`, first seen 2026-11-08; it reflects TRAE's overall load, not our own concurrency — user 2026-11-11: don't run fewer TRAE tasks because of it),
    rate limits, gateway errors, timeouts, stalls: two within 15 minutes pause it for 5 minutes, then 10, 20, at most 30
    while pauses follow each other without a success (the backoff starts over after a success or an hour clear);
  - auth — not logged in, 401, expired token: 30 minutes, lifted as soon as `login status` is fine again;
  - vendor restriction — `Model access temporarily restricted` / `access restricted` or code 983: pause that family
    until the next 00:00 UTC strictly after the failure (08:00 China time; user, 2026-11-12). TRAE's FAQ specifies this
    recovery time; the 11-10..12 retro found every block lifted just after 00:00 UTC and every earlier 30-minute probe failed;
  - OpenAI cyberPolicy block — `codexErrorInfo=cyberPolicy` / "flagged for possible cybersecurity risk" (2026-11-13):
    on TRAE it is recorded like the 983 restriction above (family out until the next 00:00 UTC, then probed) and printed
    as `trae-restricted:`; `codex-worker` also appends `kind:'policy-block'` to the route log for the nightly review on
    both accounts. TTADK writes only that policy-block row and never pauses. Never retry the thread or resend the content
    to another GPT account; re-route with `--adversarial`;
  - other hard failures — quota used up, banned, 403 Forbidden: a family's pause is 30 minutes, then a recovery probe;
    whole-account pauses back off 30, 60, 120, at most 240 minutes while they keep coming without a success.
    codex-worker prints `trae-paused:` when it pauses.
  - model unavailable — `is unavailable because its metadata could not be resolved`, `model … not found | does not exist |
    unsupported`, or `-32600` together with "model" (TRAE dropped Gemini from its list, 2026-11-13): applies to the
    **model**, not its family. One failure pauses just that model id for 6 hours (no probe; the next real launch tries
    again) while its family-mates stay usable, and `route.mjs`/`quota.mjs` say so. A `thread/start` failure is recorded
    too, and codex-worker prints `model-unavailable: <model> isn't available on TRAE; re-route (route.mjs skips it now)`.
  A `traecli exec` run bypasses codex-worker: record its failure
  (or a run you interrupted) with `codex-worker.mjs --account trae note-failure --model <model> "<error>"`. To lift a
  pause by hand, delete `~/.trae/worker-health.json`.
- **Recovery probe** (user, 2026-11-10, updated 2026-11-12). A model family's vendor restriction waits until the next
  00:00 UTC (08:00 China time); other hard pauses (quota, banned, 403) wait 30 minutes. When it ends the family stays
  out of routing until a probe succeeds: the next `route.mjs`/`quota.mjs` read starts `codex-worker.mjs --account trae
  probe --model <its model>` in the background (one read-only "reply OK" turn at low effort through `traecli exec`).
  OK → the family is back (verified end to end 2026-11-10: about 20 seconds); a failed restriction probe waits until
  the following 00:00 UTC, even if its error differs; other hard failures wait 30 more minutes. Probes are claimed
  once when due, with the existing 10-minute stale-claim retry. No restriction probe runs before its reset. Transient pauses (queue full)
  still just end. The whole-account pauses (auth, or failures noted without `--model`) keep the backoff above. Verified 2026-11-10: a DeepSeek-V4.1-Flash hub worker on TRAE
  searches the web like Sol does.

## Browser use (and Computer Use) on a Codex worker (verified 2026-11-07)

**Which accounts count as browser-ready** (2026-11-10): an account marked by `browser-setup`, or any Codex home whose
`config.toml` has the `node_repl` MCP server with the browser service — the ChatGPT app writes that itself into its own
home (`~/.codex`, account `main`), so `main` is ready wherever the ChatGPT app is installed and set up for Chrome.
Two browser runtimes can ask for site/app approval: `node_repl` (browser-setup's config) and `cua_repl` (the ChatGPT
app's unified-computer-use plugin, enabled on the app's own home). codex-worker answers both from `--browser-origins` /
`--computer-use-apps` (2026-11-10: it used to accept only `node_repl`, so on the MacBook's `main` every site was declined
as "The user declined approval"). Each answer is logged to `--log` as `accessApproval`; an unrecognised request is
declined and logged with its raw content.
Browser and desktop threads (`--browser-origins` / `--computer-use-apps`) start with the ChatGPT app's
unified-computer-use plugin turned off for that thread and `approvalsReviewer: "user"` (2026-11-10): under the CLI hub,
`cua_repl` accepted the site approval and then failed every call with "Cannot read properties of undefined (reading
'timeoutMs')", and an account set to auto-review declined approvals itself. They use `node_repl` with the chrome plugin
instead, the path verified on TTADK and `b`. Only that thread changes; the app keeps its plugin.
codex-worker also gives those threads developer instructions on how to start (2026-11-10: a MacBook worker followed a
Claude skill and looked for `mcp__claude-in-chrome__*` tools a Codex session doesn't have): use `node_repl`'s `js`,
bootstrap Chrome from `<chrome plugin>/scripts/browser-client.mjs` (`setupBrowserRuntime` → `agent.browsers.get("chrome")`
→ `documentation()`), `@oai/sky` for desktop apps, only the allowed sites/apps, no Claude tools or skills. Verified on
the mini's `main` (an app-configured home) the same day: example.com opened and read through `node_repl`.
The chrome plugin used for that bootstrap is the copy the installed ChatGPT app unpacked
(`~/.codex/.tmp/bundled-marketplaces/openai-bundled/plugins/chrome`), so it matches the app's `node_repl` and browser
service; a newer cached plugin with an older app (MacBook, app 26.1007, 2026-11-10) opened tabs and then failed every
page call with "Cannot read properties of undefined (reading 'timeoutMs')". Keep the ChatGPT app up to date on every
machine that runs browser workers.
- **App older than its Chrome extension.** The extension (`hehggadaopoacecdllhhajmbjkdcmajg`, under
  `~/Library/Application Support/Google/Chrome/*/Extensions/`) updates itself; the app doesn't. App 26.1007 with
  extension 1.26.1102 (MacBook, 2026-11-10) connected and opened tabs, then every page call failed with "Cannot read
  properties of undefined (reading 'timeoutMs')"; updating the app and restarting Chrome fixed it. codex-worker checks
  this before a browser thread starts and exits 7 with `browser-version-mismatch:` — ask the user to update the app.
`route.mjs` sends browser and ui-browser work to TRAE when the Playwright token
file exists and the qualifying model passes priority-aware admission (known high-priority quota ignores load and skips only above a 20-minute queue or on stall; low/unknown priority requires a confirmed start within 20 minutes and skips on stall or above 100% load without a fresh probe on that account and model), then to browser-ready TTADK, then to a browser-ready personal ChatGPT account (needs the user's OK), else personal Claude (also needs
the user's OK). `computer-use` never uses TRAE: it keeps TTADK → personal ChatGPT (needs OK). On a
new machine, set up the matching bridge for each account as described here.

For non-TRAE hub browser routes, the launcher owns a one-shot identity listener
and supplies its URL and expected marker. Only its exact live loopback origin
is pre-approved, without saving that approval; other origins still use the routed
allowlist. The unattended launcher, not a human, answers these origin requests.

### Playwright Extension browser threads on TRAE

Routing requires a positive Playwright Extension MCP readiness check through the
TRAE hub. A configured account or a pairing file alone is not readiness. If the
bridge is unavailable, the route gives the reason and tries the next eligible lane.

For a TRAE `browser` route or a launch with `--browser-origins` outside `ui-browser`, codex-worker injects a per-thread `mcp_servers.playwright` override:
our launcher running `npx -y @playwright/mcp@latest --extension --profile-dir-name 'Profile 1'`. No `--allowed-origins` is passed: Playwright's list takes only full origins or wildcard ports (no host globs such as `*.larkoffice.com`) and filters every request a page makes, so signed-in pages fail with `net::ERR_BLOCKED_BY_CLIENT` (live test 2026-11-14).
`--chrome-profile-dir` changes the profile. The per-thread server is our launcher `scripts/playwright-extension-mcp.mjs` (run with node), which reads the token file itself and passes the token to `@playwright/mcp` only through that child's environment. The token is never in the hub's environment (every worker shell inherits that), on argv, in TOML or in logs, so adding or replacing the token needs no hub restart.

For `ui-browser`, the per-thread server instead runs `npx -y @playwright/mcp@latest --browser chrome --headless --isolated`.
It needs no running signed-in Chrome or extension token. Other TRAE starts and resumes pass `enabled: false` for
`mcp_servers.playwright`, so an existing global headless block does not start a server for those threads. Browser modes
pass `enabled: true`, including when a global server is disabled. Every override includes a command and arguments:
TRAE rejects a disabled entry without a transport when no global Playwright server exists. The saved launch's route
arguments or routed-seat category and browser flags determine the same mode on subsequent `turn` calls.

Configuration evidence (TRAE CLI 0.214.1, 2026-11-16): in a throwaway `HOME`/`TRAE_HOME`/`CODEX_HOME`,
`traex mcp get playwright --json` reported `enabled: true` for a configured fixture command;
`traex mcp get playwright --json -c mcp_servers.playwright.enabled=false` reported `enabled: false` and retained its
transport. The installed CLI's `app-server generate-json-schema --out <fixture-dir>` exposes arbitrary `config`
objects in both `ThreadStartParams` and `ThreadResumeParams`. Launcher fixtures verify the override on both RPCs.
An isolated Codex CLI 0.167.0 app-server control with a fixture MCP command reported `runtimeStatus: disabled` and zero fixture
server starts for `thread/start` with `config.mcp_servers.playwright.enabled: false`; enabling it launched the fixture.
An isolated TRAE app-server `thread/start` probe stopped at `No Trae auth token available for Trae model fetch`;
no real hub or credentials were used, so live TRAE process suppression has not been measured in this change.

The worker uses Playwright MCP's `browser_navigate`, `browser_snapshot`, `browser_click`, `browser_type`,
`browser_fill_form`, `browser_take_screenshot`, and other `browser_*` tools. It does not use the ChatGPT runtime or
Claude browser skills. If the extension/browser is unreachable it reports BLOCKED with the exact Playwright error;
`Extension connection timeout` means the extension/pairing or the TRAE hub's Chrome-profile access needs repair; the
verified token flow does not show a manual approval dialog. The ChatGPT-app
version-mismatch guard does not apply to this bridge. The `--browser-origins` list is given to the worker as the set of sites it may visit; nothing enforces it technically on TRAE (unlike the per-site approvals on TTADK/ChatGPT), so the task brief is the scope boundary and the worker reports BLOCKED when a task or redirect leaves the list.

Live verification on this Mac (2026-11-14): `--extension --profile-dir-name 'Profile 1'` with the token in the named
environment variable connected without an approval dialog while the screen was locked. `browser_navigate` reached
example.com and the signed-in Lark Drive home. The MCP server must be spawned by the TRAE hub/thread, which has access
to the Chrome profile directory; an ordinary sandboxed test shell does not.

A non-TRAE Codex worker can operate the user's signed-in Chrome through the ChatGPT app's **Chrome plugin**. It can also operate
desktop apps through the **computer-use plugin**. Both use the local pieces the ChatGPT desktop app uses, and both work
with any model provider, TTADK included. Routing (updated by user, 2026-12-03): `browser` and `ui-browser` go to an eligible TRAE
Playwright lane (token present and the candidate passes the priority-aware 10-minute/120% admission rule), then browser-ready TTADK Codex, a browser-ready personal ChatGPT account, and Claude. The
two personal steps need the user's OK; re-run route.mjs after an account failure instead of choosing one by hand.

### Prerequisites (once per machine)

- **ChatGPT desktop app.** Install it and open it once. It unpacks the bundled plugins under
  `~/.codex/.tmp/bundled-marketplaces/openai-bundled/` and ships `node_repl` under
  `/Applications/ChatGPT.app/Contents/Resources/cua_node/`.
- **ChatGPT Chrome extension.** In the ChatGPT app, go to Settings > Computer use > Google Chrome and install the
  extension; this also registers the native host `com.openai.codexextension`. Verify with
  `node <plugin>/scripts/check-native-host-manifest.js --browser chrome --json`. Setup also checks the running
  native host by executable path; it never reads Chrome's Local State or profile. EPERM/EACCES during the manifest
  check prints a note that verification is unavailable from this session and continues to the running-host check.
- **macOS permissions (computer use only).** "Codex Computer Use" needs Screen Recording and Accessibility, which the
  ChatGPT app's computer-use setup asks for.
- **Account config.** Run `codex-worker.mjs --account <name> browser-setup` on an account with its own config.toml,
  such as `ttadk`. It refuses a home whose config.toml is a symlink to `~/.codex`. It writes:
  - the main home's plugins, installed with `codex plugin add` (an enabled entry in config.toml alone does not install
    a plugin; before 2026-11-07 TTADK ran with none of them): `chrome`, `computer-use` and `visualize` from the app's
    bundled marketplace, and `documents`, `pdf`, `spreadsheets`, `presentations` and `template-creator` from the
    primary runtime (`~/.cache/codex-runtimes/codex-primary-runtime/...`, unpacked by the ChatGPT app; their
    dependencies live there too). They are skills and hooks, so they work on any model provider (user, 2026-11-07:
    align the accounts). The marketplace name `openai-bundled` resolves only on the app's own home, so other homes
    list the same plugin dirs through `<home>/marketplaces/chatgpt-bundled` (rebuilt on every run, plugins symlinked
    to the app's unpacked copy). Rerun `browser-setup` after a ChatGPT app update.
  - Not enabled: the in-app `browser`, `codex-app-tools`, and `unified-computer-use`, whose `cua_repl` needs the app's
    browser access host (a CLI run gets "The browser access host is unavailable", tested 2026-11-07); ChatGPT
    connectors (Gmail, Drive…) come with a ChatGPT account and don't exist on TTADK;
  - `node_repl` with `default_tools_approval_mode = "approve"` (otherwise CLI runs refuse its calls outright);
  - `CODEX_CLI_PATH` in the node_repl environment, derived from the ChatGPT app bundle when its Codex CLI is an
    executable file. ChatGPT.app 26.1117 and newer require this for managed execution. The router reports
    `not configured: CODEX_CLI_PATH` and skips a home whose path is absent or unusable;
  - `NODE_REPL_TRUSTED_SERVICES = {"sky":"@oai/sky/service","browser":"@oai/browser-desktop/service"}`. The ChatGPT app
    sets this itself; without it the CLI fails with "Trusted RPC service is not configured: browser", or with "sky
    requires node_repl" for computer use.

  It then marks the account `browser: true` in `codex-accounts.json`.

### Running a browser worker

- **Claude-in-Chrome machine proof.** Run the router's complete printed Claude browser launch
  on the target machine. `launch-claude-worker.mjs` starts a loopback-only, one-use identity
  listener and includes its exact URL and expected marker in the worker prompt, allowing
  that URL only for verification. The listener stays available after `claude --bg` returns,
  until its first valid hit or ten-minute expiry; a failed launch closes it immediately.
  For a manual launch, run `node scripts/browser-identity.mjs serve --once` on the target
  and include its loopback URL and expected token in the brief's allowed verification scope. Before task actions,
  list connected browsers and select each candidate by current id, opening that URL in a new tab. Continue only
  on the browser whose page shows the exact token; otherwise BLOCKED. Names, `isLocal`, a remembered id alone,
  or a sole browser are insufficient. A remembered id is only a first candidate; after proof stay on that browser
  and use task-created tabs. The helper defaults to ten minutes (`--minutes N`) and reads no login stores.
- **Hub workers only.** Per-site approval ("Allow Browser use to access <origin>?") and per-app approval arrive as MCP
  elicitations. Only `codex-worker` can answer them: `--browser-origins` takes origins or host globs such as
  `*.bytedance.net`, and `--computer-use-apps` takes bundle ids. Those flags start the thread on-request; the worker
  accepts listed sites and apps for the session, declines everything else, and logs each decision.
  - `codex exec` can't answer elicitations, so it can't reach any site.
  - The official `[browser_use.origins]`, `[browser_use.default_origin_policy]` and `[computer_use.macos.bundle_ids]`
    config is not consulted on CLI runs (tested).
  - `route.mjs browser --browser-origins <comma list>` prints the command with the supplied sites plus configured internal domains. Missing sites are a usage error; `--origins` remains an alias. `--computer-use-apps <bundle IDs>` scopes desktop launches (`--apps` alias). Scope flags persist in `--route-args`.
- **Chrome must already be running.** In the read-only sandbox a worker can't check processes or launch apps, and the
  plugin's own docs say to ask before launching Chrome. Run `pgrep -x "Google Chrome" >/dev/null || open -a "Google Chrome"`
  before dispatching.
- **Computer use needs an unlocked screen.** A locked Mac shows no windows (`cgWindowNotFound`), and `codex-worker`
  exits 5 early. The ChatGPT app's "Locked use" unlock is reserved to its own turns by design. Don't try to reuse it.
- **Codex browser brief.** Paste these clauses into every Codex browser worker's brief:
  1. "Use the node_repl `js` tool (may appear as `mcp__node_repl__js`). First run:
     `const { setupBrowserRuntime } = await import("<chrome plugin>/scripts/browser-client.mjs"); const agent = await setupBrowserRuntime(); const chrome = await agent.browsers.get("chrome"); nodeRepl.write(await chrome.documentation());`
     and follow that documentation, including tab-claiming-chrome."
  2. "Work in tabs you create (`chrome.tabs.new()`). If your own click opens a new tab, you may claim exactly that tab:
     list `chrome.user.openTabs()` before and after the click, and claim the new entry whose URL matches the link. Close
     the tabs you created and any tab you claimed; claimed tabs are not closed automatically. Never read, touch or
     close the user's other tabs."
  3. "Read-only unless this brief says otherwise: don't submit, approve, buy or change settings."
  4. "Don't read cookies, passwords or storage. If a site is declined or sign-in blocks you, report BLOCKED with the
     exact error rather than working around it."
- **Measured (2026-11-07, TTADK Sol, read-only):**
  - Feishu wiki: read and followed a new-tab link; BITS and ByteCloud dashboards: read.
  - Google search: typed a query and pressed Enter; example.com: screenshot.
  - A site outside the allow-list was declined.
  - Each task took 50–110s. Claude in Chrome did the same suite in 4–20s, because Codex reloads the plugin and its
    docs on every run.
- **Fragility:** this relies on ChatGPT.app internals (`NODE_REPL_TRUSTED_SERVICES`, the cua_node paths). After a
  ChatGPT app update, rerun `browser-setup`, or fix `config.toml` by hand if a path moved. If Codex browser work keeps
  failing, re-route with `--exclude-account ttadk` (it goes to Claude) and tell the user.
  - `browser-setup` writes the node_repl env the ChatGPT app writes for itself, including `env_vars` for the
    `BROWSER_USE_ACCESS_*` pass-through, `BROWSER_USE_AVAILABLE_BACKENDS = "chrome,iab,mcpapps"`,
    `BROWSER_USE_TINYSKY_ENABLED`, and `BROWSER_USE_CODEX_APP_VERSION`, which is read from ChatGPT.app's Info.plist.
    Rerunning it rewrites its own marked block in place.
- **"Browser is not available: chrome"** comes up even when everything is set up, if the extension's native host
  ("ChatGPT for Chrome", socket under `/tmp/codex-browser-use/`) is momentarily disconnected. On 2026-11-07 it came back
  on its own within a minute. `codex-worker` prints a `browser-unavailable:` line. Check
  `pgrep -f "ChatGPT for Chrome"`, wait a minute, and retry once. If it fails again, re-route to Claude.

## Permissions and environment

- The user's `~/.codex/config.toml` defaults to yolo (`approval_policy = "never"`, `sandbox_mode = "danger-full-access"`), which is the equivalent of bypass mode. On another machine, check it before assuming. The CLI flags are `-s read-only|workspace-write|danger-full-access` and `--dangerously-bypass-approvals-and-sandbox`.
- **Router default (user decision 2026-11-13):** writing workers on ChatGPT Codex, TTADK and TRAE use `danger-full-access`; `--mode` remains accepted but does not change that choice. A full-access worker may commit on its task branch only when the brief says so; never push to main, never force-push, and add no co-author/tool trailer. Claude workers separately always use explicit Bypass.
- **Review/test boundary:** non-writing categories, including reviews, default to `read-only` so a reviewer cannot edit the code under review. Pass `--runs-tests` when that task must run suites that create temporary/build files; it selects `workspace-write`, never full access. Pass `--sandbox workspace-write|read-only` only as an explicit narrower override for one Codex-family task.
- **Read-only device and resource checks:** use `route.mjs lookup --needs-res` or `route.mjs build-run --read-only --needs-res`. These lookups run through the hub so the launcher can verify the bounded permission profile before sending a turn. `RES_DIR` continues to point to the live registry for reads. Only `<res dir>/tmp/needs-res/<task name>` is added as a writable root, and `TMPDIR` points there. `status`, `holder`, `audit`, `slot-host`, and device-app check and guard need no writes to live state. Device-app claim updates the registry and requires a separately authorized writable route.

- **Signed-in CLI queries:** add `route.mjs ... --read-only --needs-cli lark,bytedcli` when the task needs an installed, already signed-in CLI. Codex `read-only` and `workspace-write` sandboxes block the keychain access these CLIs need. `--needs-cli` selects `danger-full-access` even with `--read-only` or a narrower `--sandbox`; it keeps the task's read-only intent, records `needsCli` and `readOnlyByInstruction` in the task spec, and prints the query-only instruction once. The brief must keep CLI use to queries, with no writes. A parent sandbox ceiling still applies. Without the flag, an explicit `--read-only` route prints a short keychain warning. This flag does not authorize reading or exporting login material; use the CLI's normal commands and report BLOCKED if they require login.
- **Cards do not widen sandboxes.** For approvable non-secret actions (pushes, external posts, installs), arrange a user card and let an authorized agent execute, not the user; never evade a sandbox/denial. See [permission plan](../SKILL.md#permission-plan).
- **Login material is forbidden for every worker:** never read, copy, load or inject login sessions, SSO/session tokens, cookies, CLI auth files such as bytedcli's, API keys, `.netrc`, browser profiles, or other people's/other apps' keychain items. Getting past a login gate by other means (for example a test-build patch or a test mode) is allowed (user 2026-12-10); only the login-material ban applies. Running an installed, already signed-in CLI (for example bytedcli) through its normal commands is allowed and expected; what is forbidden is reading, copying, exporting or injecting its auth files or session. Stop only when the command itself reports an authentication error. The same holds for ssh and git: let them use the user's normal ~/.ssh configuration and default keys through their own commands, and do not override GIT_SSH_COMMAND, `ssh -F` or IdentityFile to avoid them; what is forbidden is reading, copying, printing or exporting key material yourself. Service keys the user placed in a project's own configuration (for example the project's .env) may be USED by running that project's code or CLI, only to call that service's official API as the project does; never print, copy, write elsewhere or send them to another service, and never read keys, sessions or auth files that live outside the project. **Scoped exception (user card C-20261208-06, 2026-12-08; supersedes the PPE-only limit of rules 2026-11-24.5 for this one case):** for the VAK iOS enterprise single app (`com.ss.iphone.ugc.TrillInhouse1`), a worker may run the project's own two-step prod-default build flow, exactly as W1447 (build 327) did: first `python3 scripts/configure-mobile-prod.py --runtime-config <path-to-project-runtime-config>` — the worker passes ONLY the path; the project script reads that runtime-config and writes `apps/ios/VideoAgent/AgentDefaults.local.plist` in place — then `scripts/build-mobile-ios-input.sh`, which sets the non-secret flag `VAK_DEFAULT_ENVIRONMENT=prod` so the project's OWN build code bakes the prod connection credential into the official package. A cleanup trap removes the plist and derived properties after the build, and loose app copies are removed before signing. The worker passes paths only: never cat/copy/print the runtime-config or the plist, never read the raw credential value, and never add `set -x`/xtrace or echo it. This carve-out is limited to that app and that flow for the prod default the user approved; it widens nothing else. A prod iOS release built this way still goes through VAK's normal release gates (`/install` advances only then). Missing login or authorization means BLOCKED with what needs signing in.
- **Our own registered test packages may be signed** (user-authorized 2026-11-13): `--signing` retains the scoped signing note and full-access policy. Manifest and hash must be in `~/.claude/orchestrator/_shared/user-signing/registry.json`; identities must be on the user-approved `~/.claude/orchestrator/_shared/user-signing/identities.json` allowlist (rules owner maintains dated approvals): H6 keychain identity for iPhone 8; cosign team DH59R4RNRY development certificate + profile 3JVMQQBHUR for iPhone 11, valid to 2027-09; repo-committed Android debug keystore. Only orchestrators write registry entries; signing workers treat registry.json and identities.json as read-only. New identities require a new user approval card and allowlist entry; a worker needing a new entry or an unlisted identity reports BLOCKED. If H6 is locked, pass only its one designated password file through stdin, never argv/env/logs. Android's repo debug passphrase from build.gradle goes through file descriptors such as apksigner file:/dev/fd/N, never argv. Never export/copy/print/log passwords or keys; report PASS/FAIL, certificate fingerprint and hashes; write a receipt under user-signing/receipts/; re-lock the keychain unless another registered signing run is active; never sign production/release packages or touch other keychains. Anything outside scope is BLOCKED and needs a user card. A Codex worker never auto-launches a signing hop.
- **A `workspace-write` override can't run git writes** (verified 2026-10-30): Codex keeps every git metadata dir read-only in it — the worktree's `.git`, the main repo's `.git/worktrees/<name>`, even when added as a writable root — so `git add`, `commit`, `fetch` and `rebase` fail with "Operation not permitted". That is deliberate (a sandboxed write to `.git/hooks` or `.git/config` would run outside the sandbox at the next git command), so don't work around it. Brief such workers to edit only, leave the changes uncommitted and report the changed files and a commit message; then review the diff and commit yourself. If the diff touches hook scripts or their config (`.husky/`, `.pre-commit-config.yaml`, `core.hooksPath` targets, package scripts run by hooks), commit with `--no-verify` or ask the user, since your commit would run them unsandboxed. Its network follows `[sandbox_workspace_write] network_access` in `~/.codex/config.toml` (on in the user's config); `--network on|off` overrides it per worker or turn.
- **Quota**: `codex-worker.mjs [--account <name>] usage` prints a ChatGPT account's windows, reset cards and id as JSON (`quota` the windows only); `scripts/quota.mjs` combines every account with Claude's (see SKILL.md, routing). A TTADK account has no windows; `quota.mjs` reports its health instead (see TTADK above).
- **Read-only tasks**: the router passes `-s read-only` by default for non-writing categories; say "read-only" in the brief.
- **Skills**: `~/.codex/skills` is symlinked to the same skills directory, so Codex sees most skills. Some can be disabled per skill in config.toml under `[[skills.config]] enabled = false`.
- **Memory**: `~/.codex/AGENTS.md` bridges to Claude: it tells Codex to read `~/.claude/CLAUDE.md`, then the memory files a brief's "Relevant memory" section names, then the `memory/MEMORY.md` of the project its working directory maps to. That is only an instruction (in a 2026-10 sample, about 4 of 7 real worker runs read any Claude memory), so the brief's "Relevant memory" section, as SKILL.md describes, is what makes it reliable. Tested 2026-10-30 on Luna `low`: given only a list of memory paths, it answered without opening any file; told "before anything else, read each of these with a shell command; they are required input", it read them and `~/.claude/CLAUDE.md` and answered both questions correctly. What Codex learns goes to its own `~/.codex/memories/`, which Claude never reads; the report's "Durable lessons" section brings it back.
- Codex has no Artifact or Claude Docs tools. Feishu work goes through `lark-cli`, which the lark skills document.

## Sub-agents inside a Codex worker (verified 2026-11-04, codex-cli 0.166)

Historical capability evidence only, not current permission. In the 2026-11-04 experiment a Codex worker could spawn its own sub-agents: the `multi_agent` feature is stable and on (`codex features list`;
`multi_agent = true` in `~/.codex/config.toml`). Tested with `codex exec` and with a hub `codex-worker start`, both on
Luna `low` with a read-only sandbox. In each run the worker spawned 2 sub-agents through `collaboration.spawn_agent`,
and both returned the right file contents.

- **Sandbox:** sub-agents inherit the worker's sandbox. A write in a read-only run failed with "operation not
  permitted".
- **Quota:** sub-agents spend the same account's Codex quota, never Claude's, and add nothing to the orchestrator's
  context.
- **Visibility:** the run's JSONL (`codex exec --json` or the hub log) shows only `collab_tool_call` items with
  `"tool":"wait"`. The spawns themselves don't appear there. Each sub-agent is its own thread under
  `<account home>/sessions/`, with `parent_thread_id` set to the worker's thread.

**Current rule (2026-11-18): workers do the work themselves, with no sub-agents or handing work/review to another model. They never ask to switch model/account or personal quota; report actual model/tool unavailability to the orchestrator. Starts, one-shot execs, resumes and automatic reroutes inject the latest worker digest plus the shared fixed operational clauses. Copy only task-specific route `notes` into briefs; `fixedNotes` in `--json` are diagnostics and need no copying. Default route text omits them; `--verbose` includes them. Claude launch commands inject the same rules with `--append-system-prompt`.**

Stop and SessionStart hooks and `codex-worker watch` push worker digest changes to running hub turns.
Use `codex-worker mine --owner <session-id>` to see running workers' versions and
`codex-worker rules-push --owner <session-id>` to retry. Pushes target running turns; finished workers and
stale followers whose hub status cannot be confirmed print `SKIPPED (not running: <reason>)` once per worker,
then stay silent until observed running again. A confirmed running worker that cannot be steered still prints
`NOT DELIVERED` on every retry. A live follower with unavailable hub status prints `UNCONFIRMED` and is retried.

Use `codex-worker retire --thread <id> --account <account> [--owner <launching-session-id>] [--reason <text>]`
to retire finished or unreachable stale workers. Legacy failed launches without a valid thread can use `retire --run <run-id>` with the same account/owner checks and live-follower refusal. Invalid, empty and boolean-like launch thread IDs or names are rejected before tracking. Ownership comes from `ORCHESTRATOR_OWNER` or the explicit
launching session; another owner cannot retire the worker. Retirement probes the configured hub without
starting it and refuses a confirmed running turn or a live follower whose turn cannot be confirmed.
`mine` hides retired workers by default; `mine --all` includes them and their retirement reasons. A later
tracked start/turn/wait revives the thread automatically. Retirement does not interrupt a turn or delete
its result, context, or pending completion. Help and unknown commands do not create tracker records.

To close an expired ask by its nightly review ID, run
`codex-worker close-question --question <id> --reason "<why>" [--owner <launching-session-id>]`.
Use `--account` if the ID matches more than one account. This works for retained history even if the
thread is no longer tracked or the question has no disposition item. It records a cancelled item
without sending a reply, waking the worker, or replacing an existing disposition. Use `reply` for an
unexpired ask, or `dispose <item-id> --as cancelled` if you already have the item ID.

## Differences from Claude workers

- **Messaging is one-way, from you to the worker.** Codex has no SendMessage or ListAgents, so it can't message you or peers, and
  peers can't find it by name. You (or a peer you give the thread id to) can reach it:
  - workers started through the hub (`codex-worker.mjs start`/`turn`): `codex-worker.mjs --account <name> steer` reaches the running turn
    immediately, and `interrupt` stops it. Relay device handoffs, changed plans and peer requests this way;
  - `codex exec` runs can't be steered: queue a message with `codex queue` (it's read at the next resume), or stop and resume.
  The worker still reports only through its files and its final message, so the brief must be self-contained:
  - the workspace and the files it must not touch;
  - the git and push rules;
  - device holds through `res` (Codex can run the script), taken as `--by codex:<thread id>`;
  - where to write the report, and to start its final message with `[<id>] DONE | QUESTION | BLOCKED | FAILED`. A question
    ends the run; resume it with the answer.
- **Keep on Claude workers**: anything that needs Artifact/Docs tools (browser/frontend work follows free TRAE
  Playwright Extension → TTADK → personal ChatGPT → Claude; desktop uses TTADK → personal ChatGPT), or a worker that must negotiate
  with peers itself. Device runs that share phones mid-run can go to a hub-started Codex worker: steer it with handoffs. It
  can't negotiate with peers, so you broker.
- **Verify before reporting.** Spot-check the cited file:line and commits, as for any worker.

## Image generation (verified 2026-10-30, codex-cli 0.166)

Codex has a built-in image tool (`image_gen.imagegen`; feature flag `image_generation`, stable and on by default; check with
`codex features list`). Claude can't generate images, and the user prefers Codex for every image-producing task (2026-11-03), so they all go to
Codex (`route.mjs image-gen`: personal gpt-6-luna `low` first (standing exception, no question), Sol `medium` when iteration needs judgment; the image tool determines image quality).

- **Run** a short `codex exec` as a background task, personal Luna (`gpt-6-luna`) `low`, `-s workspace-write`, in the folder the image should land in:
  `CODEX_HOME=<account home> codex exec [--skip-git-repo-check] -C <dir> -s workspace-write -m gpt-6-luna -c model_reasoning_effort='"low"' --json -o <dir>/codex-last.md "Generate one image with your image generation tool: <description, style, aspect>. Save it in the current directory as <name>.png and report the saved path." < /dev/null > <dir>/codex.jsonl 2>&1`
  The model only phrases the prompt and copies the file, so personal Luna `low` is enough; the image quality comes from the image
  tool, not the chat model. A test run (one 1254×1254 PNG, 1.5 MB) took about a minute and ~74K input (mostly cached) /
  ~300 output tokens.
- **Where the image is:** the tool writes to `<account home>/generated_images/<thread id>/exec-<uuid>.png`; the copy into the
  workspace is a plain `cp` the model runs, so ask for the name and folder explicitly. The image call itself does not
  appear in the `--json` events (only the `cp` does): confirm the file exists, then look at it (Read the PNG) before
  reporting.
- **Iterate** by resuming the same thread with what to change, so it keeps the earlier prompt and style.

## Choosing model and effort

`scripts/route.mjs` picks model, effort and account; `references/model-routing.md` explains why. Codex-specific
facts behind it (2026-11-03):

- **Plan:** Pro since 2026-10-30 (the API reports `prolite`): a single weekly window — OpenAI's docs say Pro plans
  currently have no five-hour limit. Plan credits per MTok, relative to Sol 6.1: Astra 5x (10x on cached input),
  Terra 0.5x, Luna 0.05x (0.1x cached). Fast costs 2.5x of included usage, Ultrafast 8x. There is no per-effort
  multiplier: higher effort just spends more tokens. Sol has no long-context surcharge in Codex.
- **Efforts:** `low`, `medium`, `high`, `xhigh`, `max`, `ultra` (Luna stops at `max`); no `none` or `minimal` in the
  CLI. Don't route to `ultra` (the router never does): it makes every turn fan out and multiplies usage. Workers may not spawn sub-agents; the experiment below is historical only.
  Set the effort on every launch: the catalog default for Sol is `low` (weak for coding: Terminal-Bench 4 31%); the
  user's config sets `high`.
- **Models:** the newest current Sol in each account catalog is the workhorse; the newest Astra listed by each account is its
  frontier model at 5x; `gpt-6.1-terra` is positioned for writing and visual understanding, not coding (its
  computer-use strength is not what the Codex computer-use plugin relies on); personal `gpt-6-luna` remains the first lookup (`low`), extract (`medium`) and image-generation (`low`) choice. Only TRAE `gpt-5.6-luna` is unused (slow, about 3x tokens). Don't pick `gpt-6-sol` or the
  `gpt-5.6-*` models on personal ChatGPT accounts: they're older at the same or higher cost. TRAE's approved company-quota
  choices are separate: hard work retains its admitted Astra → Sol company ladder; normal work uses serving
  TRAE Sol (6.2 then 6.1) → TTADK Sol → scoped Cursor Sol → priority TRAE 5.6-Sol → priority
  TRAE Astra (6.2 then 6) → eligible personal Sol → Terra/Flash;
  User 2026-12-07: “5.6-Sol 排到有优先额度的 Astra 之前吧”, “算服务不了” for exhausted Sol
  with a long queue, and “优先额度用完的 sol 如果 15 分钟内能开始就与有限额度没用完的 sol 优先级一样，不要靠后”.
  Sol serves with priority units left or fresh <=20-minute low-priority start evidence, in the same
  first group. The owner interprets 5.6-Sol before personal from company-first and Astra already preceding
  personal; this is not a separate user quote. Capability, actual-floor and approval gates remain.
  Light/background work walks 5.6-Terra, 5.5 then Flash unless a hard rule applies
  (2026-11-13; references/model-routing.md). Same-task rework may reuse the author thread only under SKILL.md's
  "Rework thread choice" rule; keep the reason in the ledger. The follower records actual model/account/effort
  and provisional task outcomes automatically; `outcome.mjs` is only for acceptance, cause, scope or cancellation
  corrections. Manual fields override automatic records, and `--correct` overrides previous manual fields.
  Review seats must finish with exactly `REVIEW-RESULT: blocking` or `REVIEW-RESULT: none`; missing markers stay UNKNOWN.

Check every worker's work:
- the cited file:line exist and say what's claimed;
- builds and tests really ran;
- commits contain only the intended files;
- conclusions match the evidence.

If a worker's result fails that check, or it stalls, resume it with a sharper instruction, raise the effort, or follow
re-route with `route.mjs <category> --failures <n+1>`, and note it in the ledger.

**Tell the user promptly when Codex keeps falling short** (user's instruction, 2026-10-30), on any model. Report it right away rather than quietly working around it. Examples:
- repeated failed acceptance or escalations;
- fabricated evidence;
- touching files it was told not to touch;
- stalls or unfinished runs.

Include what happened (task, model, effort, symptom) and what you did about it. The user decides whether to keep using Codex.

Company queue/unavailable handling applies to the actual TTADK or TRAE account/model lane: bounded patience, no-work cancellation, scoped exclusions and owner handoff. TRAE queue backoff and 983/cyberPolicy midnight restriction are provider-specific; TTADK records ordinary unavailable/policy evidence without that restriction. Never clear restriction/denial state merely to probe. Project dependencies and build tools fetched through normal package managers and registries (npm/pnpm/yarn, pip/uv, gradle/maven, CocoaPods/SPM, cargo, go modules, brew formulae, and SDK/toolchain components the build asks for) are installed directly into the task workspace or user-level caches, without a card or question. No secrets/credentials, production changes without a card, unapproved personal quota, or system security changes; a required login the worker lacks is BLOCKED.

### Browser launch preflight (changed 2026-11-15)

Before browser `start`/`turn`, codex-worker checks the installed ChatGPT `check-extension-installed.js` plus the connected Chrome host, or checks the Playwright pairing-file existence and performs a bounded `browser_tabs` connect through the existing MCP launcher. It never prints or reads pairing material itself. Failure emits one `BLOCKED browser preflight:` line with a repair hint and exits nonzero before the hub turn. The bound is a few seconds; `--no-browser-preflight` explicitly skips it. Use `route.mjs --failure-kind tool --failures N --actual vendor:model:effort@account` for a failed browser channel.

Inbox replies received before delivery are rendered once as `answered: <question> → <answer>` rather than an open ask. Unique short owner UUID prefixes resolve from full owner IDs in events; ambiguous/unmatched prefixes are reported unresolved in `mine` and the worker-event audit.

Claude launches start in the task directory and name the workspace in the prompt. If Claude reports that the directory is untrusted, the user decides whether to grant trust. Takeover/build briefs carry exact checked commands, non-secret variables and expected artifacts. iOS backups exclude protected `Library/SplashBoard/`, must be readable before install, and use over-the-top installation when save data matters.

The continuation guard uses two independent limits:

- **Rollout size:** 256 MiB by default. Read-only usage-tail loads of existing 13.97–90 MiB TRAE rollouts took under 2 ms per initial read in a local sample; this did not load their message bodies. In separate offline Codex CLI 0.169.1 `thread/resume` runs on synthetic histories, the median was 84 ms at 13.97 MiB, 201 ms at 64 MiB, 465 ms at 128 MiB, and 809 ms at 256 MiB (three runs each). Peak child RSS reached 745 MiB at 256 MiB. The cap bounds local replay cost, especially with concurrent resumes; it is not a provider-turn latency limit.
- **Latest-request input:** The [lane/model auto-compaction policy](worker-operations.md#worker-context-and-compaction) supplies the default. The guard uses the lower of that limit and 95% of the context reported with the latest sample, rounded down. Without either source it uses 245,480 (95% of a 258,400-token effective window observed in Codex/TTADK rollouts). It reads only the final 64 KiB of each matching rollout, ignores cumulative usage, and discards usage preceding an observed compaction.

An input-limited `turn` checks that the thread is idle, loads it with the worker settings, and requests `thread/compact/start` before sending the user prompt. It continues in the same thread only after a compaction item and successful completion for the same maintenance turn. If compaction is unavailable or definitively fails, use the successor path after settlement. An unconfirmed compaction does not send the prompt or start a successor. A provider buffer rejection on a loaded thread can also trigger in-place compaction. A successful compaction clears the provider marker, but never silently replays a rejected request. If loading itself fails, the hub cannot compact that thread. A rollout above the byte cap takes the successor path without loading for compaction.

Override with `--max-rollout-mb` and `--max-input-tokens`, or set defaults through `CODEX_WORKER_MAX_ROLLOUT_MB` and `CODEX_WORKER_MAX_INPUT_TOKENS`. A provider request-buffer rejection (including `-4399`) records the thread limit without marking the account or model unhealthy. `--force-large` bypasses the pre-turn guard and preserves the provider marker.

A refused or buffer-rejected `turn` with saved route arguments can route a fresh company thread with `--failure-kind infra`. Its handoff includes the original brief path, prior thread ID, a redacted excerpt from the saved final message when allowed, and the new turn request. For recovery from the resulting `reroute.json`, pass the full `recovery.continuationPrompt`, which includes a bounded handoff safe for a different account; do not pass only the newest request. The source lifecycle records `re-routed` with the successor thread once the hub acknowledges its turn. Use `--no-auto-handoff` to keep the manual guidance. The guard also keeps that guidance when there are no saved arguments or the worker is detached with `--background`.

On a TTADK daily or hourly provider quota rejection, the worker records the reset time in the account’s `quota-limit.json`. After confirming the source turn has ended, it can route an infrastructure continuation with the exhausted account excluded. The successor brief directs it to preserve completed and uncommitted work.

A TTADK 401 or 403 that reports expired or denied model permission records the model in the account’s
`model-unavailable.json`. Routing and `ttadk-setup` filter recorded models, even if the gateway still advertises them.

A startup `modelNotFound` is separate from account quota, authentication, and task failures. It
pauses only that account/model pair for 30 minutes and adds a yellow duty-board warning.
The next otherwise eligible, approved dispatch can test the pair after expiry; no unattended
personal quota is spent. For a routed attempt rejected before work, the launcher tries the next
eligible lane with the original constraints and failure count. To record an external rejection, use
`codex-worker.mjs --account <account> note-failure --model <model> modelNotFound` (including personal
accounts and Cursor).
After verifying that access has been restored, remove the model’s entry and rerun `ttadk-setup` to refresh the catalog.
A confirmed failed turn can hand off with the affected account and model combination excluded.

TRAE priority exhaustion can pause useful work inside an existing turn: later
model requests can enter the provider's non-priority queue. The local code does
not decide the provider's demotion timing. It records the `queue/status`
notification's `modelQuotaLowPriority` flag, position, turn id and `workStarted`
(`codex-worker.mjs`), and treats requests in the depleted lane as separate queue
cycles (`lib/eta.mjs`). A full bucket alone does not prove the turn is stalled;
fresh queue/progress evidence decides whether the remaining capacity serves.
The worker's completed edits and tools are not automatically discarded.

Quota-warning notes explain this risk and recommend checking live progress,
keeping active work, then choosing a checkpointed continuation on the next
admitted company lane with `--exclude-lane account:model` when a mid-turn queue
blocks progress. Mid-turn requeues need the owner's choice; a replacement must
be accepted before sending any interrupt for a handoff. The existing automatic cancellation path applies
only to initial queues with confirmed no work. It can switch to an eligible company
lane when due even after an explicit wait, which is capped at the 20-minute deadline.
New priority turns use the pipeline's `QUOTA_HEADROOM` check before admission.

Once an interrupt is sent, poll to the deadline even if the source starts work. An interrupted or failed source commits the accepted replacement; a completed or still-working source retains the original. The receipt names the committed successor thread. If the source is still idle or unconfirmed, its follower keeps watching and retries with backoff. When both turns work, stop the newer turn if it has no committed work; otherwise retry stopping the source, falling back to stopping the newer turn. Report which exact turn stopped and where its work remains. No queue patience is accepted at launch without route arguments.

When an info note has been handled, `codex-worker ack --note <id> --owner <session-id>` dismisses just that note without acknowledging other inbox items.

For paused mid-turn switches, confirm interruption with no tools running before launching a fresh thread in the same worktree. The successor receives recent assistant context and a Git status/diff summary; a safety-checked park returns an exact relaunch command. Verified failed legacy handoffs release their exact claim and use the same 2/4/8/16/30-minute retry backoff. Approval/deferral/hop-limit gates keep following the live source. Reconciliation makes accepted orphan turns visible and sends an owner alert with exact reattach commands; completed orphan results are delivered in that alert. Queue-choice commands pin RULES_SHARED. Refusal exits distinguish stale (12), ended (13), wrong owner (14), and no eligible alternative (15), with candidate reasons. A waiting notice is labelled stalled only after five minutes without movement; no alternative means no best command.

For a project-orchestrator kit change, `DONE` requires a passing `land.mjs --preflight`
receipt for the final committed patch. Include the commit and receipt path in the
worker report. See [worker preflight](landing.md#worker-preflight-and-priority-requests).

### ModelHub

Run `codex-worker modelhub-setup` to register the `modelhub` account in
`~/.codex-modelhub`. It serves `gpt-6.2-sol` through the unified Responses API.
Use the existing launchd renderer for the account or run
`codex-worker --account modelhub hub --foreground`. The supervisor owns the
loopback proxy and app-server.

The proxy reads `MODELHUB_AK` in place from the file given by `--modelhub-env-path`
(mode 600, owned by this user). The user approved sharing VAK's ModelHub key with
this lane on 2026-12-28, so the account points at VAK's `llm.env`; do not copy the
key anywhere else. Restart the supervisor after the key rotates. Only the proxy
reads it. Codex calls the loopback proxy, which adds hosted web search and sends
the credential to the upstream API.

Routing uses ModelHub after eligible TRAE and TTADK Sol lanes. The default
turn cap is three and can be configured with `--max-turns`. The provider limits
are 40 QPM and 2.28M TPM. The shared proxy paces against 36 QPM and 2.05M input
TPM, including cached input. It estimates input before dispatch and reconciles
against gateway usage. `quota.mjs` reports health, active turns, minute usage
and daily UTC input, cached and output tokens.
