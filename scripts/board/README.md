# mini 值班台 · 第三步

页面只读：显示待确认事项、项目任务、机器/设备租约、额度、VAK 发布/回归和最近 12 小时事件。采集器每 30 秒生成快照，页面每 15 秒读取；浏览器不向其他站点请求数据。没有改派、归还设备、回答卡片或采样机器的按钮。页面可在最近 24 小时内按 5 分钟回看；回看时暂停实时轮询。

## Owner 安装（macOS）

从已合入或由 owner 确认的稳定 checkout 运行，要求 Node.js 22 和现有 `res`/`quota.mjs` 环境。不需要安装 npm 依赖。LaunchAgent 用普通用户运行，不放进系统 LaunchDaemons。以下命令只由 owner 执行：

```sh
BOARD="$HOME/.claude/orchestrator/_shared/board"
umask 077
mkdir -p "$BOARD" "$HOME/Library/LaunchAgents"
# 首次创建，已有口令不要覆盖（覆盖后须重启服务，所有旧 cookie 失效）。
if ! test -e "$BOARD/token"; then
  (set -C; openssl rand -hex 16 > "$BOARD/token") && chmod 600 "$BOARD/token"
fi
```

先在 loopback 验证：

```sh
node /ABS/CHECKOUT/scripts/board/collect.mjs --data "$BOARD"
node /ABS/CHECKOUT/scripts/board/serve.mjs --data "$BOARD" --token-file "$BOARD/token"
```

在本机浏览器手动打开 `http://127.0.0.1:8765/?k=<访问口令>`，确认跳转 `/` 后顶部显示采集时间。不要把完整首访地址粘贴到聊天、日志、截图、共享文档或 shell 历史。浏览器收到的 cookie 为 HttpOnly、SameSite=Lax；`/snapshot.json` 和 `/healthz` 也需要 cookie。请先退出上述前台服务再启用 LaunchAgent。

**内网直连只做 owner 的受控连通性验证**：`0.0.0.0` 是所有 IPv4 网卡，不等于“仅公司 LAN”。下面的例子是明文 HTTP，口令和 cookie 在网络上不加密；不要在不可信网络启用，不要做公网端口转发。可用时优先只绑定指定 LAN 地址，或保留 loopback 并使用 owner 管理的受限 HTTPS 入口；不要为本页关闭防火墙或放宽系统安全限制。若 LAN 不通，先恢复 loopback 并交由 owner 决定后续接入方式。

### LaunchAgent 示例

各写一个 plist 到 `~/Library/LaunchAgents/`。所有 `/ABS/...` 替换为本机绝对路径，`launchd` 不展开 `~` 或 `$HOME`。`PATH` 应包含已批准的本机 `res` 设备探测工具目录；不要新增凭据文件或环境变量。每个 `ProgramArguments` 数组只运行一个进程。

`local.mini-duty-board.collect.plist`：

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>local.mini-duty-board.collect</string>
  <key>ProgramArguments</key><array>
    <string>/ABS/NODE/bin/node</string><string>/ABS/CHECKOUT/scripts/board/collect.mjs</string>
    <string>--data</string><string>/ABS/HOME/.claude/orchestrator/_shared/board</string>
    <string>--loop</string><string>30</string>
  </array>
  <key>EnvironmentVariables</key><dict>
    <key>PATH</key><string>/ABS/NODE/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
  </dict>
  <key>RunAtLoad</key><true/><key>KeepAlive</key><true/><key>ThrottleInterval</key><integer>10</integer>
  <key>StandardErrorPath</key><string>/ABS/HOME/.claude/orchestrator/_shared/board/collect.err</string>
</dict></plist>
```

`local.mini-duty-board.serve.plist`（正式启用前按上面说明检查绑定地址）：

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>local.mini-duty-board.serve</string>
  <key>ProgramArguments</key><array>
    <string>/ABS/NODE/bin/node</string><string>/ABS/CHECKOUT/scripts/board/serve.mjs</string>
    <string>--host</string><string>0.0.0.0</string><string>--port</string><string>8765</string>
    <string>--data</string><string>/ABS/HOME/.claude/orchestrator/_shared/board</string>
    <string>--token-file</string><string>/ABS/HOME/.claude/orchestrator/_shared/board/token</string>
  </array>
  <key>RunAtLoad</key><true/><key>KeepAlive</key><true/><key>ThrottleInterval</key><integer>10</integer>
  <key>StandardErrorPath</key><string>/ABS/HOME/.claude/orchestrator/_shared/board/serve.err</string>
</dict></plist>
```

```sh
for job in collect serve; do
  plist="$HOME/Library/LaunchAgents/local.mini-duty-board.$job.plist"
  plutil -lint "$plist" && launchctl bootstrap "gui/$(id -u)" "$plist" || break
done
```

停止和卸载：先 `launchctl bootout "gui/$(id -u)/local.mini-duty-board.serve"`，再对 `local.mini-duty-board.collect` 执行同样操作。确认两个作业都已停止，再移除这两个 plist。保留共享目录和 `cards.ndjson`；快照、历史、服务日志和口令由 owner 按需要单独清理。

## 数据和维护

- `snapshot.json` 原子替换。`history/YYYY-MM-DD.compact.ndjson` 保存可回看的面板和数据源状态，不保存原始缓存。内容不变时每 5 分钟留一个检查点；每个 UTC 日最多 32 MiB，超限时保留最新完整记录。旧格式仍可回看，但不再追加或重写；启动和每小时按整个 UTC 日清理，已过 48 小时的边界日可能多保留不到 24 小时。只运行一个 collector。
- 额度历史只保留事件所需的状态变化，迁移期每个旧日文件最多读末尾 32 MiB。最近事件和任务的路由说明共用一个路由日志游标，从末尾最多 64 MiB 启动，之后只增量读；路由审计日志本身不修改。
- `/history?at=<ISO>` 用按文件增量维护的字节偏移索引读取目标行，返回目标时间之前、相差不超过 10 分钟的最近快照。页面和 JSON 响应都使用 `Cache-Control: no-store`。
- 每个来源最多等 10 秒；失败只让自己的 block 进入 stale，并保留该 block 上一份可用数据。机器和设备仍显示上次成功的数据，并标出距该次采集的时长和当前失败原因；首次采集失败则标为暂无数据。其他来源继续更新。
- 额度先等 `quota.mjs --json` 1 秒；冷读在 collector 后台继续（同一时间只运行一次，最多 5 分钟）。等待期间比较最近成功值和共享 `quota.json` 的采样时间，取较新的；缓存超过 3 分钟才提示。额度显示个人 main 和 b 的 5 小时、本周和重置卡；Claude 有 5 小时数据时才显示该行。
- 任务基本状态来自 `quota.mjs --running --json`，它合并 Codex/TRAE hub 和 Claude 后台会话；项目 `board.json`/任务 `brief.md` 补标题和下一步。`worker-events.jsonl` 提供进展、近 30 分钟失败任务、生命周期事件和队列通知；`route-log.jsonl` 提供路由理由及改派事件。达到提醒时间但队列仍在前进时显示“排队中 · 已提醒”。观测到队列没有前进或超过路由等待阈值时标记异常；“卡住”标签链接到当前排队时段已发送的通知，并计入顶部统计。上一段排队的通知不计入。可复制任务详情中的状态查询文本给对应项目主对话。
- Claude worker 每轮读一次 `claude agents --json --all`（5 秒超时，见 `scripts/lib/claude-workers.mjs`）：只算工作目录在 `<项目>/tasks/<任务>` 或 `_shared/tasks/<任务>` 下的后台会话，以及用 `board.mjs link <任务> --thread <会话 id 或 8 位短 id>` 关联的会话（以关联的任务为准，不看目录和名称）；主对话除外。工作目录在别的项目的任务目录下时 `link` 会拒绝（`--force --reason` 覆盖）；`board.mjs unlink <任务> --thread <id>` 撤销关联，见 [task-board.md](../../references/task-board.md)。`busy` 为运行中，worker 自己的后台命令还在跑时也是 `busy`；`idle` 且 `state` 为 `working` 显示「等待中」、距最近活动的时长，以及任务板上受阻或搁置的原因；`blocked` 或 `waiting` 显示「等你」和固定原因，但权限检查开始不满 5 分钟时仍算运行中（`state.json` 的 `needs` 以 `approve <工具>` 开头且没有 `needsAsk`，从 `updatedAt` 算起；大多数检查会自行结束）；`idle`/`done` 不显示。判定只在 `classifyClaudeSession` 一处，页面、任务板关联检查和结束提醒共用：等待中的 worker 仍算已关联，也不算结束。运行中的「会话已开」从会话启动算起，不是一个任务的连续运行时间。同一任务有多个会话时，等待中的会话不会盖住正在运行或等回答的会话。进程已退出且超过 3 天无活动的待答会话视为已放弃。模型、强度和最近活动取自会话记录末尾的元数据，不读取消息内容。读取失败时单独把 `claudeWorkers` 标为过期，显示上次已知数量或「未知」，不显示 0。Stop hook 只读快照里 5 分钟内的这份清单；没有时在提醒里注明 Claude 状态未知。任务仍未关闭时，对应会话结束一轮或退出后，主对话的下一次 Stop/空闲提醒会说明该 worker 已结束、结果待处理；worker 在等回答时，提醒写明「waits for your answer」和问题（取自 `~/.claude/jobs/<短 id>/state.json`，单行，最多 200 字符；问题不写入快照）。权限检查满 5 分钟仍未结束时提醒一次，写明「waits for a permission approval, not for an answer」；之前只是暂缓，不记为已提醒；下一次检查重新计时。任务不在任务板上时也提醒目录所属项目（目录外的 worker 按启动记录的项目），并给出加入任务板的命令。任务已关闭而会话仍开着且空闲时，提醒一次 `claude stop <短 id>`，不自动停止。worker 在未完成的任务里等待满 2 小时、任务板没标受阻或搁置、也没有别的会话在做同一任务时，提醒一次任务、空闲时长和它最后的状态说明（取自同一份 `state.json` 的 `detail`，单行，最多 200 字符，不写入快照）；worker 再次工作后重新计时。这些提醒只让主对话继续工作，不通知用户，夜间模式照常发出。只提醒由主对话启动（启动参数关闭了 Remote Control）或用 `board.mjs link` 关联的会话。同一次结束只提醒一次（记录在 `_shared/board/claude-finishes/`），继续工作后再次结束会重新提醒。
- “项目跟进”按主对话显示待办及等待时长，旧项目名合并到现有主对话，已停用项目不显示。无待办的主对话合为一行；需要你决定的事项高亮置顶，其他事项按等候时间排序，每组首屏显示五项。只显示非零统计，提醒达到三次才提示；工作指令和内部标识不进入跟进明细。
- 各项目主对话按[卡片日志流程](#card-event-logging)写入 `cards.ndjson`。最新事件为 `asked` 的卡保持开放，超过 `defaultAt` 后仍显示并标为默认已经生效，直到 `answered` 或 `withdrawn`。采集器跳过未来事件，时间相同时优先取关闭事件，其余按追加顺序取最后一条。旧的无时间戳关闭事件按追加位置处理，显示提出时间或未知。开放卡显示项目、标题、提出时间、等待时长、默认动作和生效时间。没有开放卡时显示“没有等你的事”和折叠的最近回答三张。无法解析的行被忽略，并在 block 提示中计数。
- 用 `node scripts/board/cards.mjs [--data DIR]` 只读列出开放卡片。命令和采集器使用同一套判定逻辑，默认读取 `~/.claude/orchestrator/_shared/board/cards.ndjson`。
- 机器实时读数优先来自调度与板面共用的 `_shared/host-samples/latest.json`。共享采样器每分钟维护它，host 键与 `res devbox-registry` 一致；成功样本不到 3 分钟时采用并标“共享采样”和年龄，`errorClass: "auth"` 标为“需要登录（Kerberos 票据过期）”。文件缺失或没有可用的新样本时回退到 runner 按任务申请写下的 `_shared/devbox-metrics/<host>.json` 和 `_shared/mini2-metrics.json`，并标“调度器样本”和年龄。board collector 只读，绝不写任何机器样本文件。
- 主 mini 卡片的「CPU 占用」由采集器自己每轮采样（`scripts/lib/cpu-use.mjs`）：一次 `ps` 加一次 libproc 读取，与上一轮相减，按 Claude/Codex 会话的进程树合计，再列系统和公司软件。已退出的子进程计入父进程。负载高于核数时显示前五名和其余合计，否则只显示第一名；负载高但 CPU 空闲时单独说明。采集器重启后的第一轮只建立基线；采样失败时保留上次结果并标出失败时间。只读进程名、PID、时间和工作目录，不读命令参数，工作目录不写入快照。
- `res devbox-registry` 把 registry host 映射到 `hosts.json` 简称；`res status`/`status devbox-cn` 提供本机、mini2、开发机和设备租约持有者；`res audit --json` 提供开发机核数、预计余量和租约数；各 `res pool-capacity` 提供申请容量、gate 和链路。调度器 stale-metrics gate 显示“申请时计算”，不当作故障；样本文件缺失/损坏、有租约且样本超过 6 小时、链路未就绪或 res 读取失败才标 amber。未提供负载时不拿租约数冒充 CPU 负载。
- VAK 当前 PPE 的版本、SCM build 和部署时间来自 `~/code/.claude-data/orchestrator/video-agent/ppe-state.json` 的 `mainPpe`。生产版本、SCM build、短 commit、约略 PT 时间和当天 PT 发布次数来自 `projects.json` 配置的制表符发布台账；时间写成 `YYYY-MM-DD about HH:MM`（约略）或 `YYYY-MM-DD HH:MM[:SS] PST|PDT`（准确）。最后一条有效数据是当前生产记录，错误行会跳过并计数；最新一行读不出来时，页面显示「版本未知」和上次已知版本，今天的次数为未知，并计入健康告警。台账缺失或没有有效数据时回退到 PPE 状态里的最近事务观测，并明确标为“最近观测（可能过期）”。
- 上次 PPE 周期来自 `_shared/nightly/vak-ppe-release/cycle-events.jsonl` 的最新记录；最新一行读不出来时注明。上次夜间回归来自 `_shared/nightly/vak-web/runs/*/report.json` 中按 run 目录倒序找到的最新有结果或计划数的记录：页面显示通过数/总数、结束时间和待处理单元；之后有报告但没有结果的 run 会注明次数。同目录的[项目负责人 `triage.json`](../../references/devbox-run.md#vak-nightly-triage) 覆盖全部失败和缺失单元时，显示「已处理」且不计入健康告警；部分覆盖仍告警并列出剩余单元。其他项目没有可比较的状态文件，不显示伪造的发布数据。
- “最近发生的事”合并最近 12 小时、最多 40 条：`worker-events.jsonl` 的完成/失败/中断/明确改派、`route-log.jsonl` 的改派 fallback、相邻 `history/*.ndjson` 快照推导的额度用完/重置、`references/global-rules.md` 第二行版本及文件修改时间、VAK PPE history 发布，以及卡片提出/回答。列表按小时分组、新到旧排序，并跟随项目筛选。
- `hosts.json` 的键是 `res devbox-registry` 的稳定 registry slot 别名（每台机器挑一个），值是板上显示的简称。`local` 和 `mini2-exec-1` 单独用于两台 mini。增加机器时选一个不含地址、邮件或设备标识的 registry slot 别名，添加一个唯一的中文简称。不把原始 host、target 或 registry 描述写入快照。
- 验证：`KIT_LOCAL_SUITE=1 node scripts/test/run-all.mjs --files board-scenarios.mjs,board-reconcile-scenarios.mjs,claude-workers-scenarios.mjs,cpu-use-scenarios.mjs`。

### 状态自动核对

采集器每轮（默认 30 秒）核对状态。也可以单独执行 `node scripts/board.mjs reconcile`；不运行看板采集器的机器可用 `templates/launchd/dev.project-orchestrator.board-reconcile.plist.in` 每 5 分钟执行一次。两者复用同一入口和普通任务板/队列锁；证据不全、锁忙或记录已变更时留给下一轮，默认不创建任务或迁移旧板。

- `running` 只有在本轮 worker 清单没有活动或 UNKNOWN 的匹配运行、且精确终态已超过 30 分钟时才核对。已从热日志轮转的结果也可用同一运行的持久收件箱记录核对。完成或需用户处理的结果转 `review`（`dep:owner-verify`，由主对话确认，不会自动派单），并在原备注后附可用报告路径；只有失败终态、没有可确认的完成结果时保留原有 `blocked` 回退。同一结果已 `landed` / `handed-off` 则转 `done`。不凭旧的 worker 缓存、进程缺席或超时推断终态。
- `review` / `blocked` 可凭 kit 本地 `refs/remotes/origin/main` 的祖先关系（不自动 fetch）、发布账本/成功批次回执，或同项目同任务的 landing receipt 转 `done`。项目写入 `<project>/tasks/<task>/landing-receipt.json`，使用 `status: "LANDED"`、`task`、ISO `landedAt` 和可选 `sha`；也接受首行 `LANDED` 的 `landing-receipt.md` / `landing-report.md`（`Landed-At: <ISO>`、可选 `SHA: <sha>`）。`*-landing-failed` 必须有严格晚于该失败的新成功记录，不能用旧发布或任何测试通过回执关掉它。
- 用户队列支持 `user-queue.mjs add … --check kerberos-tgt`。只用 `klist` 官方只读检查；公司本域 TGT 已生效且剩余**超过**两小时才关闭对应待办（包括旧版续期告警）。不会获取/续期票据，关闭不是用户答复或授权，不改 `cards.ndjson`。
- `_shared/board/reconciliation.jsonl` 是写前审计：每项先记前后状态/阻塞、原因和来源，再原子发布目标变更。若写入在中途失败，审计行仅代表尝试。除了附报告路径，不改 `next`、标题、原备注或 worker 状态。结果统计读取 `codex-worker mine` 同一份处置数据。没有可核对终态的 `running` 仍由主对话处理，不自动搁置（例如手工工作或定时任务）；页首按规范项目 ID 汇总一条“待核实”，项目区保留逐项明细。未核实事项不计入“亚健康”；仍未处置的结果、真实挂起的卡片和已核实的 Hook 故障仍计入。

### Card event logging

各项目主对话按发生顺序把卡片事件追加到 `_shared/board/cards.ndjson`。每行一个 JSON 对象，同一张卡的事件使用同一个 `id`。发卡时追加 `asked`，收到答复或撤回时追加 `answered` 或 `withdrawn`。每行都要包含带毫秒的 UTC ISO 8601 时间戳 `at`。

设备范围卡片由主对话按用户原话明确记录是否批准。用 `node scripts/user-queue.mjs answer CARD_ID --choice '用户原话' --approved yes|no` 回答开放的板面卡片：只有用户明确同意该设备操作时写 `yes`，拒绝、暂缓或未明确批准的答复写 `no`。命令将其写为 JSON 布尔值 `approved: true` 或 `approved: false`。设备工具只接受当前有效 `answered` 事件中的 `approved: true`；仅有答复文字、缺少字段、字符串或默认动作都不构成批准。不要替用户推断许可。关联队列项的回答不代替板面卡片上的批准记录。

写入关闭事件前，读取已记录的 `asked.at`。使用 `new Date(Math.max(Date.now(), Date.parse(asked.at) + 1)).toISOString()`，保证关闭时间严格晚于提出时间。旧卡缺少提出时间时，关闭事件使用当前 UTC 时间。
