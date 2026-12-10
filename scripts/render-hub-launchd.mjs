#!/usr/bin/env node
// Render templates only. Never copy to LaunchAgents or call launchctl.
import { accountRegistryPath, personalAccountIds, readAccountRegistry } from './lib/personal-accounts.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { publicKitPath } from './lib/is-main.mjs';
import { SKILL_ROOT } from './lib/global-rules.mjs';
import { HOMEBREW_PATH } from './lib/homebrew-path.mjs';

const argv = process.argv.slice(2), opts = {};
const usage = 'usage: render-hub-launchd.mjs --out <template-directory> [--node <absolute binary>] [--skill <installed skill>] [--home <home>] [--accounts a,b]';
if (argv[0] === '--help' || argv[0] === '-h') { console.log(usage); process.exit(0); }
for (let i = 0; i < argv.length; i += 2) {
  if (!['--out', '--node', '--skill', '--home', '--accounts'].includes(argv[i]) || !argv[i + 1] || argv[i + 1].startsWith('--'))
    throw Error('expected --out/--node/--skill/--home/--accounts with a value');
  opts[argv[i].slice(2)] = argv[i + 1];
}
if (!opts.out) throw Error(usage);
const out = path.resolve(opts.out), home = path.resolve(opts.home ?? os.homedir());
if (out === path.join(home, 'Library/LaunchAgents') || out.startsWith(`${path.join(home, 'Library/LaunchAgents')}/`))
  throw Error('render to a staging directory, never install automatically');
const node = opts.node ?? process.execPath;
if (!path.isAbsolute(node)) throw Error('--node must be an absolute binary path; omit it to use process.execPath');
const skill = path.resolve(opts.skill ?? publicKitPath(SKILL_ROOT));
const launchPath = [...new Set([path.dirname(node), ...HOMEBREW_PATH, '/usr/local/bin', '/usr/bin', '/bin', path.join(home, '.local/bin')])].join(path.delimiter);
let accounts;
if (opts.accounts !== undefined) accounts = opts.accounts.split(',').map((name) => name.trim());
else {
  const registry = accountRegistryPath(process.env, home);
  try {
    const registered = readAccountRegistry(registry), personal = personalAccountIds(registered);
    accounts = [...Object.keys(registered).filter(id => !personal.includes(id)), ...personal];
  } catch {
    accounts = ['ttadk', 'trae', ...personalAccountIds(null)];
  }
}
if (accounts.some((name) => !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,199}$/.test(name))) throw Error('invalid account name');
const escape = (text) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&apos;');
fs.mkdirSync(out, { recursive: true });
for (const account of new Set(accounts)) {
  const name = `dev.project-orchestrator.hub.${account}.plist`;
  const template = path.join(SKILL_ROOT, 'templates/launchd', `${name}.in`);
  let text;
  try { text = fs.readFileSync(template, 'utf8'); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    text = fs.readFileSync(path.join(SKILL_ROOT, 'templates/launchd/dev.project-orchestrator.hub.main.plist.in'), 'utf8')
      .replaceAll('hub.main', `hub.${account}`).replaceAll('<string>main</string>', `<string>${account}</string>`)
      .replaceAll('/main.', `/${account}.`);
  }
  for (const [key, value] of Object.entries({ NODE: node, SKILL: skill, HOME: home, PATH: launchPath }))
    text = text.replaceAll(`__${key}__`, escape(value));
  if (/__[A-Z_]+__/.test(text)) throw Error(`unresolved template variable: ${name}`);
  fs.writeFileSync(path.join(out, name), text);
  console.log(path.join(out, name));
}
