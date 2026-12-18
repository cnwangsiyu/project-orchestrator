# Only worker tool shells have a scope. Avoid registering nested shells.
if [[ -n ${KIT_WORKER_PROCESS_SCOPE:-} && ${KIT_WORKER_SHELL_ACTIVE:-} != 1 && -n ${ZSH_EXECUTION_STRING:-}
      && ( ${KIT_WORKER_CLAUDE:-} != 1 || -z ${CLAUDE_PROJECT_DIR:-} ) ]]; then
  exec "$KIT_WORKER_PYTHON" -B "$ZDOTDIR/../../lib/worker-process.py" launch "$KIT_WORKER_PROCESS_SCOPE" /bin/zsh -c "$ZSH_EXECUTION_STRING" "$0" "$@"
fi
if [[ ${KIT_WORKER_HYGIENE:-} == 1 ]]; then
  function ./gradlew {
    "$KIT_WORKER_NODE" "$ZDOTDIR/../../lib/worker-command-gate.mjs" gradlew && command ./gradlew "$@"
  }
fi
