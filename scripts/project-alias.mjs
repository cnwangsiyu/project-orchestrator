#!/usr/bin/env node
import { readProjectAliases } from './lib/project-aliases.mjs';

const [mode, shared, ...args] = process.argv.slice(2);
try {
  const aliases = readProjectAliases(shared);
  if (mode === 'table' && !args.length) {
    for (const from of Object.keys(aliases.table)) console.log(`${from}\t${aliases.resolve(from)}`);
  } else if (mode === 'resolve' && args.length === 1) {
    console.log(aliases.resolve(args[0]));
  } else if (mode === 'same-path' && args.length === 2) {
    process.exitCode = aliases.samePath(...args) ? 0 : 1;
  } else throw Error('usage: project-alias.mjs table|resolve|same-path SHARED [VALUE ...]');
} catch (error) {
  console.error(`project aliases: ${error.message}`);
  process.exitCode = 2;
}
