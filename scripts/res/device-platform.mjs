import path from 'node:path';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { normalizeUrlScheme } from './device-url.mjs';

export const UNKNOWN = 'UNVERIFIED';
export const fields = ['airplane', 'wifi', 'bluetooth', 'volume', 'screen'];
export const shellQuote = value => "'" + String(value).replaceAll("'", "'\\''") + "'";
const androidPackageName = owner => owner?.match(/^(android|systemui|[A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)+)(?::[A-Za-z0-9_.$-]+)?$/)?.[1];
const androidRecord = /^(?:ActivityRecord|Window)\{([a-f0-9]+)\s+u(\d+)\s+([^}\r\n]+)\}/i;
const androidPermissionControllers = new Set(['com.google.android.permissioncontroller', 'com.android.permissioncontroller']);
const androidInstallers = new Set(['com.android.packageinstaller', 'com.google.android.packageinstaller']);
const androidSystemOwners = new Set(['android', 'systemui', 'com.android.systemui', 'com.android.vending', ...androidInstallers]);
const androidSystemTitles = new Map([['google play protect', 'PLAY_PROTECT'], ['play protect', 'PLAY_PROTECT'],
  ['blocked by play protect', 'PLAY_PROTECT'], ['app updated', 'APP_UPDATED']]);
const androidOverlayTitles = new Map([['NotificationShade', 'NOTIFICATION_SHADE'], ['Keyguard', 'KEYGUARD']]);

function androidOwners(output, fields, { activity = false, topFocusedDisplayId } = {}) {
  const selected = new Map(), unscoped = new Map(), seenDisplays = new Set();
  let display;
  for (const raw of output.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('WINDOW MANAGER ')) display = undefined;
    const header = line.match(/^Display(?:\s*:\s*mDisplayId\s*[:=]\s*|\s+#?)(\d+)\b/);
    if (header) {
      display = Number(header[1]);
      seenDisplays.add(display);
    }
    const field = line.match(/^([\w]+)\s*[:=]\s*(.*)$/);
    let name = field?.[1].toLowerCase();
    // ActivityTaskManager prints this global summary after all display/task sections.
    const summary = activity && display !== undefined && /^ {2}ResumedActivity:/.test(raw);
    if (summary) name = 'globalresumedactivity';
    if (fields.includes(name) && (summary || display === 0 || display === undefined)) {
      const values = display === 0 && !summary ? selected : unscoped;
      if (!values.has(name)) values.set(name, new Set());
      values.get(name).add(field[2]);
    }
  }
  if (topFocusedDisplayId !== 0 && [...seenDisplays].some(id => id !== 0)) unscoped.delete('globalresumedactivity');
  return new Map([...unscoped, ...selected]);
}

function androidOwner(rows, field, windowPackages) {
  const owners = new Map();
  for (const value of rows.get(field.toLowerCase()) ?? []) {
    if (value === 'null') continue;
    const record = value.match(androidRecord);
    if (!record) {
      owners.set('unknown', { field, user: null, packageName: null });
      continue;
    }
    const [, id, user, title] = record;
    const component = title.replace(/^Splash Screen\s+/, '').split(/\s/)[0];
    const [owner, className, extra] = component.split('/');
    const componentPackage = androidPackageName(owner);
    const packageName = windowPackages?.has(id) ? windowPackages.get(id) : componentPackage ?? null;
    const activity = componentPackage === packageName && !extra && /^[A-Za-z_.][A-Za-z0-9_.$]*$/.test(className ?? '') ? className : null;
    const grantPermissions = /(?:^|\.)GrantPermissionsActivity$/.test(activity ?? '');
    const permissionDialog = androidPermissionControllers.has(packageName) && (!activity || grantPermissions)
      || androidInstallers.has(packageName) && grantPermissions;
    const systemTitle = androidSystemOwners.has(packageName) && (androidSystemTitles.get(title.toLowerCase())
      ?? (componentPackage === packageName && androidSystemTitles.get(title.slice(component.length).trim().toLowerCase())));
    const overlay = ['android', 'systemui', 'com.android.systemui'].includes(packageName) && androidOverlayTitles.get(title);
    const dialog = permissionDialog ? 'RUNTIME_PERMISSION' : systemTitle || overlay;
    // Window titles can contain user content. Retain only component identifiers and known OS titles.
    const safeTitle = systemTitle ? (systemTitle === 'APP_UPDATED' ? 'App updated' : 'Play Protect')
      : /^(?:NotificationShade|StatusBar|Keyguard|NavigationBar\d*)$/.test(title) ? title
        : activity ? `${owner}/${activity}` : componentPackage === packageName ? owner : null;
    const window = field === 'mCurrentFocus' ? { id, title: safeTitle,
      ...(/^Splash Screen\s/.test(title) && { starting: true }) } : undefined;
    owners.set(user + ':' + packageName, { field, user: Number(user), packageName, activity, window,
      ...(dialog && { dialog }) });
  }
  const otherUser = [...owners.values()].find(owner => owner.user !== 0 && owner.user !== null);
  return otherUser ?? (owners.size === 1 ? owners.values().next().value
    : owners.size ? { field, user: null, packageName: null, ambiguous: true, candidates: [...owners.values()] } : null);
}

function androidWindowPackages(output) {
  const packages = new Map();
  let id;
  for (const line of output.split(/\r?\n/)) {
    if (/^\s*Window #\d+\b/.test(line)) id = line.match(/Window\{([a-f0-9]+)\s/i)?.[1];
    else if (/^\s*WINDOW MANAGER\b/.test(line)) id = undefined;
    if (!id) continue;
    const pkg = line.match(/^\s*mOwnerUid=\d+\b[^\r\n]*?\bpackage=([A-Za-z0-9_.]+)(?:\s|$)/)?.[1];
    if (androidPackageName(pkg)) {
      packages.set(id, packages.has(id) && packages.get(id) !== pkg ? null : pkg);
      id = undefined;
    }
  }
  return packages;
}

function androidLiveWindowDump(output) {
  const history = output.search(/^WINDOW MANAGER LAST ANR\b/m);
  if (history < 0) return output;
  // The saved ANR snapshot has its own WINDOW MANAGER DISPLAY CONTENTS header.
  const after = output.slice(history);
  const live = after.search(/^WINDOW MANAGER (?:POLICY|ANIMATOR|SESSIONS)\b/m);
  return live < 0 ? '' : after.slice(live);
}

async function androidDisplayFocus(window, readDisplays) {
  const live = androidLiveWindowDump(window ?? '');
  const { current, hasWindowReadback } = androidWindowFocus(live);
  if (current || (hasWindowReadback && /^WINDOW MANAGER DISPLAY CONTENTS\b/m.test(live))) return live;
  // The window list does not prove focus; ask for the explicit display fields.
  const displays = await readDisplays();
  return displays ? `${live}\n${displays}` : live;
}

function androidWindowFocus(output, detailed = false) {
  output = androidLiveWindowDump(output);
  const topDisplay = output.match(/^\s*mTopFocusedDisplayId\s*[:=]\s*(-?\d+)\b/m)?.[1];
  const rows = androidOwners(output, ['mcurrentfocus', 'mfocusedapp']);
  return { current: androidOwner(rows, 'mCurrentFocus', detailed ? androidWindowPackages(output) : undefined), app: androidOwner(rows, 'mFocusedApp'),
    hasWindowReadback: rows.has('mcurrentfocus') || rows.has('mfocusedapp'),
    ...(topDisplay !== undefined && { topFocusedDisplayId: Number(topDisplay), otherDisplay: Number(topDisplay) !== 0 }) };
}

const windowRect = value => {
  const match = /^\s*(?:Rect\()?\[?\s*(-?\d+)\s*,\s*(-?\d+)\s*(?:\]\s*\[|-)\s*(-?\d+)\s*,\s*(-?\d+)\s*(?:\]|\))?/.exec(value ?? '');
  if (!match) return null;
  const rect = match.slice(1).map(Number);
  return rect[0] < rect[2] && rect[1] < rect[3] ? rect : null;
};
const rectContains = ([left, top, right, bottom], [x, y]) => left <= x && x < right && top <= y && y < bottom;

// AOSP dumps the default display InsetsState, then window Z order (top first).
// Missing geometry is not evidence that a coordinate is safe.
export function androidUiPoint(output, bundle, windowId, point) {
  const live = androidLiveWindowDump(output);
  const { current, otherDisplay } = androidWindowFocus(live, true);
  if (otherDisplay || current?.window?.id !== windowId || current.user !== 0 || current.packageName !== bundle) return 'FOREGROUND_MISMATCH';
  const displaySection = live.split(/^WINDOW MANAGER WINDOWS\b.*$/m);
  if (displaySection.length !== 2) return 'UI_WINDOW_UNVERIFIED';
  const [displays, windowList] = displaySection;
  const defaultDisplay = displays.split(/^(?=\s*Display(?:\s*:\s*mDisplayId\s*[=:]\s*|\s+#?)\d+\b)/m)
    .find(part => /^\s*Display(?:\s*:\s*mDisplayId\s*[=:]\s*|\s+#?)0\b/.test(part));
  if (!defaultDisplay?.includes('InsetsState')) return 'UI_WINDOW_UNVERIFIED';
  const displayFrame = windowRect(defaultDisplay.match(/\b(?:mDisplayFrame|displayFrame)\s*=\s*([^\r\n}]+)/)?.[1]);
  if (!displayFrame) return 'UI_WINDOW_UNVERIFIED';
  const rows = [...windowList.matchAll(/^\s*Window #(\d+)\s+Window\{([a-f\d]+)\s+u\d+\s+[^\r\n}]+\}[^\r\n]*$/gmi)];
  const appIndex = rows.findIndex(row => row[2] === windowId);
  if (appIndex < 0 || rows.slice(0, appIndex + 1).some((row, i) => Number(row[1]) !== i)) return 'UI_WINDOW_UNVERIFIED';
  const details = i => windowList.slice(rows[i].index + rows[i][0].length, rows[i + 1]?.index);
  const frame = block => windowRect(block.match(/(?:^|[ \t])(?:frame|mFrame)\s*=\s*([^\r\n}]+)/m)?.[1]);
  const display = block => block.match(/\bmDisplayId\s*=\s*(-?\d+)\b/)?.[1];
  const app = frame(details(appIndex));
  if (!app || display(details(appIndex)) !== '0') return 'UI_WINDOW_UNVERIFIED';
  const safe = [Math.max(app[0], displayFrame[0]), Math.max(app[1], displayFrame[1]),
    Math.min(app[2], displayFrame[2]), Math.min(app[3], displayFrame[3])];
  let hasBarInsets = false;
  for (const line of defaultDisplay.split(/\r?\n/)) {
    const type = line.match(/\b(?:type|mType)=(statusBars?|navigationBars?|ime|displayCutout|captionBar|mandatorySystemGestures|ITYPE_(?:STATUS_BAR|NAVIGATION_BAR|IME|DISPLAY_CUTOUT))\b/i)?.[1];
    if (!type || !/\bInsetsSource\b/.test(line)) continue;
    if (/status|navigation/i.test(type)) hasBarInsets = true;
    const visible = line.match(/\b(?:visible|mVisible)=(true|false)\b/i)?.[1];
    if (visible === 'false') continue;
    const inset = frame(line);
    if (!inset || visible !== 'true') return 'UI_WINDOW_UNVERIFIED';
    if (rectContains(inset, point)) return 'UI_TARGET_OCCLUDED';
    if (/^(?:ime|ITYPE_IME)$/i.test(type)) continue;
    // Clamp edge-to-edge sources to the app's safe frame. Partial sources
    // (cutouts, bubbles and floating IMEs) are handled by point containment.
    if (inset[0] <= safe[0] && inset[2] >= safe[2]) {
      if (inset[1] <= safe[1]) safe[1] = Math.max(safe[1], inset[3]);
      if (inset[3] >= safe[3]) safe[3] = Math.min(safe[3], inset[1]);
    } else if (inset[1] <= safe[1] && inset[3] >= safe[3]) {
      if (inset[0] <= safe[0]) safe[0] = Math.max(safe[0], inset[2]);
      if (inset[2] >= safe[2]) safe[2] = Math.min(safe[2], inset[0]);
    }
  }
  if (!hasBarInsets) return 'UI_WINDOW_UNVERIFIED';
  if (!rectContains(safe, point)) return 'UI_TARGET_OCCLUDED';
  for (let i = 0; i < appIndex; i++) {
    const block = details(i);
    const id = display(block);
    if (id === undefined) return 'UI_WINDOW_UNVERIFIED';
    if (id !== '0') continue;
    const on = /\b(?:isVisible|isOnScreen|mHasSurface)=true\b/.test(block);
    if (!on && /\b(?:mHasSurface|isOnScreen)=false\b/.test(block)) continue;
    const covering = frame(block);
    if (!covering) return 'UI_WINDOW_UNVERIFIED';
    if (rectContains(covering, point)) return 'UI_TARGET_OCCLUDED';
  }
  return null;
}

function androidFocusObservation(windowOutput, activityOutput, detailed = false) {
  const { current, app, otherDisplay, topFocusedDisplayId, hasWindowReadback } = androidWindowFocus(windowOutput, detailed);
  const rows = androidOwners(activityOutput, ['globalresumedactivity', 'resumedactivity', 'resumed', 'topresumedactivity', 'mresumedactivity'],
    { activity: true, topFocusedDisplayId });
  const activity = androidOwner(rows, 'GlobalResumedActivity') ?? androidOwner(rows, 'ResumedActivity')
    ?? androidOwner(rows, 'Resumed') ?? androidOwner(rows, 'topResumedActivity') ?? androidOwner(rows, 'mResumedActivity');
  return { mCurrentFocus: current, mFocusedApp: app, topResumedActivity: activity, topFocusedDisplayId, otherDisplay, hasWindowReadback };
}

function androidDialogOwner(focus) {
  if (focus.topFocusedDisplayId !== undefined && focus.topFocusedDisplayId !== 0) return null;
  // An actual focused window wins. If there is none, a system activity can
  // cover the app still named in mFocusedApp.
  const { mCurrentFocus: current, mFocusedApp: app, topResumedActivity: activity } = focus;
  const candidates = current ? [current] : [app, activity];
  return candidates.find(owner => owner?.user === 0 && owner.dialog) ?? null;
}

export function androidForeground(windowOutput, activityOutput, bundle) {
  return androidPackageForeground(androidFocusObservation(windowOutput, activityOutput), bundle);
}

function androidPackageForeground({ mCurrentFocus: current, mFocusedApp: app, topResumedActivity: activity, otherDisplay }, bundle) {
  if (otherDisplay) return UNKNOWN;
  const observed = current ?? app ?? activity;
  if (!observed) return UNKNOWN;
  if (observed.user !== null && observed.user !== 0) return false;
  if (!observed.packageName) return UNKNOWN;
  if (observed.packageName !== bundle) return false;
  if (activity?.user != null && activity.user !== 0) return false;
  // A stale activity behind a different focused window cannot authorize actions.
  if (activity?.ambiguous || activity?.packageName && activity.packageName !== bundle) return UNKNOWN;
  return true;
}

export function androidLaunchFocus(windowOutput, activityOutput, bundle) {
  const { mCurrentFocus: current, mFocusedApp: app, topResumedActivity: activity, otherDisplay, hasWindowReadback, ...display } =
    androidFocusObservation(windowOutput ?? '', activityOutput ?? '', true);
  const focus = { mCurrentFocus: current, mFocusedApp: app, topResumedActivity: activity, ...display };
  const dialog = androidDialogOwner(focus);
  const observed = current ?? app ?? activity;
  let foreground = UNKNOWN;
  // A real foreign/unknown window can cover a resumed target. Never promote a
  // lower field over it. A lower user-0 activity may lag the window during launch.
  if (dialog) foreground = false;
  else if (hasWindowReadback && !otherDisplay && observed) {
    if ([current, app, activity].some(owner => owner?.user != null && owner.user !== 0)) foreground = false;
    else if (observed.packageName) foreground = observed.packageName === bundle;
  }
  return { foreground, focus };
}

function androidRouteActivity({ mCurrentFocus: current, mFocusedApp: app, topResumedActivity: resumed }) {
  const activities = [(current ?? app)?.activity, resumed?.activity];
  // The URL targets the package, not the final activity class. Allow the app
  // to route internally, but don't count Android's starting window or a splash.
  if (current?.window?.starting || activities.some(name => /splash/i.test(name?.split('.').at(-1) ?? ''))) return null;
  return activities.some(Boolean) ? activities.join('/') : null;
}

export function diagnose(result) {
  const input = result.stdout.toString() + '\n' + result.stderr.toString();
  // CoreDevice can include a generic list of possible causes in a 10002
  // denial. The list itself proves neither signing failure nor missing trust.
  const signature = /invalid code signature|code signature is (?:not valid|invalid)|inadequate entitlements/i;
  const trust = /untrusted developer|not (?:been )?explicitly trusted|untrusted (?:provisioning )?profile/i;
  const genericDenial = /\b10002\b/.test(input) && signature.test(input) && trust.test(input);
  if (/Unable to Verify App|无法验证\s*App/i.test(input) || !genericDenial && trust.test(input)) return 'VERIFY_APP';
  if (/signature mismatch|INSTALL_FAILED_(?:UPDATE_INCOMPATIBLE|VERSION_DOWNGRADE)/i.test(input)
    || !genericDenial && signature.test(input)) return 'SIGNATURE_OR_VERSION';
  if (/INSTALL_FAILED_VERIFICATION_FAILURE|Play Protect|AirWatch|INSTALL_FAILED_USER_RESTRICTED/i.test(input)) return 'INSTALL_POLICY';
  if (/device (?:is )?locked|\bLocked\b|passcode required/i.test(input)) return 'LOCKED';
  if (/\b10002\b/.test(input)) {
    return /another (?:launch|operation|session)|concurrent (?:launch|operation)|already (?:launching|in progress)/i.test(input)
      ? 'HOST_CONTENTION' : 'COREDEVICE_10002';
  }
  if (/device (?:not found|is not available)|unsupported (?:device|platform)|iOS 17 or later/i.test(input)) return 'TOOL_UNAVAILABLE';
  if (/CoreDeviceError[^\n]*(?:7000|4000)|POSIX[^\n]*(?:code[=: ]+60|error 60)|connection (?:reset|closed|no longer valid)|device offline|broken pipe/i.test(input)) return 'TRANSPORT';
  return result.timedOut ? 'TIMEOUT' : 'COMMAND_FAILED';
}

export function requireResult(result, verb) {
  if (result.code !== 0 || result.timedOut) {
    const code = diagnose(result);
    const error = Error(`${verb} failed (${code}; exit ${result.code ?? 'unknown'})`);
    error.kind = code;
    error.details = result.failureDetails?.();
    throw error;
  }
  return result.stdout.toString().trim();
}

export function androidCommandRejected(result) {
  if (result.code !== 0 || result.timedOut) return true;
  const output = result.stdout.toString() + '\n' + result.stderr.toString();
  return /^[ \t]*(?:Error:|Error type \d+\b|Exception occurred\b)/mi.test(output)
    || /\b(?:SecurityException|Permission Denial)\b/i.test(output)
    || [...output.matchAll(/^[ \t]*Status:[ \t]*([^\r\n]*)/gmi)].some(([, status]) => status.trim().toLowerCase() !== 'ok');
}

function androidDumpRejected(result) {
  if (result.code !== 0 || result.timedOut) return true;
  // A dump is not am start output: embedded intents, window titles and ANR
  // history can contain error/status words without the dump itself failing.
  const failure = /^(?:Permission Denial:|(?:java\.lang\.)?SecurityException\b|Error:|Exception occurred\b|Can't find service:|DUMP TIMEOUT\b|Error dumping service\b)/i;
  return [result.stdout, result.stderr].some(output => failure.test(output.toString().trimStart()));
}

export function androidResolvedComponent(output, bundle) {
  const components = output.split(/\r?\n/).map(line => line.trim())
    .filter(line => /^[A-Za-z0-9_.]+\/[A-Za-z_.][A-Za-z0-9_.$]*$/.test(line));
  return components.length === 1 && components[0].startsWith(bundle + '/') ? components[0] : null;
}

const numeric = value => /^[0-9]+$/.test(String(value)) ? Number(value) : UNKNOWN;
const binary = value => value === '0' ? false : value === '1' ? true : UNKNOWN;

export function androidScreen(power, window, { keyguardDetails = false } = {}) {
  const wake = power.match(/^\s*mWakefulness\s*=\s*(Awake|Asleep|Dozing|Dreaming)\b/m)?.[1];
  const display = power.match(/^\s*Display Power:\s*state=(ON|OFF|DOZE|DOZE_SUSPEND|ON_SUSPEND)\s*$/m)?.[1];
  const off = display && display !== 'ON' || wake && !['Awake', 'Dreaming'].includes(wake);
  const screen = off ? 'off-or-dozing' : display === 'ON' || wake === 'Awake' ? 'on' : wake ? 'off-or-dozing' : UNKNOWN;
  const lines = window.split(/\r?\n/);
  const start = lines.findIndex(line => /^\s*KeyguardServiceDelegate:?\s*$/.test(line));
  const delegate = [];
  if (start >= 0) {
    const indent = lines[start].match(/^\s*/)[0].length;
    for (const line of lines.slice(start + 1)) {
      if (line.trim() && line.match(/^\s*/)[0].length <= indent) break;
      delegate.push(line);
    }
  }
  const flag = (text, names) => [...text.matchAll(new RegExp(`^\\s*(?:${names})\\s*=\\s*(true|false)\\s*$`, 'gm'))]
    .map(match => match[1] === 'true');
  const resolve = flags => flags.includes(true) ? true : flags.includes(false) ? false : UNKNOWN;
  const policy = delegate.join('\n');
  const locked = resolve([...flag(window, 'mShowingLockscreen|mKeyguardShowing|isStatusBarKeyguard'), ...flag(policy, 'showing')]);
  const secure = resolve([...flag(window, 'mKeyguardSecure'), ...flag(policy, 'secure')]);
  const currentUser = policy.match(/^\s*currentUser=(-?\d+)\s*$/m)?.[1];
  return { screen, locked, ...(keyguardDetails && { secure, ...(currentUser !== undefined && { keyguardUser: Number(currentUser) }) }) };
}

export function androidPackage(output) {
  const bundle = output.match(/^package: name='([^']+)'/m)?.[1];
  const code = output.match(/^package: .*\bversionCode='(\d+)'/m)?.[1];
  const version = output.match(/^package: .*\bversionName='([^']+)'/m)?.[1];
  const name = output.match(/^application-label:'(.+)'$/m)?.[1];
  if (!bundle || !code || !version || !name) throw Error('APK package ID, label or build could not be verified');
  return { bundle, name, version: version + '/' + code, code };
}

const plistInfo = String.raw`
import hashlib, json, pathlib, plistlib, re, shutil, subprocess, sys, tempfile, zipfile

p = pathlib.Path(sys.argv[1])
identity = len(sys.argv) > 2
with tempfile.TemporaryDirectory() as scratch:
    temp = pathlib.Path(scratch)
    if p.suffix == '.ipa':
        with zipfile.ZipFile(p) as z:
            names = z.namelist()
            if any(n.startswith('__MACOSX/') or '/._' in n for n in names):
                raise ValueError('IPA has AppleDouble entries')
            entries = [n for n in names if re.fullmatch(r'Payload/[^/]+[.]app/Info[.]plist', n)]
            if len(entries) != 1:
                raise ValueError('expected one application')
            data = plistlib.loads(z.read(entries[0]))
            executable = data['CFBundleExecutable']
            if not executable or pathlib.PurePosixPath(executable).name != executable or executable in ('.', '..'):
                raise ValueError('invalid executable name')
            signed = temp / 'app-executable'
            source = str(pathlib.PurePosixPath(entries[0]).parent / executable)
            with z.open(source) as binary, signed.open('xb') as destination:
                shutil.copyfileobj(binary, destination)
    else:
        data = plistlib.loads((p / 'Info.plist').read_bytes())
        signed = p
        subprocess.run(['codesign', '--verify', '--strict', '--deep', str(signed)], check=True,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    certificate = temp / 'certificate'
    subprocess.run(['codesign', '-d', '--extract-certificates=' + str(certificate), str(signed)], check=True,
                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    signer = hashlib.sha256((temp / 'certificate0').read_bytes()).hexdigest()
    extra = {}
    if identity:
        entitlements = plistlib.loads(subprocess.check_output(
            ['codesign', '-d', '--xml', '--entitlements', '-', str(signed)], stderr=subprocess.DEVNULL))
        extra = dict(team=entitlements['com.apple.developer.team-identifier'],
                     applicationId=entitlements['application-identifier'])
    print(json.dumps(dict(bundle=data['CFBundleIdentifier'], name=data.get('CFBundleDisplayName') or data['CFBundleName'],
                         version=str(data['CFBundleShortVersionString']) + '/' + str(data['CFBundleVersion']),
                         signers=[signer], **extra)))
`;

const artifactHash = String.raw`
import hashlib, json, pathlib, sys
p = pathlib.Path(sys.argv[1])
def file_hash(f):
    h = hashlib.sha256()
    with f.open('rb') as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b''):
            h.update(chunk)
    return h.hexdigest()
if p.is_symlink():
    raise ValueError('artifact root cannot be a symlink')
if p.is_file():
    print(file_hash(p))
else:
    rows = []
    for f in sorted(p.rglob('*')):
        name = f.relative_to(p).as_posix()
        if f.is_symlink():
            rows.append([name, 'link', str(f.readlink())])
        elif f.is_file():
            rows.append([name, 'file', file_hash(f)])
    print(hashlib.sha256(json.dumps(rows, ensure_ascii=True, separators=(',', ':')).encode()).hexdigest())
`;

// Only host-local scratch is used by native tools. Transfer the exact named
// image or parsed metadata to the controller over stdout.
const screenshotDvt = `
set -eu
d=$(mktemp -d)
trap 'rm -rf "$d"' EXIT
"$device_tool" developer dvt screenshot --udid "$1" "$d/screen.png" >&2
cat "$d/screen.png"
`;
const thermalTrace = `
set -eu
d=$(mktemp -d)
trap 'rm -rf "$d"' EXIT
xcrun xctrace record --template 'Activity Monitor' --device "$1" --all-processes --time-limit 10s --output "$d/thermal.trace" >&2
xcrun xctrace export --input "$d/thermal.trace" --xpath '/trace-toc/run/data/table[@schema="device-thermal-state-intervals"]'
`;
const inspectApk = `
sdk_tools() {
  for sdk in "\${ANDROID_SDK_ROOT:-}" "\${ANDROID_HOME:-}" "$HOME/.vesdk-dev/android-sdk" "$HOME/Library/Android/sdk"; do
    [ -n "$sdk" ] || continue
    for tools in "$sdk"/build-tools/*; do
      major=\${tools##*/}
      major=\${major%%.*}
      case "$major" in ''|*[!0-9]*) continue ;; esac
      if [ "$major" -ge 34 ] && [ -x "$tools/aapt2" ] && [ -x "$tools/apksigner" ]; then
        printf '%s\\n' "$tools"
        return
      fi
    done
  done
  return 1
}
jdk17() {
  for jdk in "\${RES_ANDROID_JAVA_HOME:-}" /opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home \
    /usr/local/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home \
    "$( /usr/libexec/java_home -v 17 2>/dev/null || true )"; do
    if [ -n "$jdk" ] && [ -x "$jdk/bin/java" ] && grep -Eq '^JAVA_VERSION="17([."]|$)' "$jdk/release"; then
      printf '%s\\n' "$jdk"
      return
    fi
  done
  return 1
}
mode=\${2:-strict}
tools=$(sdk_tools) || { [ "$mode" = installed ] && exit 0; exit 1; }
"$tools/aapt2" dump badging "$1" || [ "$mode" = installed ] || exit 1
JAVA_HOME=$(jdk17) || { [ "$mode" = installed ] && exit 0; exit 1; }
export JAVA_HOME
certs=$("$tools/apksigner" verify --print-certs "$1") || { [ "$mode" = installed ] && exit 0; exit 1; }
printf '%s\\n' "$certs" | awk '/^Signer #[0-9]+ certificate SHA-256 digest:/ { print }'
`;

function androidPackageDetails(output, bundle) {
  const lines = output.split(/\r?\n/);
  const begin = lines.findIndex(line => line.trim().startsWith('Package [' + bundle + '] ('));
  if (begin < 0) throw Error('package dump did not identify the installed package');
  const prefix = lines[begin].match(/^\s*/)[0].length;
  const end = lines.findIndex((line, index) => index > begin && line.trim() && line.match(/^\s*/)[0].length <= prefix);
  return lines.slice(begin + 1, end < 0 ? undefined : end).join('\n');
}

export function androidPackageDump(output, bundle) {
  const details = androidPackageDetails(output, bundle);
  const code = details.match(/^\s*versionCode=(\d+)(?:\s|$)/m)?.[1];
  const version = details.match(/^\s*versionName=(\S+)[ \t]*$/m)?.[1];
  const name = details.match(/^[ \t]*(?:nonLocalizedLabel|application-label|applicationLabel|label)=([^\r\n]+)$/m)?.[1].trim();
  if (!code || !version || version === 'null' || !name || /^(?:null|0x[0-9a-f]+)$/i.test(name)) {
    throw Error('package dump has no verifiable installed label and version');
  }
  return { bundle, name, version: version + '/' + code, code };
}

export function androidProcessIds(output, bundle) {
  const lines = output.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const header = /^PID[ \t]+(?:NAME|CMD|COMMAND|COMM)$/;
  if (!header.test(lines.shift() ?? '')) throw Error('unverified Android process inventory');
  const pids = new Map();
  for (const line of lines) {
    if (header.test(line)) continue;
    // NAME is the last column and can contain whitespace (e.g. kernel threads).
    const row = line.match(/^([1-9]\d*)[ \t]+(.+)$/);
    const pid = Number(row?.[1]);
    if (!row || !Number.isSafeInteger(pid) || pids.has(pid) && pids.get(pid) !== row[2]) {
      throw Error('unverified Android process inventory row');
    }
    pids.set(pid, row[2]);
  }
  return [...pids].filter(([, name]) => name === bundle || name.startsWith(bundle + ':') && name.length > bundle.length + 1)
    .map(([pid]) => pid);
}

export function platform(profile, target, invoke, cache) {
  const ios = profile.platform === 'ios';
  const legacy = profile.transport === 'dvt';
  const execute = async (exe, args, label, options) => requireResult(await invoke(exe, args, options), label);
  const adb = (args, options) => invoke('adb', ['-s', target, ...args], options);
  // adb shell joins argv into a remote shell command. Quote each argument.
  const shellResult = (args, options) => adb(['shell', args.map(shellQuote).join(' ')], options);
  const shell = async (args, label = 'adb shell', options) => requireResult(
    await shellResult(args, options), label);
  const devicectl = (args, options) => invoke('xcrun', ['devicectl', 'device', ...args], options);
  const coreInfo = async (kind, more = []) => {
    const output = requireResult(await devicectl(['info', kind, '--device', target,
      '--quiet', '--json-output', '-', ...more], { retry: true }), `CoreDevice ${kind}`);
    const result = JSON.parse(output).result;
    if (!result || typeof result !== 'object') throw Error(`missing CoreDevice ${kind} result`);
    return result;
  };
  const pmd = (args, options) => invoke('pymobiledevice3', [...args, '--udid', target], options);
  const dvt = (args, options) => pmd(['developer', 'dvt', ...args], options);

  async function installed(bundle, { fresh = false, allowMissingVersion = false } = {}) {
    if (fresh) cache?.drop(bundle);
    if (!ios) {
      const probe = async () => {
        const list = await shell(['pm', 'list', 'packages', '--user', '0', bundle], 'Android package inventory');
        if (!list.split(/\r?\n/).includes('package:' + bundle)) return null;
        const found = await shell(['pm', 'path', '--user', '0', bundle], 'Android APK path');
        const paths = found.split(/\r?\n/).map(line => line.match(/^package:(\/[^\r\n]+[.]apk)$/)?.[1]);
        const base = paths.filter(file => file?.endsWith('/base.apk'));
        if (base.length !== 1 || paths.some(file => !file)) throw Error('installed base APK path could not be verified');
        let details;
        if (cache && !fresh) {
          try {
            details = androidPackageDetails(await shell(['dumpsys', 'package', bundle], 'Android package generation'), bundle);
          } catch (error) {
            if (error.kind && error.kind !== 'COMMAND_FAILED') throw error;
          }
        }
        const code = details?.match(/^\s*versionCode=(\d+)(?:[ \t]|$)/m)?.[1];
        const updated = details?.match(/^\s*lastUpdateTime=(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(?:\.\d+)?)[ \t]*$/m)?.[1];
        const fingerprint = code && updated && createHash('sha256')
          .update(JSON.stringify([code, updated, paths.sort()])).digest('hex');
        return { base: base[0], code, fingerprint, split: paths.length > 1 };
      };
      const observed = await probe();
      if (!observed) { cache?.drop(bundle); return null; }
      const cached = observed.fingerprint && cache?.get(bundle, observed.fingerprint);
      if (cached) return cached;
      cache?.drop(bundle);
      let output = '';
      let metadata;
      try {
        output = await execute('sh', ['-c', `
set -e
d=$(mktemp -d)
trap 'rm -rf "$d"' EXIT
"$device_tool" -s "$1" pull "$2" "$d/base.apk" >&2
set -- "$d/base.apk" installed
shasum -a 256 "$1" | awk '{print "base-apk-sha256: " $1}'
` + inspectApk, 'inspect-installed', target, observed.base], 'installed APK metadata', { timeout: 90_000, retry: true, deviceTool: 'adb' });
        try { metadata = androidPackage(output); } catch { /* Try the package manager's metadata. */ }
      } catch (error) {
        if (error.kind !== 'COMMAND_FAILED') throw error;
      }
      if (!metadata) {
        for (const args of [['cmd', 'package', 'dump', bundle], ['dumpsys', 'package', bundle]]) {
          try {
            metadata = androidPackageDump(await shell(args, 'Android package metadata'), bundle);
            break;
          } catch (error) {
            if (error.kind && error.kind !== 'COMMAND_FAILED') throw error;
          }
        }
        if (!metadata) throw Error('installed package label and version could not be verified');
      }
      if (metadata.bundle !== bundle) throw Error('installed APK identity mismatch');
      const app = { ...metadata, ...apkProvenance(output), split: observed.split };
      if (observed.fingerprint) {
        if (app.code !== observed.code || (await probe())?.fingerprint !== observed.fingerprint) {
          throw Error('installed package changed during verification');
        }
        if (app.sha256 && app.signers.length) cache.put(bundle, observed.fingerprint, app);
      }
      return app;
    }
    // The iOS inventory already contains the full identity; always read it live.
    if (legacy) {
      const output = requireResult(await pmd(['apps', 'list', '--type', 'User'], { retry: true }), 'iOS app inventory');
      const apps = JSON.parse(output);
      if (!apps || typeof apps !== 'object' || Array.isArray(apps)) throw Error('unknown DVT app inventory shape');
      const app = apps[bundle];
      if (app?.CFBundleIdentifier && app.CFBundleIdentifier !== bundle) throw Error('installed app identity mismatch');
      return app ? appMetadata(bundle, app.CFBundleDisplayName || app.CFBundleName,
        app.CFBundleShortVersionString, app.CFBundleVersion, app.Path, allowMissingVersion) : null;
    }
    const { apps } = await coreInfo('apps', ['--filter', `bundleIdentifier == "${bundle}"`]);
    if (!Array.isArray(apps)) throw Error('unknown CoreDevice app inventory shape');
    const matches = apps.filter(app => app.bundleIdentifier === bundle);
    if (matches.length > 1) throw Error('ambiguous installed app');
    const app = matches[0];
    return app ? appMetadata(bundle, app.name, app.version, app.bundleVersion, app.url, allowMissingVersion) : null;
  }

  async function pids(bundle, app, includeServices = false) {
    if (!ios) {
      if (includeServices) {
        const output = await shell(['ps', '-A', '-o', 'PID,NAME'], 'Android app process inventory');
        return androidProcessIds(output, bundle);
      }
      const result = await adb(['shell', ['pidof', bundle].map(shellQuote).join(' ')]);
      if (result.code === 1 && !result.timedOut && !result.stdout.length && !result.stderr.length) return [];
      const output = requireResult(result, 'Android PID readback');
      if (!/^\d+(?:\s+\d+)*$/.test(output)) throw Error('unverified Android PID output');
      return output.split(/\s+/).map(Number);
    }
    if (legacy) {
      const text = requireResult(await dvt(['process-id-for-bundle-id', bundle], { retry: true }), 'DVT PID readback');
      if (!/^\d+$/.test(text)) throw Error('unverified DVT PID output');
      return Number(text) ? [Number(text)] : [];
    }
    if (!app?.url) throw Error('installed CoreDevice app URL missing');
    const { runningProcesses } = await coreInfo('processes');
    if (!Array.isArray(runningProcesses)) throw Error('unknown CoreDevice process inventory shape');
    const normalize = value => decodeURI(value.replace(/^file:\/\//, '').replace(/^\/private\/var\//, '/var/')).replace(/\/$/, '');
    const prefix = normalize(app.url) + '/';
    return runningProcesses.filter(row => typeof row.executable === 'string' && normalize(row.executable).startsWith(prefix))
      .map(row => {
        if (!Number.isInteger(row.processIdentifier) || row.processIdentifier < 1) throw Error('unverified CoreDevice PID');
        return row.processIdentifier;
      });
  }

  async function iosUrlSchemes(bundle) {
    const output = requireResult(await pmd(['apps', 'query', bundle], { retry: true }), 'iOS URL scheme inventory');
    const app = JSON.parse(output)?.[bundle];
    if (app?.CFBundleIdentifier !== bundle || !Array.isArray(app.CFBundleURLTypes)) return [];
    return app.CFBundleURLTypes.flatMap(type => Array.isArray(type?.CFBundleURLSchemes)
      ? type.CFBundleURLSchemes.map(normalizeUrlScheme).filter(Boolean) : []);
  }

  async function screen(options) {
    if (!ios) return androidScreen(await shell(['dumpsys', 'power'], 'Android power state', { timeout: 2500 }),
      await shell(['dumpsys', 'window', 'policy'], 'Android keyguard state', { timeout: 2500 }), options);
    try {
      const readback = await coreInfo('lockState');
      return { locked: typeof readback.passcodeRequired === 'boolean' ? readback.passcodeRequired : UNKNOWN,
        unlockedSinceBoot: readback.unlockedSinceBoot ?? UNKNOWN, screen: UNKNOWN };
    } catch (error) {
      if (!legacy || !['TOOL_UNAVAILABLE', 'COMMAND_FAILED'].includes(error.kind)) throw error;
      return { locked: UNKNOWN, screen: UNKNOWN };
    }
  }

  async function volume(set) {
    const get = async () => {
      const output = await shell(['cmd', 'media_session', 'volume', '--stream', '3', '--get'], 'Android media volume');
      const match = output.match(/volume is (\d+) in range \[(\d+)\.\.(\d+)\]/i);
      if (!match) return { value: UNKNOWN };
      return { value: Number(match[1]), min: Number(match[2]), max: Number(match[3]), source: 'active media route' };
    };
    const current = await get();
    if (set === undefined) return current;
    if (!Number.isInteger(set) || current.value === UNKNOWN || set < current.min || set > current.max) throw Error('volume outside the observed media range');
    if (set !== current.value) await shell(['cmd', 'media_session', 'volume', '--stream', '3', '--set', String(set)],
      'set Android media volume', { operation: true });
    const actual = await get();
    if (actual.value !== set) throw Error('Android media volume readback mismatch');
    return actual;
  }

  async function thermal() {
    if (!ios) {
      const text = await shell(['dumpsys', 'battery'], 'battery temperature');
      const decic = numeric(text.match(/^\s*temperature:\s*(\d+)\s*$/m)?.[1]);
      return { batteryDecic: decic, ready: decic === UNKNOWN ? UNKNOWN : decic <= profile.thermal.batteryDecicAtMost };
    }
    const xml = await execute('sh', ['-c', thermalTrace, 'thermal', target], 'xctrace thermal', { timeout: 45_000 });
    const matches = [...xml.matchAll(/(?:fmt="|>)(Nominal|Fair|Serious|Critical)(?:"|<)/gi)];
    const severity = ['nominal', 'fair', 'serious', 'critical'];
    const state = matches.length ? Math.max(...matches.map(row => severity.indexOf(row[1].toLowerCase()))) : UNKNOWN;
    return { state, ready: state === UNKNOWN ? UNKNOWN : state < profile.thermal.stateBelow, source: 'xctrace thermal intervals' };
  }

  function androidUiDump(bundle, timeout, mode = 'debug-dialog', selection = null) {
    const parser = fs.readFileSync(new URL('./device-debug-dialog.py', import.meta.url), 'utf8');
    // Use a PTY for /dev/tty; do not leave a raw UI dump on the device or host.
    return invoke('sh', ['-c', `
set -e
xml=$("$device_tool" -s "$1" shell -tt 'uiautomator dump /dev/tty') || exit 43
printf '%s' "$xml" | python3 -B -c "$3" "$2" "$4" "$5"
`, mode, target, bundle, parser, mode, JSON.stringify(selection)], { timeout, deviceTool: 'adb' });
  }

  return {
    ios, legacy, shell, shellResult, adb, devicectl, dvt, installed, pids, iosUrlSchemes, screen, volume, thermal,
    launchForeground: async (bundle, { wait = true, openUrl = false } = {}) => {
      const deadline = performance.now() + (wait ? (openUrl ? 20_000 : 8000) : 5000);
      let attempts = 0, observed, previousActivity, lastCompleteFocus;
      do {
        const foregroundReadback = {};
        const read = async (key, ...args) => {
          try {
            const timeout = Math.min(2500, Math.floor(deadline - performance.now()));
            if (timeout <= 0) return;
            const result = await shellResult(['dumpsys', ...args], { timeout });
            if (!androidDumpRejected(result)) return result.stdout.toString();
            foregroundReadback[key] = { status: diagnose(result), exitCode: result.code,
              ...(result.timedOut && { timedOut: true }) };
          } catch (error) {
            if (/^(?:LEASE|CANCELLED)/.test(error.kind ?? '')) throw error;
            foregroundReadback[key] = { status: error.kind ?? 'FAILED' };
          }
        };
        const window = await androidDisplayFocus(await read('window', 'window'), () => read('windowDisplays', 'window', 'displays'));
        const activities = await read('activity', 'activity', 'activities');
        let sample = androidLaunchFocus(window, activities, bundle);
        // A partial final poll must not erase an observed different Android user.
        if (activities === undefined && sample.foreground === true && observed?.focus.topResumedActivity?.user > 0) {
          sample = { foreground: false, focus: observed.focus };
        }
        const complete = !!window && activities !== undefined;
        if (openUrl) {
          if (complete) lastCompleteFocus = sample.focus;
          if (sample.foreground === true) {
            // Unlike a launcher start, a deep link must not use an owned window
            // to override a foreign resumed activity or an incomplete readback.
            sample.foreground = complete ? androidPackageForeground(sample.focus, bundle) : UNKNOWN;
          }
          if (wait) {
            const activity = sample.foreground === true ? androidRouteActivity(sample.focus) : null;
            if (sample.foreground === true && (!activity || activity !== previousActivity)) sample.foreground = UNKNOWN;
            previousActivity = activity;
          }
        }
        observed = { ...sample, attempts: ++attempts,
          // A deadline may cut the final poll short. Keep the earlier complete
          // sample as evidence only, never as a substitute for live ownership.
          ...(openUrl && !complete && lastCompleteFocus && { lastCompleteFocus }),
          ...(Object.keys(foregroundReadback).length && { foregroundReadback }) };
        if (!wait || observed.foreground === true || androidDialogOwner(observed.focus) || performance.now() + 500 >= deadline) break;
        await delay(500);
      } while (performance.now() < deadline);
      return observed;
    },
    foreground: async (bundle, { expected = true, wait = true } = {}) => {
      const deadline = wait ? performance.now() + 10_000 : Infinity;
      const read = (args, label) => shell(['dumpsys', ...args], label, { timeout: 2500 });
      let observed = UNKNOWN;
      do {
        const window = await read(['window'], 'Android focused window');
        const activity = await read(['activity', 'activities'], 'Android foreground readback');
        observed = androidForeground(window, activity, bundle);
        if (!wait || observed === expected || performance.now() + 500 >= deadline) break;
        await delay(500);
      } while (performance.now() < deadline);
      return observed;
    },
    focus: async () => {
      const output = await shell(['dumpsys', 'window'], 'Android focused window');
      return androidWindowFocus(output);
    },
    systemDialog: async focus => {
      const known = androidDialogOwner(focus);
      const current = known ?? focus.mCurrentFocus;
      if ((focus.topFocusedDisplayId !== undefined && focus.topFocusedDisplayId !== 0) || current?.user !== 0
        || (!known && !androidSystemOwners.has(current.packageName))) return null;
      const { packageName, activity, window } = current;
      const dialog = { marker: known?.dialog, packageName, activity, window };
      if (known && (known.dialog !== 'RUNTIME_PERMISSION' || !window?.id)) return dialog;
      const sameWindow = async () => {
        const read = async (...args) => {
          const result = await shellResult(['dumpsys', 'window', ...args], { timeout: 2500 });
          if (!androidDumpRejected(result)) return result.stdout.toString();
        };
        const fresh = androidWindowFocus(await androidDisplayFocus(await read(), () => read('displays')), true);
        return !fresh.otherDisplay && fresh.current?.user === 0 && fresh.current.packageName === packageName
          && fresh.current.window?.id === window?.id && fresh.current.activity === activity;
      };
      try {
        if (!window?.id || !await sameWindow()) return known ? dialog : null;
        const result = await androidUiDump(packageName, 3500, known ? 'runtime-permission' : 'post-install');
        if (result.code !== 0 || result.timedOut) return known ? dialog : null;
        const text = result.stdout.toString().trim();
        if (!text || !await sameWindow()) return known ? dialog : null;
        if (known) return { ...dialog, text: JSON.parse(text) };
        return ['PLAY_PROTECT', 'APP_UPDATED'].includes(text) ? { ...dialog, marker: text } : null;
      } catch (error) {
        if (!known || /^(?:LEASE|CANCELLED)/.test(error.kind ?? '')) throw error;
        return dialog;
      }
    },
    uiPoint: async (bundle, window, point) => {
      const result = await shellResult(['dumpsys', 'window'], { timeout: 2500 });
      return androidDumpRejected(result) ? 'UI_WINDOW_UNVERIFIED' : androidUiPoint(result.stdout.toString(), bundle, window, point);
    },
    approvedUi: async (bundle, mode, selection) => {
      const result = await androidUiDump(bundle, 8000, mode, selection);
      if (result.code === 0 && !result.timedOut) return JSON.parse(result.stdout);
      // Never include native output from an unsuccessful hierarchy dump.
      const error = Error('Android UIAutomator dump unavailable');
      error.kind = 'UI_DUMP_UNAVAILABLE';
      throw error;
    },
    debugDialog: async bundle => {
      for (let attempt = 1; attempt <= 3; attempt++) {
        const result = await androidUiDump(bundle, 8000);
        if (result.code === 0 && !result.timedOut) return { ...JSON.parse(result.stdout), attempts: attempt };
        if ((!result.timedOut && ![42, 43].includes(result.code))
          || ['TOOL_UNAVAILABLE', 'TRANSPORT'].includes(diagnose(result))) {
          requireResult(result, 'Android UIAutomator debug-dialog dump');
        }
        if (attempt < 3) await delay(250 * attempt);
      }
      const error = Error('Android UIAutomator did not return a valid debug-dialog hierarchy after 3 attempts');
      error.kind = 'DEBUG_DIALOG_DUMP_UNAVAILABLE';
      error.details = { attempts: 3 };
      throw error;
    },
    connected: async () => ios
      ? execute('ideviceinfo', ['-u', target, '-k', 'ProductVersion'], 'USB device OS', { retry: true })
      : execute('adb', ['-s', target, 'get-state'], 'Android USB state', { retry: true }),
    signingIdentity: async app => {
      const result = await pmd(['apps', 'query', app.bundle], { retry: true });
      const row = JSON.parse(requireResult(result, 'installed app signing identity'))[app.bundle];
      if (!row || row.CFBundleIdentifier !== app.bundle
        || String(row.CFBundleVersion) !== app.version.split('/').at(-1)) {
        throw Error('installed signing identity does not match the observed app');
      }
      return {
        team: row.Entitlements?.['com.apple.developer.team-identifier'] ?? row.TeamIdentifier,
        applicationId: row.Entitlements?.['application-identifier'] ?? row.ApplicationIdentifier,
      };
    },
    artifact: async (file, identity = false) => ios
      ? JSON.parse(await execute('python3', ['-B', '-c', plistInfo, file, ...(identity ? ['identity'] : [])], 'iOS package metadata'))
      : apkMetadata(await execute('sh', ['-c', inspectApk, 'inspect-apk', file], 'APK metadata', { timeout: 90_000 })),
    hash: file => execute('python3', ['-B', '-c', artifactHash, file], 'artifact SHA-256', { timeout: 90_000 }),
    screenshot: (operation = true, options) => ios ? invoke('sh', ['-c', screenshotDvt, 'screenshot', target], { retry: true, operation, deviceTool: 'pymobiledevice3' })
      : adb(['exec-out', 'screencap', '-p'], { retry: true, operation, ...options }),
    iosLog: (name, options) => pmd(['syslog', 'live', '--process-name', name], options),
    settings: async () => {
      const safely = async (probe) => {
        try { return await probe(); }
        catch (error) {
          if (/^LEASE|^CANCELLED/.test(error.kind ?? '')) throw error;
          return UNKNOWN;
        }
      };
      const read = name => shell(['settings', 'get', 'global', name]);
      return {
        airplane: await safely(async () => binary(await read('airplane_mode_on'))),
        wifi: await safely(async () => {
          const value = await read('wifi_on');
          return value === '2' ? true : value === '3' ? false : binary(value);
        }),
        bluetooth: await safely(async () => binary(await read('bluetooth_on'))),
        volume: await safely(async () => (await volume()).value),
        screen: await safely(async () => (await screen()).screen),
      };
    },
    set: async (field, value) => {
      if (field === 'volume') return volume(value);
      const commands = {
        airplane: ['cmd', 'connectivity', 'airplane-mode'],
        wifi: ['svc', 'wifi'],
        bluetooth: ['svc', 'bluetooth'],
      };
      return shell([...commands[field], value ? 'enable' : 'disable'], `set Android ${field}`, { operation: true });
    },
  };
}

function appMetadata(bundle, name, short, build, url, allowMissingVersion) {
  const missing = value => value == null || value === '' || value === '-';
  const incomplete = missing(short) || missing(build);
  if (!name || incomplete && !allowMissingVersion) throw Error('installed app metadata incomplete');
  return { bundle, name, version: (missing(short) ? '-' : String(short)) + '/' + (missing(build) ? '-' : String(build)),
    url, ...(incomplete && { incomplete: true }) };
}

function apkProvenance(output) {
  return {
    signers: [...output.matchAll(/^Signer #\d+ certificate SHA-256 digest:\s*([0-9a-f]{64})/gim)]
      .map(row => row[1].toLowerCase()).sort(),
    sha256: output.match(/^base-apk-sha256: ([a-f0-9]{64})$/m)?.[1],
  };
}

function apkMetadata(output) {
  const provenance = apkProvenance(output);
  if (!provenance.signers.length) throw Error('APK signer fingerprint missing');
  return { ...androidPackage(output), ...provenance };
}
