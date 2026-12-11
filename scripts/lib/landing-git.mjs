import { spawnSync } from 'node:child_process';

const gitEnv = { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' };
for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE', 'KIT_LAND', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_PARAMETERS']) delete gitEnv[name];

export function gitRun(cwd, args, env = {}) {
  return spawnSync('git', ['-c', 'submodule.recurse=false', '-c', 'commit.gpgSign=false', '-C', cwd, ...args], {
    env: { ...gitEnv, ...env }, encoding: 'utf8', timeout: 180_000, maxBuffer: 32 * 2 ** 20,
  });
}
export function pushLandingMain(cwd, run = gitRun) {
  return run(cwd, ['push', '--quiet', 'origin', 'HEAD:refs/heads/main'], { KIT_LAND: '1' });
}

export function ancestor(cwd, before, after, env) {
  const r = gitRun(cwd, ['merge-base', '--is-ancestor', before, after], env);
  if (r.status === 0 || r.status === 1) return r.status === 0;
  throw Error('could not check revision ancestry');
}

export function git(cwd, ...args) {
  const r = gitRun(cwd, args);
  if (r.status !== 0 || r.error) throw Error(`git ${args[0]} failed (${r.error?.code || r.status || r.signal}); check Git access and state in ${cwd}`);
  return r.stdout.replace(/\n$/, '');
}
