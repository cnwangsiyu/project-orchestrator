import fs from 'node:fs';
import path from 'node:path';

// A few entries execute real work with no arguments. Only use their safe
// equivalent of --help, not the normal command. Hook probes receive EOF.
const alternate = new Map([
  ['scripts/skill-autoupdate.mjs', ['--status']],
  ['scripts/playwright-extension-mcp.mjs', ['--help']],
  ['scripts/ttadk-search-proxy.mjs', ['--help']],
]);
const usage = /\b(?:usage|options|commands|missing|required|unknown (?:flag|option|argument|command))\b/i;
const crash = /(?:^|\n)\s*(?:Traceback |(?:Reference|Syntax|Type|Name|Import|ModuleNotFound|Range)Error:)|internal\/modules|ERR_MODULE_NOT_FOUND/;

export function smokeEntries(root, files) {
  return files.toSorted().flatMap(file => {
    if (!/^scripts\/(?!test\/|res\/test\/)[\w./-]+$/.test(file) && file !== 'scripts/test/run-all.mjs') return [];
    const target = path.join(root, file);
    const stat = fs.lstatSync(target, { throwIfNoEntry: false });
    if (!stat?.isFile()) return []; // deleted paths, libraries moved to a symlink, non-files
    const source = fs.readFileSync(target, 'utf8');
    const command = /^(?:#!.*\b(?:node|python3?|[bz]?sh)\b)/.test(source) ||
      (/\.[mp]?js$/.test(file) && /\bisMain\(import\.meta\.url\)/.test(source)) ||
      (file.endsWith('.py') && /^if __name__\s*==\s*['"]__main__['"]/m.test(source));
    if (!command) return [];
    if (source.startsWith('#!') && !/\.(?:mjs|py)$/.test(file)) return [{ file, argv: alternate.get(file) ?? ['--help'], shell: true }];
    return [{ file, argv: alternate.get(file) ?? ['--help'] }];
  });
}

export function confirmsUsage(result) {
  const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
  return !result.error && !result.signal && !crash.test(output) &&
    (result.status === 0 || ([1, 2, 64].includes(result.status) && usage.test(output)));
}

// res status is a live readback, not a usage probe. place-devboxes reaches
// warm_slots without taking a lease (status alone does not cover that path).
export const resReadbacks = [['status'], ['place-devboxes', 'devbox-cn', 'node', '--project', 'project-orchestrator']];
