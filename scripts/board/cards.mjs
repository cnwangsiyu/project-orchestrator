#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { readCards, sanitize } from './sources.mjs';

async function main() {
  const { values } = parseArgs({ options: { data: { type: 'string' }, help: { type: 'boolean', short: 'h' } } });
  if (values.help) {
    console.log('usage: cards.mjs [--data DIR]\nList open decision cards from cards.ndjson as JSON.');
    return;
  }
  const { open, malformed } = await readCards(values.data);
  const cards = open.map(({ id, project, at, title }) => ({
    id: sanitize(String(id)), project: sanitize(project), at, title: sanitize(title),
  }));
  console.log(JSON.stringify({ open: cards, malformed }, null, 2));
}

main().catch(() => {
  console.error('cards: could not list open cards. Usage: cards.mjs [--data DIR]');
  process.exitCode = 1;
});
