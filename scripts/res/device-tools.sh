# Shared lookup for res probes and native device commands. Print the executable
# without following symlinks, and never fall through a pinned RES_ADB override.
res_device_tool() {
  local name="$1" candidate candidates=()
  if [ "$name" = adb ] && [ "${RES_ADB+x}" ]; then
    candidate=$(command -v -- "$RES_ADB") || return 1
    candidates=("$candidate")
  else
    candidate=$(command -v -- "$name") || candidate=
    candidates=("$candidate")
    [ -z "${HOME:-}" ] || candidates+=("$HOME/.local/bin/$name")
    case "$name" in
      adb)
        [ -z "${ANDROID_HOME:-}" ] || candidates+=("$ANDROID_HOME/platform-tools/adb")
        [ -z "${ANDROID_SDK_ROOT:-}" ] || candidates+=("$ANDROID_SDK_ROOT/platform-tools/adb")
        [ -z "${HOME:-}" ] || candidates+=("$HOME/Library/Android/sdk/platform-tools/adb") ;;
      afcclient|idevice_id|ideviceinfo|pymobiledevice3|iproxy)
        candidates+=("/opt/homebrew/bin/$name" "/usr/local/bin/$name") ;;
    esac
  fi
  for candidate in "${candidates[@]}"; do
    [ -f "$candidate" ] && [ -x "$candidate" ] || continue
    case "$candidate" in /*) ;; *) candidate="$PWD/$candidate" ;; esac
    printf '%s\n' "$candidate"
    return 0
  done
  return 1
}
