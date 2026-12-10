import fs from 'node:fs';
import path from 'node:path';

const manifest = 'scripts/landing-cli.json';

const usage = /\b(?:usage|options|commands|missing|required|unknown (?:flag|option|argument|command))\b/i;
const crash = /(?:^|\n)\s*(?:Traceback |(?:Reference|Syntax|Type|Name|Import|ModuleNotFound|Range)Error:)|internal\/modules|ERR_MODULE_NOT_FOUND/;

export function smokeEntries(root, files, previous) {
  const local = path.join(root, manifest);
  const source = fs.existsSync(local) ? local : new URL('../landing-cli.json', import.meta.url);
  const entries = JSON.parse(fs.readFileSync(source, 'utf8'));
  if (!entries || Array.isArray(entries) || typeof entries !== 'object') throw Error('invalid landing CLI manifest');
  for (const [file, argv] of Object.entries(entries)) {
    if (!/^scripts\/(?:[\w-]+\/)*[\w.-]+$/.test(file) || !Array.isArray(argv) || argv.length !== 1 ||
        (argv[0] !== '--help' && !(file === 'scripts/skill-autoupdate.mjs' && argv[0] === '--status'))) throw Error('invalid landing CLI manifest entry');
  }
  const changed = new Set(files);
  if (files.includes(manifest) && previous) for (const [file, argv] of Object.entries(entries))
    if (JSON.stringify(argv) !== JSON.stringify(previous[file])) changed.add(file);
  return [...changed].sort().flatMap(file => {
    if (!Object.hasOwn(entries, file)) return [];
    const target = path.join(root, file);
    const stat = fs.lstatSync(target, { throwIfNoEntry: false });
    if (!stat?.isFile() || fs.realpathSync(target) !== target) return []; // deleted command
    return [{ file, argv: entries[file], shell: !/\.(?:mjs|cjs|js|py)$/.test(file) }];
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
