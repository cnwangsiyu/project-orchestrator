import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { need } from './dora-common.mjs';
import { androidCommandRejected, shellQuote } from './device-platform.mjs';

const parser = fileURLToPath(new URL('./dora-ui.py', import.meta.url));
export function parseDoraUi(mode, bundle, name, input) {
  const result = spawnSync('python3', ['-I', '-B', parser, mode, bundle, name],
    { input, timeout: 4000, maxBuffer: 1024 * 1024 });
  need(result.status === 0, 'Dora UI observation could not be parsed');
  return JSON.parse(result.stdout);
}

export async function androidAlerts(ops, bundle, name) {
  const handled = [];
  let mode = 'alert';
  const read = async () => {
    await ops.checkpoint();
    const xml = await ops.device(['shell', '-tt', 'uiautomator dump /dev/tty'], 18_000);
    return parseDoraUi(mode, bundle, name, xml);
  };
  for (let count = 0; count < 10; count++) {
    const first = await read();
    if (first.none) return handled;
    need(!first.blocked && first.point && first.button, 'Dora prompt needs explicit handling: ' + (first.blocked ?? 'unverified'));
    const second = await read();
    need(JSON.stringify(first) === JSON.stringify(second), 'Dora alert changed before input');
    await ops.checkpoint();
    const result = await ops.device(['shell', ['input', 'tap', ...first.point].map(shellQuote).join(' ')], 8000,
      { operation: true, packageReply: true });
    need(!androidCommandRejected({ code: result.code, stdout: result.output, stderr: result.stderr }), 'Dora alert input failed');
    handled.push({ button: first.button });
    mode = first.button === 'IGNORE FOREVER' ? 'confirm-debug' : 'alert';
    const after = await read();
    need(JSON.stringify(first) !== JSON.stringify(after), 'Dora alert did not change after input; no repeated tap');
    if (after.none) return handled;
  }
  need(false, 'Dora automatic alert limit reached');
}

export async function iosAlerts(bdc, bundle, name, observe, button) {
  const handled = [];
  for (let count = 0; count < 10; count++) {
    const before = await observe(timeout => bdc.alert(bundle, timeout));
    const choice = parseDoraUi('ios-alert', bundle, name, JSON.stringify({ ...before, button }));
    if (choice.none) return handled;
    need(!choice.blocked && choice.button, 'Dora iOS prompt needs explicit handling: ' + (choice.blocked ?? 'unverified'));
    const again = await observe(timeout => bdc.alert(bundle, timeout));
    need(JSON.stringify(before) === JSON.stringify(again), 'Dora iOS alert changed before input');
    await observe(timeout => bdc.acceptAlert(bundle, choice.button, timeout));
    handled.push({ button: choice.button });
    const after = await observe(timeout => bdc.alert(bundle, timeout));
    need(JSON.stringify(before) !== JSON.stringify(after), 'Dora iOS alert did not change; no repeated tap');
    button = undefined;
  }
  need(false, 'Dora iOS automatic alert limit reached');
}
