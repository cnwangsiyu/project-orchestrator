import { execFileSync } from 'node:child_process';
import { featureReviewPasses, reviewScope } from './review-policy-data.mjs';
import { reviewField } from './review-contract.mjs';

const sha = /^[a-f\d]{40}(?:[a-f\d]{24})?$/i;
const source = filename => /(?:\.(?:[cm]?[jt]sx?|vue|svelte|css|scss|less|html|sql|lua|rs|go|py|rb|php|sh|bash|zsh|swift|m{1,2}|[ch](?:pp|xx)?|cc|hh|cs|java|kt|kts|dart|gradle|groovy|scala|proto|pl|r|exs?|erl|hrl|s|asm|zig|fsx?|bzl)|(?:^|\/)(?:Makefile|CMakeLists\.txt|BUILD(?:\.bazel)?|Dockerfile))$/i.test(filename)
  && !/(?:^|\/)(?:__tests__|tests?|fixtures?|specs?|testdata|snapshots?|androidTest|UITests|unitTests)(?:\/|$)|(?:[._-](?:tests?|spec|scenarios)|Tests?)\.[^.]+$|(?:^|\/)test_[^/]+$/i.test(filename);
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 16 * 1024 * 1024 });
const additions = numstat => numstat.split('\0').reduce((sum, row) => {
  const match = /^(\d+)\t\d+\t([\s\S]+)$/.exec(row);
  return sum + (match && source(match[2]) ? Number(match[1]) : 0);
}, 0);

export function acceptedSource(brief) {
  const base = reviewField(brief, 'Feature base'), accepted = reviewField(brief, 'First accepted source');
  if (!base && !accepted) return null;
  if (!sha.test(base ?? '') || !sha.test(accepted ?? '')) throw Error('Fix budget requires full commit SHAs for Feature base and First accepted source.');
  return { base, accepted };
}

export function checkReviewGrowth({ cwd, candidate, task, brief, history = [] }) {
  const fix = Boolean(reviewField(brief, 'Blocking findings to fix') || reviewField(brief, 'Fix budget'));
  if (fix && !reviewScope(task)) throw Error('Scoped fixes require --review-scope with the original feature key.');
  const explicit = acceptedSource(brief);
  const recorded = featureReviewPasses(history, task).find(row => row.acceptedSource)?.acceptedSource;
  if (recorded && explicit && (recorded.base !== explicit.base || recorded.accepted !== explicit.accepted))
    throw Error('Fix budget baseline differs from the first accepted review pass; do not reset it on a fix.');
  const baseline = recorded ?? explicit;
  if (!baseline) {
    if (fix)
      throw Error('Fix budget needs the first accepted source and feature base, either pinned in brief.md or in the first review launch.');
    return null;
  }
  let oldLines, newLines;
  try {
    git(cwd, 'merge-base', '--is-ancestor', baseline.base, baseline.accepted);
    git(cwd, 'merge-base', '--is-ancestor', baseline.base, candidate ?? 'HEAD');
    const args = ['diff', '--numstat', '-z', '--no-renames', '--no-ext-diff', baseline.base];
    oldLines = additions(git(cwd, ...args, baseline.accepted, '--'));
    newLines = additions(git(cwd, ...args, ...(candidate ? [candidate] : []), '--'));
    if (!candidate && git(cwd, 'ls-files', '--others', '--exclude-standard', '-z').split('\0').some(source))
      throw Error('untracked source');
  } catch {
    throw Error('Fix budget cannot read the pinned Git comparison; verify the baseline commits and stage any untracked source before dispatch.');
  }
  const delta = newLines - oldLines;
  const percent = oldLines === 0 ? (delta > 0 ? 'unbounded (zero baseline)' : '0%') : `${(100 * delta / oldLines).toFixed(1)}%`;
  return { exceeded: delta > 150 || delta > oldLines / 2,
    text: `Fix growth: ${oldLines} → ${newLines} non-test source additions (${delta >= 0 ? '+' : ''}${delta} lines; ${percent}); limit +50% or +150 lines.` };
}
