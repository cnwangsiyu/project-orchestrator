// A project command list uses the existing unit scheduler, claims and receipts.
import { createHash } from 'node:crypto';

export function projectCommandUnits(text) {
  if (Buffer.byteLength(text) > 1024 * 1024) throw Error('project command list exceeds 1 MiB');
  let rows;
  try { rows = JSON.parse(text); } catch { throw Error('project command list must be valid JSON'); }
  if (!Array.isArray(rows) || !rows.length || rows.length > 4096) throw Error('project command list needs 1..4096 entries');
  const commands = rows.map((row, index) => typeof row === 'string'
    ? { id: `command-${index + 1}`, command: row } : row);
  const ids = new Set();
  for (const row of commands) {
    if (!row || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,100}$/.test(row.id ?? '') || ids.has(row.id))
      throw Error('project commands need unique simple ids');
    if (typeof row.command !== 'string' || !row.command.trim() || row.command.includes('\0') || /\{(?:units|shard|shards)\}/.test(row.command))
      throw Error('project command is empty or contains a reserved runner placeholder');
    ids.add(row.id);
  }
  return {
    units: commands.map(row => row.id),
    command: `case {units} in\n${commands.map(row => `${row.id})\n${row.command}\n;;`).join('\n')}\n*) exit 2 ;;\nesac`,
    receipts: commands.map(row => ({ id: row.id, commandHash: createHash('sha256').update(row.command).digest('hex') })),
  };
}
