import { once } from 'node:events';
import { spawn } from 'node:child_process';

export async function toolShell(shell, command, { cwd, env } = {}) {
  // Match the runtime's ignored stdin. macOS system Bash otherwise may not
  // source BASH_ENV in Node's synchronous or piped-stdin launch.
  const child = spawn(shell, ['-c', command], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], signal: AbortSignal.timeout(5000) });
  let stdout = '', stderr = '';
  child.stdout.setEncoding('utf8').on('data', data => { stdout += data; });
  child.stderr.setEncoding('utf8').on('data', data => { stderr += data; });
  const [status] = await once(child, 'close');
  return { status, stdout, stderr };
}
