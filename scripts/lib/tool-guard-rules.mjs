import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { shellList } from './tool-guard-shell.mjs';
import { flagValue, remoteControlFlag, remoteControlOff, workerSettingsArg } from './claude-launch.mjs';

export const defaults = Object.freeze({ H1: true, H2: true, H3: true, H4: true, H5: true, nativeHooks: false });
export const suiteHint = 'Kit suites use node scripts/test/run-all.mjs --on devbox --files NAME,... (or --changed). For the 1–3 closest main-mini checks prefix KIT_LOCAL_SUITE=1, at most two concurrently per worker; shared suite admission still applies.';
const pidHint = 'Stop processes by PID only: pgrep -f <pattern> (PIDs only), then ps -o pid,comm -p <pid> to confirm, then kill <pid>';
const watchHint = 'Run the watcher as a tracked background task (run_in_background), alone, never with &';
const base = v => path.basename(v ?? '');
const block = (rule, what, replacement, kind) => ({ action: 'block', rule, kind,
  message: `${what}\n${replacement}\n(guard ${rule}; disable in _shared/tool-guard.json if this is a false positive and tell the rules owner)` });
const push = () => block('H2', 'Direct push to the kit default branch.', 'node "$HOME/.agents/skills/project-orchestrator/scripts/land.mjs" --task <task-worktree> --changed', 'default-branch');
const allow = { action: 'allow' };

// Verify Git lineage, not a directory name. This includes independent integration
// clones as well as linked worktrees. Do not inspect remote URLs or Git config.
// The usual case needs no subprocess, including the kit installed as a submodule.
function checkout(directory) {
  let root;
  try { root = fs.realpathSync(directory); } catch { return null; }
  while (root !== path.dirname(root)) {
    const marker = path.join(root, '.git'), stat = fs.statSync(marker, { throwIfNoEntry: false });
    if (stat) {
      let dir = marker;
      if (stat.isFile() && stat.size < 4096) {
        const target = /^gitdir: ([^\n]+)\n?$/.exec(fs.readFileSync(marker, 'utf8'))?.[1];
        if (!target) return null;
        dir = path.resolve(root, target);
      } else if (!stat.isDirectory()) return null;
      const link = path.join(dir, 'commondir'), entry = fs.lstatSync(link, { throwIfNoEntry: false });
      if (entry && (!entry.isFile() || entry.size > 4096)) return null;
      const common = entry ? path.resolve(dir, fs.readFileSync(link, 'utf8').trim()) : dir;
      return { root, common: fs.realpathSync(common) };
    }
    root = path.dirname(root);
  }
  return null;
}
let ownCommon;
export function kitRoot(directory) {
  if (!directory || !path.isAbsolute(directory)) return null;
  const tree = checkout(directory);
  if (!tree) return null;
  ownCommon ??= checkout(fileURLToPath(new URL('../../', import.meta.url)))?.common;
  if (tree.common === ownCommon) return tree.root;
  const result = spawnSync('git', ['-C', tree.root, 'merge-base', '--is-ancestor', 'ca836389ae2f5e693fb3b1f1e92c6fe273290563', 'HEAD'],
    { stdio: 'ignore', timeout: 120, env: { PATH: process.env.PATH, HOME: os.homedir(), GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1' } });
  return result.status === 0 ? tree.root : null;
}
const protectedRef = ref => /^(?:refs\/heads\/)?(?:main|master)$/.test(ref);
function pushesMain(words, cwd, rootOf) {
  let i = 1;
  while (words[i] === '-C' || words[i] === '-c') {
    if (!words[i + 1]) return false;
    if (words[i] === '-C') cwd = path.resolve(cwd, words[i + 1]);
    i += 2;
  }
  if (words[i++] !== 'push') return false;
  const pos = [];
  for (; i < words.length; i++) {
    const v = words[i];
    if (['--dry-run', '-n', '--help', '-h'].includes(v)) return false;
    if (['--push-option', '-o', '--receive-pack', '--exec'].includes(v)) { i++; continue; }
    if (!v.startsWith('-')) pos.push(v);
  }
  return pos[0] === 'origin' && pos.slice(1).some((ref,i) => pos[i] !== 'tag' && protectedRef(ref.replace(/^\+/, '').split(':').at(-1))) && !!rootOf(cwd);
}
const recommended = /推荐|默认|recommended|\bdefault\b/i;
const timed = /(?:\d{1,2}[:：]\d{2}|\d+\s*(?:分钟|小时|天)后|立即|马上|立刻)/;
export function cardLint(questions) {
  const issues = new Set();
  for (const q of questions) {
    const s = q.question, first = q.options[0];
    if (!/\p{Script=Han}/u.test(s)) issues.add('请用中文写问题。');
    if (!recommended.test(first.label) && !recommended.test(first.description ?? '')) issues.add('把推荐或默认选项放在第一项并标明。');
    const clause = s.match(/(?:未|不|没(?:有)?|无|没有收到)(?:回复|回答|反对|异议)|除非.{0,8}反对|unless you object|if (?:there is )?no (?:reply|response|objection)/i);
    if (clause) {
      // An explicit wait/no-action default needs no fictitious start time.
      const fallback = s.slice(clause.index + clause[0].length);
      const hold = /^(?:的话|时|就|则|先|我|一直|会|默认|按(?:第[一1]项|推荐)|[：:、，,\s])*(?:等|暂缓|保持|维持|暂停|不(?:会|动|做|开始|操作|执行|使用|发)|wait|hold)/i.test(fallback);
      if (!hold && !((/默认|则|将|按|先|我会|自动|开始|执行|proceed/i.test(s) && timed.test(s)) || /保持现状/.test(fallback))) issues.add('写明未回复时的默认动作和开始时间。');
    }
  }
  return [...issues].join(' ');
}
const atom = value => ({ value, subs: [], dynamic: false, quoted: false, glob: false });
const isMainMini = host => /^Bytedances-Mac-mini-main(?:\.local)?$/i.test(host);
const validReason = s => typeof s === 'string' && /^[\p{L}\p{N}][\p{L}\p{N} ._:/-]{0,99}$/u.test(s) && !/passw|secret|token|credential|private.?key/i.test(s);

export function evaluate(input, config = defaults) {
  const on = id => config[id] ?? defaults[id];
  if (input.tool === 'AskUserQuestion') {
    if (!on('H4') || input.sessionKind !== 'orchestrator') return allow;
    const message = cardLint(input.questions);
    return message ? { rule: 'H4', kind: 'card-lint', action: 'hint', message } : allow;
  }
  if (input.tool === 'pre-push') {
    const skipped = kind => ({ ...allow, rule: 'H2', kind });
    if (!on('H2')) return skipped('rule-disabled');
    if (input.remote !== 'origin') return skipped('non-origin');
    if (!input.refs.length) return skipped('no-updates');
    if (!input.refs.some(ref => /^refs\/heads\/(main|master)$/.test(ref))) return skipped('non-default-ref');
    if (!kitRoot(input.cwd)) return skipped('not-kit');
    return input.env?.KIT_LAND === '1' ? skipped('canonical-landing') : push();
  }
  if (input.tool !== 'Bash') return allow;
  const list = input.argv ? [{ words: input.argv.map(atom), op: ';' }] : shellList(input.command);
  let result = allow;
  const hits = [], roots = new Map();
  const rootOf = cwd => {
    if (!roots.has(cwd)) roots.set(cwd, (input.kitRoot ?? kitRoot)(cwd));
    return roots.get(cwd);
  };
  const inspectSuite = (word, cwd, vars) => {
    if (!word || !cwd) return null;
    let value = word.value;
    if (word.dynamic) value = value.replace(/\$\{([A-Za-z_]\w*)\}|\$([A-Za-z_]\w*)/g, (m, a, b) => vars[a || b] ?? m);
    if (!value || value.includes('\0') || value.includes('$')) return null;
    const file = path.resolve(cwd, value.replace(/^~\//, os.homedir() + '/'));
    const match = /^(.*)\/scripts\/(test\/([^/]+)|res\/test\/run\.mjs)$/.exec(file);
    if (!match || match[3] === 'run-all.mjs') return null;
    const bulk = !!word.glob && /[*?\[]/.test(base(file));
    if (!(bulk || file.endsWith('.mjs')) || (!bulk && /[*?\[]/.test(base(file)) && !fs.existsSync(file))) return null;
    let dir; try { dir = fs.realpathSync(path.dirname(file)); } catch { return null; }
    const root = rootOf(dir);
    if (!root || ![path.join(root, 'scripts/test'), path.join(root, 'scripts/res/test')].includes(dir)) return null;
    return { name: match[3] ?? 'res-scenarios.mjs', bulk };
  };
  function walk(nodes, context, depth = 0) {
    if (depth > 16) throw Error('shell depth');
    let { cwd } = context, vars = { ...context.vars }, loops = [], pipePgrep = false;
    const asyncNodes = new Set();
    for (let i = 0; i < nodes.length; i++) if (nodes[i].op === '&') {
      let j = i; asyncNodes.add(j);
      if (nodes[j].words[0]?.value === '}') while (j > 0 && nodes[j].words[0]?.value !== '{') asyncNodes.add(--j);
      while (j > 0 && ['&&','||','|','|&'].includes(nodes[j - 1].op)) asyncNodes.add(--j);
    }
    for (let index = 0; index < nodes.length; index++) {
      const node = nodes[index], words = [...node.words];
      const detached = context.detached || asyncNodes.has(index);
      const child = { ...context, cwd, vars, detached };
      for (const sub of [...(node.group ? [node.group] : []), ...words.flatMap(w => w.subs)]) {
        const nested = walk(sub, child, depth + 1); if (nested) return nested;
      }
      const local = { ...vars };
      let wrapped = false;
      while (words.length) {
        const w = words[0], v = w.value;
        if (!w.quoted && ['if','then','elif','else','do','{','!'].includes(v)) { words.shift(); continue; }
        if (/^[A-Za-z_]\w*=/.test(v)) { const at = v.indexOf('='); local[v.slice(0, at)] = v.slice(at + 1); words.shift(); continue; }
        if (base(v) === 'env') {
          words.shift();
          while (words[0]?.value === '-u' && words.length > 1) { delete local[words[1].value]; words.splice(0, 2); }
          if (words[0]?.value === '--') words.shift();
          continue;
        }
        if (['command','exec','nohup','nice'].includes(base(v))) {
          if (words[1]?.value.startsWith('-') && !(base(v) === 'nice' && words[1].value === '-n' && /^-?\d+$/.test(words[2]?.value))) break;
          wrapped ||= base(v) === 'nohup'; words.splice(0, base(v) === 'nice' && words[1]?.value === '-n' ? 3 : 1); continue;
        }
        break;
      }
      const a = words.map(w => w.value), bin = base(a[0]), opts = a.slice(1);
      if (!bin) { if (!node.group) vars = local; continue; }
      if (bin === 'cd') { const dest = a[1] === '--' ? a[2] : a[1]; cwd = dest && !/[$*?\0]/.test(dest) && cwd && node.op !== '||' ? path.resolve(cwd, dest.replace(/^~\//, os.homedir() + '/')) : null; }
      if (['sh','bash','zsh'].includes(bin) && /^-[a-z]*c$/.test(a[1]) && a[2] && !words[2].dynamic) {
        const nested = walk(shellList(a[2], depth + 1), { ...child, vars: local, detached: detached || wrapped }, depth + 1);
        if (nested) return nested;
      }
      if (bin === 'done') loops.pop();
      if (bin === 'while' || bin === 'until') loops.push({});
      if (bin === 'for' && a[2] === 'in') loops.push({ variable: a[1], values: words.slice(3) });
      if (on('H3')) {
        const named = ['pkill','killall'].includes(bin);
        const subPgrep = bin === 'kill' && words.slice(1).some(w => w.value === '\0' && w.subs.some(sub => base(sub.at(-1)?.words[0]?.value) === 'pgrep'));
        const xargs = bin === 'xargs' && pipePgrep && base(a.slice(1).find((v, i, arr) => !v.startsWith('-') && !['-I','-n','-P','-L','-s'].includes(arr[i - 1]))) === 'kill';
        if (named || subPgrep || xargs || (bin === 'kill' && opts.includes('-9') && opts.includes('-1'))) {
          if (named && validReason(local.KIT_ALLOW_PATTERN_KILL)) result = { ...allow, rule: 'H3', kind: 'explicit-exception', reason: local.KIT_ALLOW_PATTERN_KILL };
          else return block('H3', 'Pattern or all-process termination is not PID-scoped.', pidHint, named ? bin : subPgrep ? 'pgrep-substitution' : xargs ? 'pgrep-pipe' : 'kill-all');
        }
      }
      pipePgrep = bin === 'pgrep' && node.op === '|';
      if (on('H2') && bin === 'git' && cwd && local.KIT_LAND !== '1' && !local.GIT_DIR && !local.GIT_WORK_TREE && pushesMain(a, cwd, rootOf)) return push();
      const isNode = /^(?:node|nodejs)$/.test(bin) && !opts.some(v => ['-e','-p','--eval','--print','--check','-c'].includes(v));
      const executable = isNode ? a.findIndex((v, i) => i > 0 && !v.startsWith('-')) : 0;
      const script = base(a[executable]);
      if (on('H5')) {
        let start = executable + 1;
        while (['--account','--hub'].includes(a[start])) start += 2;
        if (['codex-worker','codex-worker.mjs'].includes(script) && a[start] === 'watch' && (wrapped || detached || input.background === false))
          {
            const args = a.slice(executable + 1);
            const invocation = args.every(s => /^[A-Za-z0-9_./:@=-]{1,200}$/.test(s)) ? args.join(' ') : 'watch <original watch options>';
            const command = `node \"$HOME/.agents/skills/project-orchestrator/scripts/codex-worker.mjs\" ${invocation}`;
            return block('H5', watchHint, `Bash(${JSON.stringify({ command, run_in_background: true })})`, 'watch');
          }
        const wrapper = script === 'launch-claude-worker.mjs' && a[executable + 1] !== '--stop' && base(a[executable + 2]) === 'claude';
        const flags = wrapper ? a.slice(executable + 3) : opts;
        if ((wrapper || (bin === 'claude' && !['plugin','mcp','config'].includes(opts[0]) && flags.some(f => f === '--bg' || f === '--background')))
          && !flags.includes('--help') && !flags.includes('-h')) {
          const bypass = flags.includes('--dangerously-skip-permissions') || flags.includes('--permission-mode=bypassPermissions') || flags.some((v, i) => v === '--permission-mode' && flags[i + 1] === 'bypassPermissions');
          const main = !wrapper && (flagValue(flags, '--name') ?? flagValue(flags, '-n') ?? '').includes('主对话');
          if (!bypass || !main && (flags.some(remoteControlFlag) || !remoteControlOff(flags)))
          return block('H5', main ? 'A background main conversation needs bypass permission mode.' : 'Background Claude workers need bypass permission mode and start without Remote Control.',
              main ? 'Use the same invocation with: claude --bg --permission-mode bypassPermissions <remaining arguments>'
                : `Use the same invocation without --remote-control: claude --bg --settings '${workerSettingsArg}' --permission-mode bypassPermissions <remaining arguments>. Only a session named with -n "... 主对话" keeps Remote Control.`, 'claude-worker');
        }
      }
      if (on('H1') && isMainMini(input.host) && cwd && (isNode && opts.includes('--test') || bin === 'find' && opts.some((v,i) => ['-exec','-execdir'].includes(v) && base(opts[i+1]) === 'node' && opts[i+2] === '{}'))) {
        for (const arg of opts.filter(v => /(?:^|\/)test\/?$/.test(v) || v === '.')) {
          const dir = path.resolve(cwd, arg), root = rootOf(dir);
          if (root && dir === path.join(root, 'scripts/test')) hits.push({ name: '', bulk: true });
        }
      }
      if (on('H1') && isMainMini(input.host) && cwd && (isNode || /\.mjs$/.test(bin))) {
        const w = words[executable];
        // Resolve only literal/simple for-lists. Never glob the filesystem or run
        // substitutions to infer a loop's target (including scripts/test/$name.mjs).
        const loop = loops.findLast(l => l.variable && w?.dynamic && /\$\{?\w+/.test(w.value) &&
          [...w.value.matchAll(/\$\{([A-Za-z_]\w*)\}|\$([A-Za-z_]\w*)/g)].some(m => (m[1] || m[2]) === l.variable));
        const values = loop ? loop.values.map(item => ({ ...w, glob: w.glob || item.glob,
          value: w.value.replace(/\$\{([A-Za-z_]\w*)\}|\$([A-Za-z_]\w*)/g, (m,a,b) => (a || b) === loop.variable ? item.value : m) }))
          : (isNode && opts.includes('--test') ? words.slice(executable) : [w]);
        for (const value of values) {
          const suite = inspectSuite(value, cwd, local);
          if (suite) hits.push({ ...suite, bulk: suite.bulk || loops.length > 0, override: local.KIT_LOCAL_SUITE === '1' });
        }
      }
    }
    return null;
  }
  // A block from an actually executed nested list is also a block for its parent.
  const check = walk(list, { cwd: input.cwd, vars: { HOME: os.homedir(), ...input.env }, detached: false });
  if (check) return check;
  if (hits.length) {
    const bulk = hits.some(h => h.bulk);
    if (bulk || hits.length > 3 || (hits.length >= 2 && !hits[0].override)) {
      const names = hits.map(h => h.name).filter(n => /^[\w.-]+\.mjs$/.test(n));
      return block('H1', suiteHint, `node scripts/test/run-all.mjs --on devbox${bulk || !names.length ? '' : ' --files ' + [...new Set(names)].join(',')}`, bulk ? 'bulk' : 'several');
    }
    if (hits.length === 1 && !hits[0].override) return { action: 'hint', rule: 'H1', kind: 'single', message: suiteHint };
  }
  return result;
}
