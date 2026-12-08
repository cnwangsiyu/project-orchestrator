#!/usr/bin/env node
import path from 'node:path';
import { readProjectAliases } from '../lib/project-aliases.mjs';
import { parseArgs } from 'node:util';
import { readCardLog, summarizeCards } from './card-log.mjs';
import { sanitize } from './sources.mjs';

async function main() {
  const { values } = parseArgs({ options: { data: { type: 'string' }, help: { type: 'boolean', short: 'h' } } });
  if (values.help) {
    console.log('usage: cards.mjs [--data DIR]\nList open decision cards from cards.ndjson as JSON.');
    return;
  }
  const { resolve } = readProjectAliases(values.data ? path.dirname(values.data) : undefined);
  const now = Date.now();
  const { open, malformed } = summarizeCards(await readCardLog(values.data, now), now);
  const cards = open.map(({ id, project, at, title }) => ({
    id: sanitize(String(id)), project: sanitize(resolve(project)), at, title: sanitize(title),
  }));
  console.log(JSON.stringify({ open: cards, malformed }, null, 2));
}

main().catch(() => {
  console.error('cards: could not list open cards. Usage: cards.mjs [--data DIR]');
  process.exitCode = 1;
});
