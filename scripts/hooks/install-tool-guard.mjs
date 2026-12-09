#!/usr/bin/env node
// Owner action only. Never change core.hooksPath: it would hide unrelated hooks.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { readRegularFile, withLock } from '../lib/shared-file.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const fragment = JSON.parse(readRegularFile(path.join(root, 'templates/tool-guard-hooks.json')));
const settingsFile = path.join(os.homedir(), '.claude/settings.json');
const gitPath = args => path.resolve(root, execFileSync('git', ['-C', root, 'rev-parse', ...args], { encoding: 'utf8' }).trim());
const shellQuote = s => "'" + s.replaceAll("'", "'\\''") + "'";
const hookText = `#!/bin/sh\n# project-orchestrator tool-guard H2\n${shellQuote(process.execPath)} ${shellQuote(path.join(root, 'scripts/hooks/tool-guard.mjs'))} --pre-push "$1"\n[ "$?" != 2 ]\n`;
const readOptional = file => { try { return readRegularFile(file).toString(); } catch (e) { if (e.code === 'ENOENT') return null; throw e; } };

function merge(settings, uninstall) {
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw Error('Invalid settings');
  if (!settings.hooks && uninstall) return false;
  const hooks = settings.hooks ??= {};
  if (typeof hooks !== 'object' || Array.isArray(hooks)) throw Error('Invalid hooks object');
  let changed = false;
  for (const [event, [own]] of Object.entries(fragment.hooks)) {
    const groups = hooks[event] ?? [];
    if (!Array.isArray(groups)) throw Error(`Invalid ${event} hook list`);
    if (uninstall) {
      const remaining = groups.flatMap(g => {
        if (g.matcher !== own.matcher || !Array.isArray(g.hooks)) return [g];
        const keep = g.hooks.filter(h => !isDeepStrictEqual(h, own.hooks[0]));
        if (keep.length === g.hooks.length) return [g];
        changed = true; return keep.length ? [{ ...g, hooks: keep }] : [];
      });
      if (remaining.length) hooks[event] = remaining;
      else if (groups.length) delete hooks[event];
    } else if (!groups.some(g => g.matcher === own.matcher && g.hooks?.some(h => isDeepStrictEqual(h, own.hooks[0])))) {
      hooks[event] = [...groups, own]; changed = true;
    }
  }
  return changed;
}
function install(uninstall) {
  const common = fs.realpathSync(gitPath(['--git-common-dir'])), prePush = path.join(common, 'hooks/pre-push');
  const configured = spawnSync('git', ['-C', root, 'config', '--get', 'core.hooksPath'], { stdio: 'ignore' });
  if (configured.status !== 1) {
    const actual = path.dirname(gitPath(['--git-path', 'hooks/pre-push']));
    if (configured.status !== 0 || !fs.existsSync(actual) || fs.realpathSync(actual) !== path.dirname(prePush))
      throw Error('Custom core.hooksPath; no changes. Owner: chain the --pre-push adapter in the kit-only hook.');
  }
  withLock(settingsFile, () => {
    const prior = readOptional(settingsFile), parsed = JSON.parse(prior ?? '{}');
    const changed = merge(parsed, uninstall), existing = readOptional(prePush);
    if (existing !== null && existing !== hookText && !uninstall) throw Error('Existing pre-push hook; no changes. Owner: chain the --pre-push adapter instead of replacing it.');
    if (changed) {
      const tmp = `${settingsFile}.${randomUUID()}.tmp`;
      let backup;
      if (prior !== null) {
        backup = `${settingsFile}.before-tool-guard-${randomUUID()}`;
        fs.writeFileSync(backup, prior, { flag: 'wx', mode: 0o600 });
      }
      const mode = prior === null ? 0o600 : fs.statSync(settingsFile).mode & 0o777;
      fs.writeFileSync(tmp, JSON.stringify(parsed, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
      try {
        fs.chmodSync(tmp, mode);
        if (readOptional(settingsFile) !== prior) throw Error('Settings changed concurrently; not replacing them');
        fs.renameSync(tmp, settingsFile);
      } finally { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); }
      console.log(`Settings ${uninstall ? 'unmerged' : 'merged'}${backup ? '; backup: ' + backup : ''}`);
    }
    if (!uninstall && existing === null) {
      fs.mkdirSync(path.dirname(prePush), { recursive: true });
      fs.writeFileSync(prePush, hookText, { flag: 'wx', mode: 0o755 }); console.log('Installed kit-only pre-push hook');
    } else if (uninstall && existing === hookText) { fs.unlinkSync(prePush); console.log('Removed kit-only pre-push hook'); }
    if (!changed) console.log('Settings unchanged');
  });
}
try {
  if (process.argv.slice(2).some(a => a !== '--uninstall')) throw Error('usage: install-tool-guard.mjs [--uninstall]');
  install(process.argv.includes('--uninstall'));
} catch (error) { console.error(error instanceof SyntaxError ? 'Invalid settings JSON; no merge' : error.message); process.exitCode = 1; }
