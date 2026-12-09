#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { publicKitPath } from './lib/is-main.mjs';
import { SKILL_ROOT } from './lib/global-rules.mjs';

const [mode, stage, ...rest] = process.argv.slice(2);
const usage = 'usage: install-session-health-launchd.mjs --stage <dir> | --install';
if (mode === '--help' || mode === '-h') { console.log(usage); process.exit(0); }
const install = mode === '--install' && stage === undefined;
if (!install && (mode !== '--stage' || !stage || rest.length))
  throw Error(usage);
const home = os.homedir(), node = process.execPath;
const out = install ? path.join(home, 'Library/LaunchAgents') : path.resolve(stage);
const label = 'dev.project-orchestrator.session-health';
const escape = value => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  .replaceAll('"', '&quot;').replaceAll("'", '&apos;');
const replacements = { HOME: home, NODE: node, NODE_DIR: path.dirname(node), SKILL: publicKitPath(SKILL_ROOT) };
const template = fs.readFileSync(path.join(SKILL_ROOT, 'templates/launchd', 'dev.project-orchestrator.hook-health.plist.in'), 'utf8');
const plist = template.replace(/__([A-Z_]+)__/g, (_, name) => escape(replacements[name]));
const quote = value => `'${value.replaceAll("'", "'\\''")}'`;
const command = [node, path.join(publicKitPath(SKILL_ROOT), 'scripts/session-health-rewake-hook.mjs')].map(quote).join(' ');
const group = { matcher: 'resume', hooks: [{ type: 'command', command, timeout: 3, asyncRewake: true }] };
if (install) fs.mkdirSync(path.join(home, '.claude/orchestrator/_shared/session-health'), { recursive: true, mode: 0o700 });
fs.mkdirSync(out, { recursive: true });
const file = path.join(out, `${label}.plist`);
fs.writeFileSync(file, plist, { flag: 'wx', mode: 0o600 });
console.log(file);
console.log('Append this group to hooks.SessionStart alongside the existing groups before loading the job.');
console.log(JSON.stringify(group, null, 2));
