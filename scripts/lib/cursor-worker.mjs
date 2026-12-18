import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { processWorkerEnv } from './worker-process.mjs';
import { sharedCliEnv } from './worker-launch.mjs';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { processAlive, processIdentity } from './process-identity.mjs';
import { redactLogFile } from './log-redaction.mjs';
import { maskLogText } from './nightly-audit.mjs';
import { replaceRegularFile } from './shared-file.mjs';
import { validWorkerIdentifier } from './worker-events.mjs';
import { POLICY_BLOCK_RE } from './policy-block.mjs';
import { isModelNotFound, MODEL_NOT_FOUND } from './model-availability.mjs';

function providerFailure(diagnostic) {
  if (POLICY_BLOCK_RE.test(diagnostic)) return 'policy';
  if (/\b(?:401|unauthenticated|not (?:authenticated|logged in|signed in)|login required|log in to continue)\b/i.test(diagnostic)) return 'login';
  if (isModelNotFound(diagnostic)) return MODEL_NOT_FOUND;
  if (/\b(?:context_length_exceeded|maximum context length|context window exceeded|exceeded request buffer limit)\b/i.test(diagnostic)) return 'thread-too-large';
  if (/\b(?:429|rate.?limit(?:ed| exceeded)?|(?:quota|usage|spend(?:ing)?|request|plan)[ _-]?(?:limit|exceeded|exhausted)(?:[_-]exceeded)?|insufficient[_ ]quota|out of (?:credits|quota))\b/i.test(diagnostic)) return 'quota';
  if (/\b(?:50[234]|unavailable|ECONNRESET|ETIMEDOUT|cannot use this model|connection (?:reset|refused))\b/i.test(diagnostic)) return 'infra';
  return 'failed';
}

const signalGroup = (pid, signal) => {
  if (!pid) return;
  try { process.kill(-pid, signal); } catch (error) { if (error.code !== 'ESRCH') throw error; }
};

export async function runCursor({ bin, opts, tracker, claim, prompt, onThread, onAccepted, beforePublish, stallMin }) {
  const args = ['-p', '--workspace', opts.cwd, '--model', `${opts.model}-${opts.effort}`,
    '--output-format', 'stream-json', '--trust', '--sandbox', 'enabled'];
  if (opts.sandbox === 'read-only') args.push('--mode', 'ask');
  if (opts.thread) args.push('--resume', opts.thread);
  args.push('--', prompt);

  const log = fs.openSync(opts.log, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND
    | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK, 0o600);
  let child, timedOut = false, signal, watchdog, escalation;
  let thread = opts.thread, actualModel, result, stderr = '', observedWork = false, parseError;
  let cleanupConfirmed = true, accepted = false;
  const accept = () => {
    if (!accepted && thread && actualModel) {
      accepted = true;
      onAccepted?.(thread);
    }
  };
  const stop = () => {
    signalGroup(child?.pid, 'SIGTERM');
    escalation ??= setTimeout(() => signalGroup(child?.pid, 'SIGKILL'), 1000);
  };
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  const handlers = signals.map(name => () => { signal = name; stop(); });
  const resetWatchdog = () => {
    clearTimeout(watchdog);
    if (stallMin > 0) watchdog = setTimeout(() => { timedOut = true; stop(); }, stallMin * 60000);
  };
  let failure, exit;
  try {
    if (!fs.fstatSync(log).isFile() || fs.fstatSync(log).nlink !== 1) throw Error('Cursor log must be a single-link regular file');
    child = spawn(bin, args, { cwd: opts.cwd, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
      env: processWorkerEnv({ ...process.env, ...sharedCliEnv }) });
    const closed = new Promise(resolve => {
      child.once('error', error => { parseError = error; });
      child.once('close', resolve);
    });
    signals.forEach((name, i) => process.on(name, handlers[i]));
    if (child.pid) {
      claim.child(child.pid);
      tracker.update({ childPid: child.pid, childPgid: child.pid, childIdentity: processIdentity(child.pid) });
    }
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-16384); });
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on('line', line => {
      if (parseError) return;
      try {
        let row;
        try { row = JSON.parse(line); } catch { return; }
        fs.writeSync(log, line + '\n');
        resetWatchdog();
        if (row.type === 'system' && row.subtype === 'init') {
          if (!validWorkerIdentifier(row.session_id) || (thread && thread !== row.session_id))
            throw Error('Cursor returned an invalid or mismatched chat ID');
          if (typeof row.model === 'string') {
            const reported = row.model.toLowerCase().trim();
            const display = /^(gpt-[\d.]+)[ -](sol|astra|terra) +\d+[km] +(low|medium|high|extra high|xhigh|max)$/.exec(reported);
            const option = /^(gpt-[\d.]+-(?:sol|astra|terra))-(low|medium|high|xhigh|max)$/.exec(reported);
            actualModel = display ? `${display[1]}-${display[2]}` : option?.[1] ?? reported;
            const effort = display ? display[3].replace('extra high', 'xhigh') : option?.[2];
            if (actualModel !== opts.model || effort !== opts.effort)
              throw Error('Cursor reported a different model or effort from the requested tuple');
          }
          if (!thread) claim.thread(row.session_id);
          thread = row.session_id;
          onThread(thread, actualModel);
        } else if (row.type === 'tool_call' || row.type === 'assistant') { observedWork = true; accept(); }
        else if (row.type === 'result') result = row;
      } catch (error) { parseError = error; stop(); }
    });
    resetWatchdog();
    exit = await closed;
    const providerError = result?.is_error === true || result?.subtype === 'error';
    if (providerError || exit !== 0)
      failure = providerFailure(providerError ? JSON.stringify(result.error ?? result.result ?? result.subtype) : stderr);
  } finally {
    clearTimeout(watchdog);
    clearTimeout(escalation);
    // A shell tool can leave descendants even after the CLI closes its streams.
    if (child?.pid && processAlive(-child.pid)) {
      signalGroup(child.pid, 'SIGKILL');
      const deadline = Date.now() + 1000;
      while (processAlive(-child.pid) && Date.now() < deadline) await delay(50);
      cleanupConfirmed = !processAlive(-child.pid);
    }
    signals.forEach((name, i) => process.off(name, handlers[i]));
    fs.closeSync(log);

  }

  const success = !signal && !timedOut && !parseError && exit === 0 && thread && actualModel
    && result?.subtype === 'success' && result.is_error !== true && typeof result.result === 'string' && result.result.trim();
  let final = success ? result.result : 'Cursor did not return a successful terminal result.';
  if (failure === 'login') final = 'BLOCKED: Cursor CLI requires the company team sign-in.\n\nWORKER-RESULT: blocked-environment';
  if (failure === 'quota') final = 'Cursor provider usage limit reached. The lane is cooling down.';
  if (failure === 'thread-too-large') final = 'Cursor rejected the context size; in-place compaction is unavailable in the non-interactive CLI. Continue with a fresh thread and handoff.';
  if (signal) final = 'Cursor turn cancelled.';
  if (timedOut) final = 'Cursor turn stopped after the inactivity deadline.';
  if (!cleanupConfirmed) final += '\nCursor process group cleanup is unverified.';
  const maskedFinal = maskLogText(final);
  final = maskedFinal.text;
  if (success) accept();
  if ((!onAccepted || accepted) && (!beforePublish || await beforePublish({success:!!success,accepted})))
    replaceRegularFile(opts.out, final.trimEnd() + '\n');
  let maskedLog = 0;
  if (cleanupConfirmed) {
    try { maskedLog = redactLogFile(opts.log, { force: true }).masked; }
    catch { console.error('Cursor log redaction could not complete'); }
  }
  tracker.set({ masked: { log: maskedLog, out: maskedFinal.masked } });
  return { thread, actualModel, final, observedWork, failure, cleanupConfirmed,
    status: signal ? 'cancelled' : success && cleanupConfirmed ? 'completed' : 'failed',
    exit: signal ? ({ SIGINT: 130, SIGTERM: 143, SIGHUP: 129 })[signal] : success && cleanupConfirmed ? 0 : 1 };
}
