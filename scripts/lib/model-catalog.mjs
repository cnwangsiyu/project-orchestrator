// A failed or incomplete model observation cannot remove models or acknowledge drift.
import fs from 'node:fs';
import { atomicJson } from './task-storage.mjs';

export const validCodexCatalog = catalog => !catalog?.codexError && Array.isArray(catalog?.codex)
  && catalog.codex.length > 0 && new Set(catalog.codex.map(m => m?.slug)).size === catalog.codex.length
  && catalog.codex.every(m => /^gpt-[a-z0-9.-]+$/.test(m?.slug ?? '') && Number.isFinite(m.ctx) && m.ctx > 0
    && Array.isArray(m.efforts) && m.efforts.length > 0 && m.efforts.every(e => typeof e === 'string'));

export function compareCodexCatalog(current, previous) {
  const known = validCodexCatalog(current);
  const old = new Set((previous?.codex ?? []).map(m => m.slug));
  const next = new Set((current?.codex ?? []).map(m => m.slug));
  return { status: known ? 'KNOWN' : 'UNKNOWN', account: 'main', provider: 'codex',
    codexAdded: known && previous ? [...next].filter(id => !old.has(id)) : [],
    codexRemoved: known && previous ? [...old].filter(id => !next.has(id)) : [],
    ...(known ? {} : { reason: 'Model metadata unavailable or incomplete; baseline retained.' }) };
}

export function saveCodexCatalog(file, catalog, { now = Date.now() } = {}) {
  if (!validCodexCatalog(catalog)) throw Error('Catalog validation failed; baseline retained');
  // Refresh only main's comparison snapshot. Other providers retain their own catalogs.
  const { home, ...publicCatalog } = catalog;
  atomicJson(file, { ...publicCatalog, account: 'main', provider: 'codex', savedAt: now, validatedAt: now });
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}
