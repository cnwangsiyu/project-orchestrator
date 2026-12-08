import fs from 'node:fs';

// Compile only for text that Android's virtual keymap cannot represent. The platform
// runner provides UiAutomator/JUnit; no app, IME, clipboard or global setting is used.
export const buildFieldJar = `
set -eu
umask 077
tools=$(sdk_tools)
JAVA_HOME=$(jdk17); export JAVA_HOME
sdk=$(dirname "$(dirname "$tools")")
for platform in "$sdk"/platforms/android-*; do
  [ -f "$platform/optional/android.test.base.jar" ] && [ -f "$platform/uiautomator.jar" ] && break
done
d=$(mktemp -d); trap 'rm -rf "$d"' EXIT
printf '%s' "$1" > "$d/DeviceFieldText.java"
"$JAVA_HOME/bin/javac" --release 8 -classpath "$platform/android.jar:$platform/uiautomator.jar:$platform/optional/android.test.base.jar" -d "$d" "$d/DeviceFieldText.java"
"$tools/d8" --min-api 28 --lib "$platform/android.jar" --output "$d/field.jar" "$d"/org/example/resdevice/*.class
cat "$d/field.jar"`;

const runField = `
set -eu
d=$(mktemp -d /data/local/tmp/res-field-XXXXXXXX)
jar=$d/field.jar
cleanup() { rm -f "$jar" && rmdir "$d"; }
trap cleanup EXIT
cat > "$jar"; chmod 444 "$jar"
result=$(uiautomator runtest "$jar" -s -c org.example.resdevice.DeviceFieldText#testInsert -e pkg "$1" -e rid "$2" -e kind "$3" -e value "$4" -e box "$5" 2>&1)
printf '%s\\n' "$result" | grep -Eq '^OK [(]1 test[)]\r?$'
cleanup && test ! -e "$d" || exit 1
trap - EXIT
printf 'FIELD_SET_CLEAN'`;

export async function insertUnicode({ bundle, field, value, invoke, adb, sdkTools, shellQuote }) {
  const java = fs.readFileSync(new URL('./DeviceFieldText.java', import.meta.url), 'utf8');
  const build = await invoke('sh', ['-c', sdkTools + buildFieldJar, 'build-field-test', java], { timeout: 30_000 });
  if (build.code !== 0 || build.timedOut || !build.stdout.subarray(0, 4).equals(Buffer.from('504b0304', 'hex'))) {
    throw Object.assign(Error('Unicode input requires Android SDK build-tools 34+, SDK platform and JDK 17 on the device host'), { kind: 'TEXT_TOOL_UNAVAILABLE' });
  }
  // The stock uiautomator shell wrapper stops parsing at an empty argument.
  const encode = s => 'x' + Buffer.from(s).toString('base64');
  const command = ['sh', '-c', runField, 'res-field', bundle, ...[field.id, field.type, value].map(encode), field.bounds.join(',')].map(shellQuote).join(' ');
  const result = await adb(['shell', '-T', command], { operation: true, onInput: stdin => stdin.end(build.stdout), timeout: 30_000 });
  if (result.code !== 0 || result.timedOut || result.stdout.toString().trim() !== 'FIELD_SET_CLEAN') {
    throw Object.assign(Error('UiAutomator field update or scratch cleanup unverified; do not repeat input blindly'), { kind: 'TEXT_UNVERIFIED' });
  }
}
