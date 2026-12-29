import { gzipSync } from 'node:zlib';

// Answer a phoneScript() batch from a fake that only knows single commands.
// `run(command, exec)` returns the command's stdout; `exec` marks exec-out output.
export const isPhoneScript = command => command[0] === 'exec-out' && command[1].startsWith('m() { printf ');

export async function answerPhoneScript(script, run, { gzip = true, clock = 1796389000 } = {}) {
  const [, mark, body] = /^m\(\) \{ printf '\\n%s %s %s\\n' (\S+) .*?\}; \{ m 0; (.*); m \$\?; \} 2>\/dev\/null \| /.exec(script);
  const chunks = [Buffer.from(`\n${mark} 0 ${clock}.000000000\n`)];
  let apk;
  for (const command of body.split('; m $?; ')) {
    let output, code = 0;
    try {
      const path = /^p=\$\((pm path .*?)\); /.exec(command)?.[1];
      if (path) apk = output = String(await run(path));
      else if (command === 'sha256sum "${p#package:}"') output = await run('sha256sum ' + apk.replace(/^package:/, ''));
      else output = await run(command, command.startsWith('screencap'));
    } catch (error) {
      output = error.code === 'TIMEOUT' ? 'DUMP TIMEOUT' : '';
      code = error.code === 'TIMEOUT' ? 0 : 1;
    }
    clock++;
    chunks.push(Buffer.from(output), Buffer.from(`\n${mark} ${code} ${clock}.000000000\n`));
  }
  const reply = Buffer.concat(chunks);
  return gzip ? gzipSync(reply) : reply;
}
