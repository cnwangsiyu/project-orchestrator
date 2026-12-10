import { isPolicyBlock } from './policy-block.mjs';

// `thread/compact/start` returns an acknowledgement, not a turn ID or proof
// that compaction succeeded. Require the compaction item and terminal turn.
export async function compactWorkerThread(threadId, { call, subscribe, timeoutMs = 90000 }) {
  const params = { threadId };
  let compactTurn, terminal, timer, dispose;
  const items = new Set();
  const observation = new Promise(resolve => {
    const finish = () => {
      if (terminal?.status === 'completed' && items.has(terminal.id)) resolve('completed');
      else if (compactTurn && terminal?.id === compactTurn && ['failed', 'interrupted', 'cancelled'].includes(terminal.status))
        resolve(isPolicyBlock(terminal) ? 'policy-block' : 'failed');
    };
    const unsubscribe = subscribe(message => {
      const p = message.params ?? {};
      if (p.threadId !== threadId) return;
      if (message.method === 'turn/started') compactTurn = p.turn?.id;
      if (typeof p.turnId === 'string' && (message.method === 'thread/compacted'
          || message.method === 'item/completed' && p.item?.type === 'contextCompaction')) items.add(p.turnId);
      if (message.method === 'turn/completed') terminal = p.turn;
      finish();
    });
    timer = setTimeout(() => resolve('unconfirmed'), timeoutMs);
    dispose = unsubscribe;
  });
  try {
    await call('thread/compact/start', params, { timeoutMs: Math.min(timeoutMs, 10000) });
    return await observation;
  } catch (error) {
    if (isPolicyBlock({ status: 'failed', error: error.rpcError ?? error.message })) return 'policy-block';
    return error.rpcError ? 'failed' : 'unconfirmed';
  } finally {
    clearTimeout(timer);
    dispose();
  }
}
