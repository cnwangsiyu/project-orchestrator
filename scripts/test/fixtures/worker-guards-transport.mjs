import { seedFixtureWorkerRoute } from './worker-route.mjs';
import fs from 'node:fs';
const config = JSON.parse(process.env.WORKER_GUARDS_FIXTURE);
if (config.quiet) {
  // Quiet-follow cases test the post-start timer, not startup latency.
  const timeout=globalThis.setTimeout;
  globalThis.setTimeout=(fn,ms,...args)=>timeout(fn,ms===180?1200:ms,...args);
}
globalThis.WebSocket = class {
  constructor() { if (config.hang !== 'websocket/open') setImmediate(() => this.onopen?.()); }
  close() { clearInterval(this.chatter); }
  addEventListener(event, listener) { this['on'+event]=listener; }
  notify(message) { this.onmessage?.({ data: JSON.stringify(message) }); }
  notifyMessages() {
    const base=Date.now();
    for(const offset of config.queueClockOffsets??[null]) {
      if(offset!=null)Date.now=()=>base+offset;
      for(const message of config.messages??[])this.notify(message);
    }
  }
  send(raw) {
    const m = JSON.parse(raw);
    if (m.method === 'turn/start' && config.writeReport) fs.writeFileSync(config.writeReport.file, config.writeReport.text);
    if (m.id == null) return;
    fs.appendFileSync(config.rpc, JSON.stringify(m) + '\n');
    if (m.method === config.hang) return;
    const failure = typeof config.failure === 'string' ? { message: config.failure } : config.failure;
    const stopped=this.interrupted||config.stopReceipt&&fs.existsSync(config.stopReceipt);
    const turn = { id: config.turn ?? 'guard-turn', status: stopped ? 'interrupted' : config.status ?? 'inProgress',
      ...(failure ? { error: failure } : {}),
      items: config.status === 'completed' ? [{ type: 'agentMessage', text: config.final ?? 'DONE guard fixture' }] : [] };
    const result = ['thread/start', 'thread/resume'].includes(m.method) ? { thread: { id: config.thread, path: config.rollout,
      model: config.metadataModel ?? 'metadata-is-not-execution-evidence' } }
      : m.method === 'thread/list' ? { data: config.listData ?? [], nextCursor: config.listCursor ?? null }
      : m.method === 'account/rateLimits/read' ? config.rateLimits ?? {}
      : m.method === 'turn/start' ? { turn } : m.method === 'thread/read' ? { thread: { id:config.thread,name:'guard-fixture',status:{type:config.threadStatus??'idle'},turns:[turn] } } : {};
    if (['thread/start', 'thread/resume'].includes(m.method) && config.resSandbox) {
      const profile = m.params.config?.default_permissions;
      const permission = m.params.config?.permissions?.[profile];
      if (config.resSandbox === 'danger') result.sandbox = { type: 'dangerFullAccess' };
      else if (permission && (['verified', 'implicit-cwd'].includes(config.resSandbox) || config.resSandbox === 'fallback' && m.params.sandbox)) {
        result.activePermissionProfile = { id: profile, extends: permission.extends };
        result.sandbox = { type: 'workspaceWrite', writableRoots: Object.keys(permission.filesystem) };
        if (config.resSandbox === 'implicit-cwd') {
          this.threadCwd = m.params.cwd ?? this.threadCwd;
          result.cwd = config.reportedCwd ?? this.threadCwd;
          result.sandbox.writableRoots = config.writableRoots ?? result.sandbox.writableRoots.filter(root => root !== this.threadCwd);
        }
      }
    }
    if (m.method === 'turn/interrupt' && !config.refuseInterrupt) {
      this.interrupted=true;
      if(config.stopReceipt)fs.writeFileSync(config.stopReceipt,'interrupted');
    }
    setImmediate(() => {
      if (m.method === 'turn/start' && config.beforeReply) this.notifyMessages();
      if (m.method === config.rpcFailure) { this.notify({ id: m.id, error: config.rpcError ?? { message: 'fixture launcher failure' } }); return; }
      if (m.method === 'thread/compact/start') {
        if (!config.compact) { this.notify({ id: m.id, error: { code: -32601, message: 'method unavailable' } }); return; }
        this.notify({ id: m.id, result });
        const threadId = config.thread, id = 'compact-turn';
        this.notify({ method: 'turn/started', params: { threadId, turn: { id, status: 'inProgress' } } });
        if (config.compact === 'completed') this.notify({ method: 'item/completed', params: {
          threadId, turnId: id, item: { type: 'contextCompaction', id: 'compact-item' },
        } });
        this.notify({ method: 'turn/completed', params: { threadId, turn: { id, status: config.compact } } });
        return;
      }
      this.notify({ id: m.id, result });
      if (m.method !== 'turn/start') return;
      setTimeout(() => {
        for (const { file, target } of config.replaceWithSymlink ?? []) {
          fs.rmSync(file, { force: true });
          fs.symlinkSync(target, file);
        }
        if (!config.beforeReply) this.notifyMessages();
        if (config.unrelatedChatter) this.chatter = setInterval(() => this.notify({ method: 'thread/tokenUsage/updated',
          params: { threadId: 'other-thread', turnId: 'other-turn', context: { model: 'DeepSeek-V4.1-Flash' } } }), 10);
        if (!config.quiet) setTimeout(()=>this.notify({ method: 'turn/completed', params: { threadId: config.thread,
          turn: failure?{...turn,status:'failed',error:failure,items:config.failureItems??[]}:{ ...turn, status: 'completed', items: [{ type: 'agentMessage', text: config.final ?? 'DONE guard fixture' }] } } }),config.completeDelayMs??0);
      }, 10);
    });
  }
};

if (config.seedRoute) seedFixtureWorkerRoute();
