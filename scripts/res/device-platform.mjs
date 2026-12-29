import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import { androidRecordingScript } from './device-screenrecord.mjs';
import { recordingDevicePath } from './device-recording-recovery.mjs';
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { normalizeUrlScheme } from './device-url.mjs';

import { deviceStorage } from './device-storage.mjs';
import { insertUnicode } from './device-unicode.mjs';

export const UNKNOWN = 'UNVERIFIED';
export const fields = ['airplane', 'wifi', 'bluetooth', 'cellular', 'volume', 'screen'];
export const shellQuote = value => "'" + String(value).replaceAll("'", "'\\''") + "'";
const androidPackageName = owner => owner?.match(/^(android|systemui|[A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)+)(?::[A-Za-z0-9_.$-]+)?$/)?.[1];
const androidDisplayHeader = /^Display(?:\s*:\s*mDisplayId\s*[:=]\s*|\s+#?)(\d+)\b/;
const androidWindowRow = /^[ \t]*Window[ \t]+#[ \t]*(\d+)\b/;
const androidWindowRowId = row => row.match(/^[^{]*\bWindow\{([a-f0-9]+)\s+u\d+\b[^}\r\n]*\}/i)?.[1];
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
    const header = line.match(androidDisplayHeader);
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

const androidWindowPackage = line =>
  line.match(/^[ \t]*mOwnerUid=\d+\b[^\r\n]*?\bpackage=([A-Za-z0-9_.]+)(?=\s|$)/)?.[1];

function androidWindowPackages(output) {
  const packages = new Map();
  let id;
  for (const line of output.split(/\r?\n/)) {
    if (/^[ \t]*Window[ \t]+#/.test(line)) id = androidWindowRowId(line);
    else if (/^\s*WINDOW MANAGER\b/.test(line)) id = undefined;
    if (!id) continue;
    const pkg = androidWindowPackage(line);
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

const windowRect = (value, allowEmpty = false) => {
  const text = value?.trimStart() ?? '';
  const match = /^\[\s*(-?\d+)\s*,\s*(-?\d+)\s*\]\s*\[\s*(-?\d+)\s*,\s*(-?\d+)\s*\](?=$|[\s,}])/.exec(text)
    ?? /^Rect\(\s*(-?\d+)\s*,\s*(-?\d+)\s*-\s*(-?\d+)\s*,\s*(-?\d+)\s*\)(?=$|[\s,}])/.exec(text);
  if (!match) return null;
  const rect = match.slice(1).map(Number);
  const [left, top, right, bottom] = rect;
  const valid = rect.every(Number.isSafeInteger) && (allowEmpty
    ? left <= right && top <= bottom : left < right && top < bottom);
  return valid ? rect : null;
};
const rectContains = ([left, top, right, bottom], [x, y]) => left <= x && x < right && top <= y && y < bottom;

const windowFrame = (line, allowEmpty = false) =>
  windowRect(line.match(/(?:^|[ \t{])(?:frame|mFrame)[ \t]*[:=][ \t]*(.*)/)?.[1], allowEmpty);
const windowSections = output => androidLiveWindowDump(output).split(/^(?=[ \t]*WINDOW MANAGER )/m);
const displaySections = sections => sections.filter(section => /^[ \t]*WINDOW MANAGER DISPLAY (?:CONTENTS|INSETS)\b/.test(section));
const windowsSections = sections => sections.filter(section => /^[ \t]*WINDOW MANAGER WINDOWS\b/.test(section));
const indent = line => line.length - line.trimStart().length;
const insetTypes = new Map([
  ['statusBar', 'statusBars'], ['ITYPE_STATUS_BAR', 'statusBars'], ['statusBars', 'statusBars'],
  ['navigationBar', 'navigationBars'], ['ITYPE_NAVIGATION_BAR', 'navigationBars'], ['navigationBars', 'navigationBars'],
  ['ime', 'ime'], ['ITYPE_IME', 'ime'], ['displayCutout', 'displayCutout'], ['ITYPE_DISPLAY_CUTOUT', 'displayCutout'],
  ['captionBar', 'captionBar'], ['mandatorySystemGestures', 'mandatorySystemGestures'],
]);
const windowTypes = new Set(['BASE_APPLICATION', 'APPLICATION', 'APPLICATION_STARTING', 'APPLICATION_PANEL',
  'APPLICATION_OVERLAY', 'STATUS_BAR', 'NAVIGATION_BAR', 'NOTIFICATION_SHADE', 'INPUT_METHOD', 'INPUT_METHOD_DIALOG',
  'SYSTEM_ALERT', 'SYSTEM_DIALOG', 'SYSTEM_OVERLAY', 'SECURE_SYSTEM_OVERLAY', 'WALLPAPER', 'TOAST',
  'POINTER', 'MAGNIFICATION_OVERLAY', 'ACCESSIBILITY_OVERLAY', 'DISPLAY_OVERLAY', 'INPUT_CONSUMER',
  'ACCESSIBILITY_MAGNIFICATION_OVERLAY', 'STATUS_BAR_ADDITIONAL', 'STATUS_BAR_SUB_PANEL', 'NAVIGATION_BAR_PANEL',
  'SYSTEM_ERROR', 'KEYGUARD_DIALOG', 'VOLUME_OVERLAY', 'DOCK_DIVIDER', 'VOICE_INTERACTION', 'PRESENTATION']);
const windowFlag = (attributes, name, flag) => new RegExp(`(?:^|[ \t])${name}=(.*?)(?=[ \t]+[a-zA-Z][a-zA-Z0-9]*=|[}]|$)`)
  .exec(attributes)?.[1].split(/[^A-Z0-9_]+/).includes(flag) ?? false;

function androidDisplayGeometry(sections) {
  const displays = [];
  for (const section of displaySections(sections)) {
    let display;
    for (const line of section.split(/\r?\n/)) {
      const header = line.trim().match(androidDisplayHeader);
      if (header) {
        display = { id: Number(header[1]), indent: indent(line), states: [] };
        displays.push(display);
      }
      if (!display) continue;
      if (indent(line) <= display.indent + 2 && /^[ \t]*(?:mInsetsState[ \t]*[:=][ \t]*)?InsetsState\b/.test(line)) {
        display.states.push({ indent: indent(line), lines: [line] });
      } else {
        const state = display.states.at(-1);
        if (state && !state.closed && line.trim() && indent(line) > state.indent) state.lines.push(line);
        else if (state && line.trim()) state.closed = true;
      }
    }
  }
  return displays.map(({ id, states }) => {
    // The state owned by DisplayContent is shallower than provider and window dumps.
    const depth = Math.min(...states.map(state => state.indent));
    const candidates = states.filter(state => state.indent === depth);
    const lines = candidates.length === 1 ? candidates[0].lines : [];
    const frameLine = /^[ \t]*(?:mDisplayFrame|displayFrame)[ \t]*[:=][ \t]*(.*)/;
    const frame = windowRect(lines.find(line => frameLine.test(line))?.match(frameLine)?.[1]
      ?? lines[0]?.match(/\b(?:mDisplayFrame|displayFrame)[ \t]*[:=][ \t]*(.*)/)?.[1]);
    const sources = lines.filter(line => /^[ \t]*InsetsSource(?=[ \t{])/.test(line)).map(line => {
      const type = line.match(/\b(?:type|mType)[ \t]*[:=][ \t]*(\w+)/)?.[1];
      return { type: insetTypes.get(type) ?? (type ? 'other' : null), frame: windowFrame(line, true),
        visible: line.match(/\b(?:visible|mVisible)[ \t]*[:=][ \t]*(true|false)\b/)?.[1] ?? null };
    });
    return { id, stateCount: candidates.length, frame, sources };
  });
}

function androidWindowGeometry(section) {
  const rows = [];
  let row;
  for (const line of section.split(/\r?\n/)) {
    // Keep unrecognized headers in the sequence so a covering window cannot disappear.
    if (/^[ \t]*Window[ \t]+#/.test(line)) {
      const order = line.match(androidWindowRow)?.[1];
      const title = line.match(/\bWindow\{[a-f0-9]+\s+u\d+\s+(PointerLocation|StatusBar|NotificationShade|NavigationBar\d*|ScreenDecorOverlay(?:Top|Bottom)?|ScreenDecorHwcOverlay|ShellDropTarget|VolumeDialog|TaskbarOverlay|GlobalActions|Toast)(?: - display \d+)?\}/i)?.[1];
      row = { order: order === undefined ? null : Number(order), id: androidWindowRowId(line),
        package: null, type: null, display: null, frame: null, visible: null, onScreen: null, hasSurface: null,
        ...(title && { systemTitle: title }) };
      rows.push(row);
      continue;
    }
    if (!row || !line.trim()) continue;
    if (/^[ \t]*(?:Hiding System Alert Windows:|Windows |Clients waiting |mGlobalConfiguration=|mTopFocusedDisplayId[ \t]*[:=])/.test(line)) break;
    const display = line.match(/^[ \t]*(?:mDisplayId|displayId)[ \t]*[:=][ \t]*(-?\d+)\b/)?.[1];
    if (display !== undefined) row.display = Number(display);
    const pkg = androidWindowPackage(line);
    if (androidPackageName(pkg)) {
      row.package = pkg;
      row.ownerUid = Number(line.match(/^\s*mOwnerUid=(\d+)\b/)?.[1]);
    }
    if (/^[ \t]*(?:mAttrs[ \t]*[:=]|ty=|type=)/.test(line)) {
      const type = line.match(/\b(?:ty|type)[ \t]*[:=][ \t]*(\w+)\b/)?.[1];
      row.type = /^\d{1,5}$/.test(type ?? '') || windowTypes.has(type) ? type : null;
    }
    if (/^[ \t]*(?:mAttrs[ \t]*[:=]|(?:fl|pfl)=)/.test(line)) {
      if (/(?:^|\s)fl=/.test(line.trimStart())) {
        row.notTouchable = windowFlag(line, 'fl', 'NOT_TOUCHABLE');
        row.notFocusable = windowFlag(line, 'fl', 'NOT_FOCUSABLE');
      }
      if (/(?:^|\s)pfl=/.test(line.trimStart())) row.trustedOverlay = windowFlag(line, 'pfl', 'TRUSTED_OVERLAY');
    }
    if (/^[ \t]*(?:(?:Frames|mWindowFrames)[ \t]*:|(?:frame|mFrame)[ \t]*[:=])/.test(line)) {
      row.frame = windowFrame(line);
    }
    if (/^[ \t]*(?:mDisplayId|displayId|isVisible|isOnScreen|mHasSurface)[ \t]*[:=]/.test(line)) {
      for (const [field, name] of [['isVisible', 'visible'], ['isOnScreen', 'onScreen'], ['mHasSurface', 'hasSurface']]) {
        const value = line.match(new RegExp('\\b' + field + '[ \\t]*[:=][ \\t]*(true|false)\\b'))?.[1];
        if (value !== undefined) row[name] = value === 'true';
      }
    }
  }
  return rows;
}

// All persisted values come from parsed fields. Omit raw lines, titles,
// component names, window IDs, inset IDs, and native stderr.
const safeWindowRows = (rows, windowId) =>
  rows.map(({ id, ...row }) => ({ ...row, recognized: !!id, target: id === windowId }));

// AOSP's full-display hardware display decoration draws the cutout/rounding,
// but input bypasses its trusted, explicitly non-touchable window. Require the
// exact role and all flags; do not waive checks for other SystemUI layers.
const passiveHardwareDecoration = row => row.systemTitle === 'ScreenDecorHwcOverlay'
  && row.package === 'com.android.systemui' && row.type === 'NAVIGATION_BAR_PANEL'
  && row.notTouchable === true && row.notFocusable === true && row.trustedOverlay === true;

const rectOverlap = (a, b) => a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3];
const visibleWindow = row => row.visible || row.onScreen || row.hasSurface
  || row.hasSurface !== false && row.onScreen !== false;
const systemEdgeBar = (row, display) => ['android', 'systemui', 'com.android.systemui'].includes(row.package)
  && (['STATUS_BAR', 'NAVIGATION_BAR', '2000', '2019'].includes(row.type)
    || row.type === 'NAVIGATION_BAR_PANEL' && /^ScreenDecorOverlay(?:Top|Bottom)?$/.test(row.systemTitle ?? '')) && row.frame
  && (row.frame[0] <= display[0] && row.frame[2] >= display[2]
    && (row.frame[1] <= display[1] || row.frame[3] >= display[3])
    || row.frame[1] <= display[1] && row.frame[3] >= display[3]
    && (row.frame[0] <= display[0] || row.frame[2] >= display[2]));
function clipEdgeBar(rect, bar, display) {
  if (bar[0] <= display[0] && bar[2] >= display[2]) {
    if (bar[1] <= display[1]) rect[1] = Math.max(rect[1], bar[3]);
    if (bar[3] >= display[3]) rect[3] = Math.min(rect[3], bar[1]);
  } else {
    if (bar[0] <= display[0]) rect[0] = Math.max(rect[0], bar[2]);
    if (bar[2] >= display[2]) rect[2] = Math.min(rect[2], bar[0]);
  }
}

// AOSP lists windows top first. An input requires both display insets and an
// unbroken window order through the focused app on that display.
function androidUiPoint(output, bundle, windowId, point, displaysOutput = output, bounds) {
  const sections = windowSections(output);
  const displayed = windowSections(displaysOutput);
  const windows = windowsSections(sections);
  const displays = androidDisplayGeometry(displayed);
  const rows = windows.length === 1 ? androidWindowGeometry(windows[0]) : [];
  const { current, otherDisplay, topFocusedDisplayId } = androidWindowFocus(displaysOutput === output ? output : displaysOutput + '\n' + output, true);
  const evidence = { displaySections: displaySections(displayed).length, windowSections: windows.length,
    displays, windows: safeWindowRows(rows, windowId) };
  const unknown = reason => ({ code: 'UI_WINDOW_UNVERIFIED', reason, evidence });
  const occluded = (reason, row) => ({ code: 'UI_TARGET_OCCLUDED', reason, evidence,
    ...(row && { coveringWindow: safeWindowRows([row], windowId)[0] }) });
  const wrongFocus = owner => owner && (owner.window?.id !== windowId || owner.user !== 0 || owner.packageName !== bundle);
  const windowsFocus = displaysOutput === output ? null : androidWindowFocus(output, true);
  if (otherDisplay || wrongFocus(current) || windowsFocus?.otherDisplay || wrongFocus(windowsFocus?.current)) {
    return { code: 'FOREGROUND_MISMATCH' };
  }
  if (!evidence.displaySections || windows.length !== 1) return unknown('no-window-manager-section');
  const defaultDisplays = displays.filter(display => display.id === 0);
  if (!defaultDisplays.length) return unknown('no-default-display');
  const insetDisplays = defaultDisplays.filter(display => display.stateCount > 0);
  if (insetDisplays.length !== 1 || insetDisplays[0].stateCount !== 1) return unknown('no-insets');
  const { frame: displayFrame, sources } = insetDisplays[0];
  if (!displayFrame) return unknown('no-display-frame');
  if (!current) return unknown('focus-unverified');
  if (topFocusedDisplayId === undefined && displays.some(item => item.id !== 0)) return unknown('focused-display-unverified');
  const appIndex = rows.findIndex(row => row.id === windowId);
  if (appIndex < 0) return unknown('app-window-missing');
  const preceding = rows.slice(0, appIndex);
  if (rows.filter(row => row.id === windowId).length !== 1
    || rows.slice(0, appIndex + 1).some((row, index) => !row.id || row.order !== index)) return unknown('window-order');
  const { frame: app, display } = rows[appIndex];
  if (display !== 0) return unknown('app-window-display');
  if (!app) return unknown('app-window-frame');
  const safe = [Math.max(app[0], displayFrame[0]), Math.max(app[1], displayFrame[1]),
    Math.min(app[2], displayFrame[2]), Math.min(app[3], displayFrame[3])];
  if (!sources.some(source => ['statusBars', 'navigationBars'].includes(source.type))) return unknown('no-bar-insets');
  for (const { type, frame: inset, visible } of sources) {
    if (!type) return unknown('inset-source-unverified');
    if (type === 'other' || visible === 'false') continue;
    if (!inset || visible !== 'true') return unknown('inset-geometry');
    if (!bounds && rectContains(inset, point)) return occluded('visible-inset');
    if (type === 'ime' || inset[0] === inset[2] || inset[1] === inset[3]) continue;
    // Clamp full-width or full-height edge sources. Partial sources
    // (cutouts, bubbles and floating IMEs) are handled by point containment.
    if (inset[0] <= safe[0] && inset[2] >= safe[2]) {
      if (inset[1] <= safe[1]) safe[1] = Math.max(safe[1], inset[3]);
      if (inset[3] >= safe[3]) safe[3] = Math.min(safe[3], inset[1]);
    } else if (inset[1] <= safe[1] && inset[3] >= safe[3]) {
      if (inset[0] <= safe[0]) safe[0] = Math.max(safe[0], inset[2]);
      if (inset[2] >= safe[2]) safe[2] = Math.min(safe[2], inset[0]);
    }
  }
  let clipping;
  if (bounds) {
    const visibleBounds = [Math.max(bounds[0], safe[0]), Math.max(bounds[1], safe[1]),
      Math.min(bounds[2], safe[2]), Math.min(bounds[3], safe[3])];
    const edgeBars = preceding.filter(row => row.display === 0 && visibleWindow(row) && systemEdgeBar(row, displayFrame));
    // Full-width/height edge bars leave a single rectangular region, so its
    // center is also the center of the largest remaining rectangle.
    for (const row of edgeBars) clipEdgeBar(visibleBounds, row.frame, displayFrame);
    clipping = { bounds, safeFrame: safe, visibleBounds, edgeBars: safeWindowRows(edgeBars, windowId) };
    evidence.tapTarget = { point, clipping };
    const clipped = visibleBounds.some((value, index) => value !== bounds[index]);
    // Require a large enough remnant when relocating a covered target. Small,
    // fully visible controls retain their existing center-point behavior.
    if (clipped && (visibleBounds[2] - visibleBounds[0] < 24 || visibleBounds[3] - visibleBounds[1] < 24)) {
      return occluded('insufficient-visible-target');
    }
    // Relocation is only for edge bars/insets. Do not move around an app or
    // arbitrary overlay that covers part of the original target.
    if (clipped) {
      const covering = preceding.find(row => row.display === 0 && visibleWindow(row) && row.frame
        && !edgeBars.includes(row) && !passiveHardwareDecoration(row)
        && row.type !== 'INPUT_METHOD' && row.type !== '2011' && rectOverlap(row.frame, bounds));
      if (covering) return occluded('covering-window', covering);
    }
    // Preserve an already visible center; relocate only when edge clipping
    // excludes it. This keeps established tap coordinates stable.
    if (!rectContains(visibleBounds, point)) {
      point = [Math.floor((visibleBounds[0] + visibleBounds[2]) / 2), Math.floor((visibleBounds[1] + visibleBounds[3]) / 2)];
    }
    evidence.tapTarget.point = point;
    for (const { type, frame, visible } of sources) {
      if (type !== 'other' && visible === 'true' && rectContains(frame, point)) return occluded('visible-inset');
    }
  }
  if (!rectContains(safe, point)) return occluded('outside-safe-frame');
  for (const row of preceding) {
    if (row.display === null || row.display < 0) return unknown('occluder-display');
    if (row.display !== 0) continue;
    const on = row.visible || row.onScreen || row.hasSurface;
    if (!on && (row.hasSurface === false || row.onScreen === false)) continue;
    if (!row.frame) return unknown('occluder-frame');
    // An IME window's frame is usually the whole display; its visible, touchable area is the
    // ime inset, which the inset check above already rejects when it contains the point.
    if (row.type === 'INPUT_METHOD' || row.type === '2011') {
      if (!sources.some(source => source.type === 'ime' && source.visible === 'true' && source.frame)) return unknown('ime-inset-unverified');
      continue;
    }
    if (rectContains(row.frame, point) && !passiveHardwareDecoration(row)) return occluded('covering-window', row);
  }
  return bounds ? { point, clipping } : null;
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

// A focused AOSP ANR window is readable evidence only, not an input target.
// Match the live display's title and the same system-owned WindowState.
export function androidAnrFocus(displays, windows, names) {
  const live = androidLiveWindowDump(displays);
  const focus = androidWindowFocus(live);
  const values = androidOwners(live, ['mcurrentfocus']).get('mcurrentfocus');
  if (focus.otherDisplay || values?.size !== 1) return;
  const match = /^Window\{([a-f0-9]+) u0 Application Not Responding: ([A-Za-z0-9_.:]+)\}$/.exec([...values][0]);
  if (!match || !names.includes(match[2])) return;
  const [, id, name] = match;
  const rows = windowsSections(windowSections(windows)).flatMap(androidWindowGeometry).filter(row => row.id === id);
  if (rows.length !== 1) return;
  const row = rows[0];
  if (row.display === 0 && row.ownerUid === 1000 && row.package === 'android' && ['SYSTEM_ERROR', '2010', 'SYSTEM_ALERT', '2003'].includes(row.type)) {
    return { id, name };
  }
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

// Inventory and registry labels may include the exact installed version/build;
// the system permission title uses just the application display name.
export function iosAlertDisplayName(name, version) {
  const suffix = ' ' + version;
  return typeof name === 'string' && /^\d+(?:\.\d+)*\/\d+(?:\.\d+)*$/.test(version ?? '')
    && name.length > suffix.length && name.endsWith(suffix) ? name.slice(0, -suffix.length) : name;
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

// Apps with several MAIN/LAUNCHER entries (splash plus activity-aliases) make
// resolve-activity return the system chooser. query-activities lists them in
// priority order; launch the first one owned by the bundle. The post-launch
// foreground check still proves the right app came up.
export function androidLauncherComponent(output, bundle) {
  const components = output.split(/\r?\n/).map(line => line.trim())
    .filter(line => /^[A-Za-z0-9_.]+\/[A-Za-z_.][A-Za-z0-9_.$]*$/.test(line) && line.startsWith(bundle + '/'));
  return components[0] ?? null;
}

const numeric = value => /^[0-9]+$/.test(String(value)) ? Number(value) : UNKNOWN;
const binary = value => value === '0' ? false : value === '1' ? true : UNKNOWN;
export const ANDROID_USER_NULL = -10000;

function dumpChildren(lines, name) {
  const matches = lines.filter(line => line.trim() === name || line.trim() === name + ':');
  if (matches.length !== 1) return [];
  const start = lines.indexOf(matches[0]);
  const indent = matches[0].match(/^[ \t]*/)[0].length;
  const children = [];
  for (const line of lines.slice(start + 1)) {
    if (!line.trim()) continue;
    if (line.match(/^[ \t]*/)[0].length <= indent) break;
    children.push(line);
  }
  return children;
}

export function androidScreen(power, window, { keyguardDetails = false, keyguardMonitor = false } = {}) {
  const wake = power.match(/^\s*mWakefulness\s*=\s*(Awake|Asleep|Dozing|Dreaming)\b/m)?.[1];
  const display = power.match(/^\s*Display Power:\s*state=(ON|OFF|DOZE|DOZE_SUSPEND|ON_SUSPEND)\s*$/m)?.[1];
  const off = display && display !== 'ON' || wake && !['Awake', 'Dreaming'].includes(wake);
  const screen = off ? 'off-or-dozing' : display === 'ON' || wake === 'Awake' ? 'on' : wake ? 'off-or-dozing' : UNKNOWN;
  const delegate = dumpChildren(window.split(/\r?\n/), 'KeyguardServiceDelegate');
  const flag = (text, names) => [...text.matchAll(new RegExp(`^\\s*(?:${names})\\s*=\\s*(true|false)\\s*$`, 'gm'))]
    .map(match => match[1] === 'true');
  const resolve = flags => flags.includes(true) ? true : flags.includes(false) ? false : UNKNOWN;
  const policy = delegate.join('\n');
  const locked = resolve([...flag(window, 'mShowingLockscreen|mKeyguardShowing|isStatusBarKeyguard'), ...flag(policy, 'showing')]);
  const secure = resolve([...flag(window, 'mKeyguardSecure'), ...flag(policy, 'secure')]);
  const fields = (lines, name) => {
    const indent = Math.min(...lines.map(line => line.match(/^[ \t]*/)[0].length));
    return lines.filter(line => line.match(/^[ \t]*/)[0].length === indent)
      .map(line => line.trim().match(new RegExp(`^${name}[ \\t]*=(.*)$`)))
      .filter(Boolean).map(match => match[1].trim());
  };
  const [currentUser, ...extraUsers] = fields(delegate, 'currentUser');
  const user = !extraUsers.length && /^-?\d+$/.test(currentUser) ? Number(currentUser) : undefined;
  const state = { screen, locked, ...(keyguardDetails && { secure, ...(user !== undefined && { keyguardUser: user }) }) };
  if (keyguardMonitor && user === ANDROID_USER_NULL) {
    const monitor = dumpChildren(delegate, 'KeyguardStateMonitor');
    const exactly = (lines, name, value) => {
      const actual = fields(lines, name);
      return actual.length === 1 && actual[0] === value;
    };
    state.keyguardMonitor = exactly(monitor, 'mCurrentUserId', '0')
      && exactly(monitor, 'mSimSecure', 'false')
      && exactly(delegate, 'secure', 'false');
    if (exactly(monitor, 'mIsShowing', 'true')) state.locked = true;
    else if (!exactly(monitor, 'mIsShowing', 'false')) state.locked = locked === true ? true : UNKNOWN;
  }
  return state;
}

export function androidPackage(output) {
  const bundle = output.match(/^package: name='([^']+)'/m)?.[1];
  const code = output.match(/^package: .*\bversionCode='(\d+)'/m)?.[1];
  const version = output.match(/^package: .*\bversionName='([^']+)'/m)?.[1];
  const name = output.match(/^application-label:'(.+)'$/m)?.[1]
    ?? output.match(/^application: label='(.+?)' icon='/m)?.[1];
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
    result = subprocess.run(['codesign', '-d', '--xml', '--entitlements', '-', str(signed)],
                            capture_output=True, check=True)
    entitlements = plistlib.loads(result.stdout) if result.stdout else {}
    signer_details = subprocess.run(['codesign', '-dv', '--verbose=4', str(signed)],
                                    capture_output=True, check=True).stderr
    developer = entitlements.get('get-task-allow') is True or bool(re.search(
        rb'^Authority=(?:Apple Development|iPhone Developer)(?::|$)', signer_details, re.M))
    extra = dict(developerSigned=developer)
    if identity:
        # Enterprise (In-House) signatures often omit the team-identifier
        # entitlement; the signature's TeamIdentifier and the
        # application-identifier prefix carry the same team.
        application = entitlements.get('application-identifier')
        signed_team = re.search(rb'^TeamIdentifier=([A-Z0-9]{10})$', signer_details, re.M)
        team = (entitlements.get('com.apple.developer.team-identifier')
                or (signed_team.group(1).decode() if signed_team else None)
                or (application.split('.', 1)[0] if application and '.' in application else None))
        if not team or not application:
            raise SystemExit('iOS package signature has no team or application identifier')
        extra.update(team=team, applicationId=application)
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
elif p.is_dir():
    rows = []
    for f in sorted(p.rglob('*')):
        name = f.relative_to(p).as_posix()
        if f.is_symlink():
            rows.append([name, 'link', str(f.readlink())])
        elif f.is_file():
            rows.append([name, 'file', file_hash(f)])
    print(hashlib.sha256(json.dumps(rows, ensure_ascii=True, separators=(',', ':')).encode()).hexdigest())
else:
    raise ValueError('expected an artifact file or directory')
`;

export async function artifactDigest(file, invoke, timeout = 90_000) {
  return requireResult(await invoke('python3', ['-B', '-c', artifactHash, file], { timeout }), 'artifact SHA-256');
}

// Only host-local scratch is used by native tools. Transfer the exact named
// image or parsed metadata to the controller over stdout.
const screenshotDvt = `
set -eu
d=$(mktemp -d)
trap 'rm -rf "$d"' EXIT
target=$1
shift
geometry=false
if [ "\${1:-}" = --geometry ]; then geometry=true; shift; fi
"$device_tool" developer dvt screenshot --udid "$target" "$@" "$d/screen.png" >&2
if "$geometry"; then
  python3 -B -c '
import json, struct, sys
with open(sys.argv[1], "rb") as image:
    header = image.read(24)
    image.seek(-12, 2)
    if (len(header) != 24 or header[:16] != bytes.fromhex("89504e470d0a1a0a0000000d49484452")
            or image.read(12) != bytes.fromhex("0000000049454e44ae426082")):
        sys.exit("invalid DVT display PNG")
    print(json.dumps(struct.unpack(">II", header[16:])))
' "$d/screen.png"
else
  cat "$d/screen.png"
fi
`;
const thermalTrace = `
set -eu
d=$(mktemp -d)
trap 'rm -rf "$d"' EXIT
xcrun xctrace record --template 'Activity Monitor' --device "$1" --all-processes --time-limit 10s --output "$d/thermal.trace" >&2
xcrun xctrace export --input "$d/thermal.trace" --xpath '/trace-toc/run/data/table[@schema="device-thermal-state-intervals"]'
`;
const sdkTools = `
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
`;
const inspectApk = sdkTools + `
set -e
tools=$(sdk_tools)
if [ "\${2:-}" != signer ]; then
  "$tools/aapt2" dump badging "$1"
fi
if [ "\${2:-}" != badging ]; then
  JAVA_HOME=$(jdk17)
  export JAVA_HOME
  certs=$("$tools/apksigner" verify --print-certs "$1")
  printf '%s\\n' "$certs" | awk '/^Signer #[0-9]+ certificate SHA-256 digest:/ { print }'
fi
`;

const sha256Pattern = /^[a-f0-9]{64}$/;
const maxApkInspectionMs = 600_000;
const apkUnits = bytes => Math.ceil((bytes ?? 0) / 100_000_000);
// Leave time for a post-pull retry even at the size ceiling.
const apkInspectionMs = bytes => Math.min(maxApkInspectionMs - 90_000, 90_000 + apkUnits(bytes) * 30_000);
const apkHashOutput = (output, file) => {
  const match = output.toString().trim().match(/^([a-f0-9]{64}) [ *](\/[^\r\n]+)$/i);
  return match?.[2] === file ? match[1].toLowerCase() : undefined;
};

async function inspectPulledApk(observed, adb, invoke, findBySha, inspection, retain) {
  // Android's registered transport runs adb locally. Own the scratch directory
  // in the controller so a killed pull or SDK tool cannot skip its cleanup trap.
  const scratch = fs.mkdtempSync(path.join(retain?.directory ?? os.tmpdir(), 'res-installed-apk-'));
  try {
    const file = path.join(scratch, 'base.apk');
    const started = performance.now();
    let timeoutMs, totalDeadline, deadline, retried = false;
    const setBudget = bytes => {
      timeoutMs = apkInspectionMs(bytes);
      const totalTimeoutMs = Math.min(maxApkInspectionMs, 2 * timeoutMs);
      totalDeadline = started + totalTimeoutMs;
      deadline = started + timeoutMs;
      Object.assign(inspection, { source: 'host-pull', apkSizeBytes: bytes, timeoutMs, totalTimeoutMs });
    };
    setBudget(inspection.apkSizeBytes);
    const stages = inspection.stages;
    const run = async (stage, command) => {
      for (;;) {
        const start = performance.now();
        const budget = Math.floor(deadline - start);
        const result = budget > 0 ? await command(budget) : { timedOut: true, timeoutReason: 'total' };
        stages.push({ stage, attempt: retried ? 2 : 1, elapsedMs: Math.round(performance.now() - start),
          status: result.timedOut ? 'TIMEOUT' : result.code === 0 ? 'PASS' : 'FAILED' });
        if (!result.timedOut) {
          if (result.code !== 0 && diagnose(result) === 'COMMAND_FAILED') return '';
          return requireResult(result, `installed APK ${stage}`);
        }
        if (!retried && stage !== 'pull' && totalDeadline - performance.now() > 0) {
          retried = true;
          deadline = Math.min(totalDeadline, performance.now() + timeoutMs);
          continue;
        }
        const error = Error(`installed APK inspection timed out during ${stage}`);
        error.kind = 'TIMEOUT';
        error.details = { stage, timeoutReason: result.timeoutReason, inspection };
        throw error;
      }
    };
    let pulled = false;
    await run('pull', async timeout => {
      const result = await adb(['pull', observed.base, file], { timeout });
      pulled = result.code === 0 && !result.timedOut;
      return result;
    });
    if (!pulled) return {};
    if (inspection.apkSizeBytes === null) setBudget(fs.statSync(file).size);
    const sha256 = apkHashOutput(await run('hash', timeout => invoke('shasum', ['-a', '256', file], { timeout })), file);
    if (!sha256 || observed.deviceSha256 && sha256 !== observed.deviceSha256) {
      throw Error('pulled APK SHA-256 could not be verified against the installed APK');
    }
    const known = findBySha(sha256);
    if (known) return { metadata: known, sha256, signers: known.signers };
    const sdk = (stage, timeout) => invoke('sh', ['-c', inspectApk, 'inspect-apk', file, stage], { timeout });
    const badging = await run('badging', timeout => sdk('badging', timeout));
    const signer = await run('signer', timeout => sdk('signer', timeout));
    let metadata;
    try { metadata = androidPackage(badging); } catch { /* Try the package manager's metadata. */ }
    const signers = apkProvenance(signer).signers;
    if (retain) await retain.publish(file, { metadata, sha256, signers });
    return { metadata, sha256, signers };
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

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
  return androidPackageProcesses(output, bundle).map(({ pid }) => Number(pid));
}

export function androidPackageProcesses(output, bundle) {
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
    .map(([pid, name]) => ({ pid: String(pid), name }));
}

export const androidRecordingLeftoversScript = `
for file in /sdcard/res-screenrecord-????????-????-????-????-????????????.mp4; do
  printf '%s\\n' "$file" | grep -Eq '^/sdcard/res-screenrecord-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\\.mp4$' || continue
  [ -e "$file" ] || [ -L "$file" ] || continue
  printf '%s\\n' "$file" || exit 1
done`;

export const androidRemoveRecordingScript = `
file=$1; stop="\${file:?}.stop"; finish="\${file:?}.finish"
# Give a surviving kit supervisor a chance to stop its own PID before removal.
if [ -e "$file" ] || [ -L "$file" ]; then
  for control in "$stop" "$finish"; do
    if [ ! -e "$control" ] && [ ! -L "$control" ]; then (set -C; : > "$control") || exit 1; fi
  done
  sleep 4
fi
rm -f -- "\${file:?}" "\${stop:?}" "\${finish:?}" || exit 1
[ ! -e "$file" ] && [ ! -L "$file" ] && [ ! -e "$stop" ] && [ ! -L "$stop" ] && [ ! -e "$finish" ] && [ ! -L "$finish" ] || exit 1
printf 'REMOVED\\n'
`;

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
  const coreInfo = async (kind, more = [], screenshotPid = false, bounded = false, timeout) => {
    const args = ['info', kind, '--device', target, '--quiet', '--json-output', '-', ...more];
    let result;
    if (timeout !== undefined) {
      result = await devicectl([...args, '--timeout', String(Math.max(1, Math.floor(timeout / 1000)))], { timeout });
    } else if (screenshotPid) {
      // A busy shoot page can delay CoreDevice process enumeration. Leave the
      // CLI time to report its own timeout before the host-side watchdog.
      const read = async () => {
        const receipt = await devicectl([...args, '--timeout', '20'], { timeout: 22_000 });
        if (receipt.code !== 0 && /\b(?:timed out|timeout)\b/i.test(receipt.stderr.toString())) {
          return { ...receipt, timedOut: true };
        }
        return receipt;
      };
      result = await read();
      if (result.timedOut || result.code !== 0 && diagnose(result) === 'TRANSPORT') result = await read();
    } else {
      result = bounded ? await devicectl([...args, '--timeout', '5'], { timeout: 7000 })
        : await devicectl(args, { retry: true });
    }
    if (bounded && kind === 'apps' && result.code !== 0 && /\b(?:timed out|timeout)\b/i.test(result.stderr.toString())) {
      result.timedOut = true;
    }
    const output = requireResult(result, `CoreDevice ${kind}`);
    const parsed = JSON.parse(output).result;
    if (!parsed || typeof parsed !== 'object') throw Error(`missing CoreDevice ${kind} result`);
    return parsed;
  };
  const pmd = (args, options) => invoke('pymobiledevice3', [...args, '--udid', target], options);
  const dvt = (args, options) => pmd(['developer', 'dvt', ...args], options);

  async function androidProbe(bundle, timeout) {
    const query = (args, label) => shell(args, label, { timeout });
    const list = await query(['pm', 'list', 'packages', '--user', '0', bundle], 'Android package inventory');
    const packages = list.split(/\r?\n/).filter(Boolean);
    if (packages.some(line => !/^package:[\w.]+$/.test(line))) throw Error('unknown Android app inventory shape');
    if (!packages.includes('package:' + bundle)) return null;
    const found = await query(['pm', 'path', '--user', '0', bundle], 'Android APK path');
    const paths = found.split(/\r?\n/).map(line => line.match(/^package:(\/[^\r\n]+[.]apk)$/)?.[1]);
    const base = paths.filter(file => file?.endsWith('/base.apk'));
    if (base.length !== 1 || paths.some(file => !file)) throw Error('installed base APK path could not be verified');
    let details;
    try {
      details = androidPackageDetails(await query(['dumpsys', 'package', bundle], 'Android package generation'), bundle);
    } catch (error) {
      if (error.kind && error.kind !== 'COMMAND_FAILED') throw error;
    }
    const code = details?.match(/^\s*versionCode=(\d+)(?:[ \t]|$)/m)?.[1];
    const updated = details?.match(/^\s*lastUpdateTime=(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(?:\.\d+)?)[ \t]*$/m)?.[1];
    paths.sort();
    const fingerprint = code && updated && createHash('sha256')
      .update(JSON.stringify([code, updated, paths])).digest('hex');
    return { base: base[0], paths, code, fingerprint, split: paths.length > 1 };
  }

  async function androidUnchanged(bundle, before, timeout) {
    const after = await androidProbe(bundle, timeout);
    if (!after || before.fingerprint !== after.fingerprint || before.code !== after.code
      || JSON.stringify(before.paths) !== JSON.stringify(after.paths)) {
      throw Error('installed package changed during verification');
    }
  }

  async function androidHash(observed, inspection) {
    const size = await shellResult(['stat', '-c', '%s', observed.base], { timeout: 3000 });
    const raw = size.stdout.toString().trim();
    const bytes = Number(raw);
    const apkSizeBytes = size.code === 0 && !size.timedOut && /^\d+$/.test(raw) && Number.isSafeInteger(bytes) ? bytes : null;
    const deviceHashTimeoutMs = Math.min(75_000, 30_000 + apkUnits(apkSizeBytes) * 5000);
    const start = performance.now();
    const result = await shellResult(['sh', '-c', 'sha256sum "$1" 2>/dev/null || toybox sha256sum "$1"',
      'res-installed-sha256', observed.base], { timeout: deviceHashTimeoutMs });
    const digest = result.code === 0 && !result.timedOut && apkHashOutput(result.stdout, observed.base);
    Object.assign(inspection, { apkSizeBytes, timeoutMs: apkInspectionMs(apkSizeBytes), deviceHashTimeoutMs });
    inspection.stages.push({ stage: 'device-hash', elapsedMs: Math.round(performance.now() - start),
      status: result.timedOut ? 'TIMEOUT' : digest ? 'PASS' : 'UNAVAILABLE' });
    return digest || undefined;
  }

  async function androidInstalledIdentity(bundle) {
    // Read-only and bounded: no host pull, SDK tools, or cache writes.
    const timeout = 6000;
    const observed = await androidProbe(bundle, timeout);
    if (!observed) return { present: false };
    const inspection = { stages: [] };
    const deviceSha256 = await androidHash(observed, inspection);
    await androidUnchanged(bundle, observed, timeout);
    const cached = !deviceSha256 && observed.fingerprint && cache?.get(bundle, observed.fingerprint);
    const sha256 = deviceSha256 ?? (cached ? cached.sha256 : undefined);
    return { present: true, split: observed.split, deviceSha256, sha256,
      source: deviceSha256 ? 'device-sha256' : cached ? 'fingerprint' : 'unverified', inspection };
  }

  async function androidBackupApk(bundle, out, verify) {
    const observed = await androidProbe(bundle);
    if (!observed || observed.split || !observed.base.startsWith('/data/app/')
      || path.posix.normalize(observed.base) !== observed.base || !observed.fingerprint) {
      throw Error('APK backup requires a verified single user-0 base.apk under /data/app');
    }
    const inspection = { stages: [] };
    observed.deviceSha256 = await androidHash(observed, inspection);
    if (!observed.deviceSha256) throw Error('APK backup requires device-side SHA-256');
    let receipt;
    await inspectPulledApk(observed, adb, invoke, () => undefined, inspection, {
      directory: path.dirname(out),
      async publish(file, { metadata, sha256, signers }) {
        if (metadata?.bundle !== bundle || metadata.code !== observed.code || !signers.length) {
          throw Error('pulled APK package, versionCode or signer could not be verified');
        }
        await androidUnchanged(bundle, observed);
        if (sha256 !== await androidHash(observed, inspection)) throw Error('installed APK changed during backup');
        receipt = { ...metadata, sha256, signers };
        verify(receipt);
        fs.chmodSync(file, 0o600);
        fs.linkSync(file, out);
      },
    });
    if (!receipt) throw Error('could not pull the installed base.apk');
    return receipt;
  }

  async function installed(bundle, { fresh = false, allowMissingVersion = false, reconcile = false, includeSystemApp = false, bounded = false,
    knownApks = [], requireSigners = true, includeInspection = false, targetedIOS = false, xctestMetadata = false } = {}) {
    if (fresh && ios) cache?.drop(bundle);
    if (!ios) {
      const observed = await androidProbe(bundle);
      if (!observed) { cache?.drop(bundle); return null; }
      const cached = !fresh && observed.fingerprint && cache?.get(bundle, observed.fingerprint);
      if (cached) return includeInspection ? { ...cached, inspection: { source: 'fingerprint' } } : cached;
      const inspection = { stages: [] };
      const findBySha = sha256 => {
        if (!sha256Pattern.test(sha256 ?? '')) return;
        return cache?.getBySha(bundle, sha256) ?? knownApks.find(app => app?.bundle === bundle && app.sha256 === sha256
          && Array.isArray(app.signers) && (!requireSigners || app.signers.length)
          && app.signers.every(signer => sha256Pattern.test(signer)));
      };
      observed.deviceSha256 = await androidHash(observed, inspection);
      const known = findBySha(observed.deviceSha256);
      if (known) inspection.source = 'device-sha256';
      let { metadata, sha256, signers } = known ? { metadata: known, sha256: known.sha256, signers: known.signers }
        : await inspectPulledApk(observed, adb, invoke, findBySha, inspection);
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
      await androidUnchanged(bundle, observed);
      if (observed.code && metadata.code !== observed.code) throw Error('installed versionCode does not match APK');
      const app = { bundle, name: metadata.name, version: metadata.version, code: metadata.code,
        sha256: sha256 ?? observed.deviceSha256, signers: signers ?? [], split: observed.split };
      if (app.sha256 && app.signers.length) {
        if (observed.fingerprint) cache?.put(bundle, observed.fingerprint, app);
        else cache?.remember(app);
      }
      return includeInspection ? { ...app, inspection } : app;
    }
    if (targetedIOS) {
      // InstallationProxy Lookup only requests this bundle, not the app inventory.
      const output = await pmd(['apps', 'query', bundle], { timeout: 8000 });
      const records = JSON.parse(requireResult(output, 'iOS app lookup'));
      if (!records || typeof records !== 'object' || Array.isArray(records)) throw Error('invalid iOS app lookup');
      const item = records[bundle];
      if (!item) return null;
      if (item.CFBundleIdentifier !== bundle || typeof item.Path !== 'string' || !/^\/[^\0\r\n]+\.app\/?$/.test(item.Path)) {
        throw Error('installed iOS app lookup identity or path unverified');
      }
      const dir = item.Path.replace(/\/$/, '');
      const url = legacy ? dir : pathToFileURL(dir.replace(/^\/var\//, '/private/var/') + '/').href;
      const metadata = appMetadata(bundle, item.CFBundleDisplayName || item.CFBundleName, item.CFBundleShortVersionString, item.CFBundleVersion, url, allowMissingVersion);
      if (xctestMetadata) metadata.xctest = { CFBundleIdentifier: bundle, Path: dir,
        CFBundleExecutable: item.CFBundleExecutable, Container: item.Container };
      return metadata;
    }
    // The iOS inventory already contains the full identity; always read it live.
    if (legacy) {
      const output = requireResult(await pmd(['apps', 'list', '--type', 'User'],
        reconcile ? { timeout: 12_000 } : { retry: true }), 'iOS app inventory');
      const apps = JSON.parse(output);
      if (!apps || typeof apps !== 'object' || Array.isArray(apps)) throw Error('unknown DVT app inventory shape');
      if (Object.entries(apps).some(([id, item]) => !id.includes('.') || !item || typeof item !== 'object' || Array.isArray(item))) {
        throw Error('invalid DVT app inventory entry');
      }
      const app = apps[bundle];
      if (app?.CFBundleIdentifier && app.CFBundleIdentifier !== bundle) throw Error('installed app identity mismatch');
      return app ? appMetadata(bundle, app.CFBundleDisplayName || app.CFBundleName,
        app.CFBundleShortVersionString, app.CFBundleVersion, app.Path, allowMissingVersion) : null;
    }
    const { apps } = await coreInfo('apps', [...(includeSystemApp ? ['--include-all-apps'] : []), '--filter', `bundleIdentifier == "${bundle}"`], false, bounded);
    if (!Array.isArray(apps) || apps.some(app => typeof app?.bundleIdentifier !== 'string')) throw Error('unknown CoreDevice app inventory shape');
    const matches = apps.filter(app => app.bundleIdentifier === bundle);
    if (matches.length > 1) throw Error('ambiguous installed app');
    const app = matches[0];
    return app ? { ...appMetadata(bundle, app.name, app.version, app.bundleVersion, app.url, allowMissingVersion),
      ...(typeof app.isDeveloperApp === 'boolean' && { developerSigned: app.isDeveloperApp }) } : null;
  }

  async function pids(bundle, app, includeServices = false, { screenshot = false, bounded = false, timeout } = {}) {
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
      const text = requireResult(await dvt(['process-id-for-bundle-id', bundle], bounded ? { timeout: timeout ?? 7000 } : { retry: true }), 'DVT PID readback');
      if (!/^\d+$/.test(text)) throw Error('unverified DVT PID output');
      return Number(text) ? [Number(text)] : [];
    }
    if (!app?.url) throw Error('installed CoreDevice app URL missing');
    const { runningProcesses } = await coreInfo('processes', [], screenshot, bounded, timeout);
    if (!Array.isArray(runningProcesses)) throw Error('unknown CoreDevice process inventory shape');
    const normalize = value => decodeURI(value.replace(/^file:\/\//, '').replace(/^\/private\/var\//, '/var/')).replace(/\/$/, '');
    const directory = normalize(app.url);
    const prefix = directory + '/';
    return runningProcesses.filter(row => {
      if (typeof row.executable !== 'string') return false;
      const executable = normalize(row.executable);
      // Foreground checks need the main app; cleanup also needs nested services.
      const matches = includeServices ? executable.startsWith(prefix) : path.posix.dirname(executable) === directory;
      if (matches && app.xctest && path.posix.basename(executable) !== app.xctest.CFBundleExecutable) {
        throw Error('unverified XCTest runner executable for the installed path');
      }
      return matches;
    })
      .map(row => {
        if (!Number.isInteger(row.processIdentifier) || row.processIdentifier < 1) throw Error('unverified CoreDevice PID');
        return row.processIdentifier;
      });
  }

  async function hasUniqueIOSDisplayName(bundle, name, permissionVersion) {
    if (!ios) return false;
    let apps;
    if (legacy) {
      const all = JSON.parse(requireResult(await pmd(['apps', 'list'], { timeout: 7000 }), 'iOS app names'));
      if (!permissionVersion) {
        return Object.entries(all).filter(([, app]) => (app.CFBundleDisplayName || app.CFBundleName) === name)
          .map(([id]) => id).join() === bundle;
      }
      apps = Object.entries(all).map(([bundleIdentifier, app]) => ({ bundleIdentifier,
        name: app.CFBundleDisplayName || app.CFBundleName, version: app.CFBundleShortVersionString, bundleVersion: app.CFBundleVersion }));
    } else {
      ({ apps } = await coreInfo('apps', ['--include-all-apps'], false, true));
    }
    if (!Array.isArray(apps) || !apps.every(row => typeof row?.bundleIdentifier === 'string' && row.bundleIdentifier.trim()
        && typeof row.name === 'string' && row.name.trim())) return false;
    const versionOf = row => `${row.version}/${row.bundleVersion}`;
    const expected = iosAlertDisplayName(name, permissionVersion).normalize().trim();
    const matches = apps.filter(row => iosAlertDisplayName(row.name, permissionVersion && versionOf(row)).normalize().trim() === expected);
    return matches.length === 1 && matches[0].bundleIdentifier === bundle && matches[0].name === name
      && (!permissionVersion || versionOf(matches[0]) === permissionVersion)
      && apps.filter(row => row.bundleIdentifier === bundle).length === 1;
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
    if (legacy) {
      // Query just the current lock bit, without auto-pairing or a full Lockdown dump.
      const source = 'lockdown:PasswordProtected';
      const read = await invoke('ideviceinfo', ['-u', target, '-s', '-k', 'PasswordProtected'], { timeout: 3000, outputLimit: 1024 });
      const value = read.stdout.toString().trim();
      const reason = read.timedOut ? 'LOCKDOWN_TIMEOUT' : read.code !== 0 ? 'LOCKDOWN_READ_FAILED'
        : !value ? 'LOCKDOWN_VALUE_MISSING' : !/^(true|false)$/.test(value) ? 'LOCKDOWN_VALUE_INVALID' : undefined;
      return { locked: reason ? UNKNOWN : value === 'true', unlockedSinceBoot: UNKNOWN, screen: UNKNOWN,
        nativeLock: { source, ...(reason && { reason }) } };
    }
    const readback = await coreInfo('lockState', [], false, options?.bounded);
    return { locked: typeof readback.passcodeRequired === 'boolean' ? readback.passcodeRequired : UNKNOWN,
      unlockedSinceBoot: readback.unlockedSinceBoot ?? UNKNOWN, screen: UNKNOWN };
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

  function androidUiDump(bundle, timeout, mode = 'debug-dialog', selection = null, source = '', activity = '') {
    const extra = mode === 'owned-tree' ? fs.readFileSync(new URL('./device-interaction.py', import.meta.url), 'utf8') : '';
    const fallback = source === 'activity-view' ? fs.readFileSync(new URL('./device-activity-tree.py', import.meta.url), 'utf8') : '';
    const prompts = ['permission-controls', 'test-prompt'].includes(mode)
      ? fs.readFileSync(new URL('./device-wda-alerts.py', import.meta.url), 'utf8') : '';
    const parser = [extra, fallback, prompts, fs.readFileSync(new URL('./device-debug-dialog.py', import.meta.url), 'utf8')].join('\n');
    // Keep native output in the pipe; return only the scoped parser's result.
    const args = [target, bundle, parser, mode, JSON.stringify(selection), source, activity];
    if (source === 'activity-view') {
      // The exact component form of dumpsys activity uses the same Activity.dump()
      // View Hierarchy as `top`, without requesting other foreground apps' state.
      return invoke('sh', ['-c', `"$device_tool" -s "$1" shell "dumpsys activity '$2/$7'" | python3 -B -c "$3" "$2" "$4" "$5" "$6" "$7"`,
        mode, ...args], { timeout, deviceTool: 'adb' });
    }
    if (!source) return invoke('sh', ['-c', `
xml=$("$device_tool" -s "$1" shell -tt 'uiautomator dump /dev/tty') || exit 43
printf '%s' "$xml" | python3 -B -c "$3" "$2" "$4" "$5"
`, mode, ...args], { timeout, deviceTool: 'adb' });
    return invoke('sh', ['-c', `
cmd='uiautomator dump /dev/tty'
[ "$6" != uiautomator-compressed ] || cmd='uiautomator dump --compressed /dev/tty'
xml=$("$device_tool" -s "$1" shell -tt "$cmd" 2>&1); rc=$?
case "$xml" in *'<hierarchy'*) ;; *'could not get idle state'*|*'Timed out waiting for idle'*) exit 44;; esac
[ "$rc" -eq 0 ] || exit 43
printf '%s' "$xml" | python3 -B -c "$3" "$2" "$4" "$5" "$6"
`, mode, ...args], { timeout, deviceTool: 'adb' });
  }

  return {
    reboot: () => !ios ? adb(['reboot'], { operation: true, timeout: 20_000 })
      : legacy ? pmd(['diagnostics', 'restart'], { operation: true, timeout: 30_000 })
        : devicectl(['reboot', '--device', target, '--timeout', '30'], { operation: true, timeout: 35_000 }),
    ...deviceStorage({ ios, target, execute, shell }),
    unicodeText: (bundle, field, value) => insertUnicode({ bundle, field, value, invoke, adb, shellQuote, sdkTools }),
    bootObservation: async () => {
      if (ios) {
        // USBMux inventory works before first unlock and does not request pairing.
        const r = await invoke('idevice_id', ['-l'], { timeout: 3000 });
        return { reachable: r.code === 0 && !r.timedOut
          ? r.stdout.toString().trim().split(/\s+/).some(serial => serial.toLowerCase() === target.toLowerCase()) : UNKNOWN };
      }
      const r = await shellResult(['sh', '-c', 'printf "%s\\n%s\\n" "$(cat /proc/sys/kernel/random/boot_id)" "$(getprop sys.boot_completed)"'], { timeout: 3500 });
      if (r.code !== 0 || r.timedOut) return { reachable: /device (?:offline|not found)|device '[^']+' not found/i.test(r.stderr.toString()) ? false : UNKNOWN };
      const [bootId, completed] = r.stdout.toString().trimEnd().split(/\r?\n/);
      return { reachable: true, bootId: /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(bootId) ? bootId : null,
        bootCompleted: completed === '1' ? true : !completed || completed === '0' ? false : UNKNOWN };
    },
    uninstall: bundle => !ios ? adb(['uninstall', '--user', '0', bundle], { operation: true })
      : legacy ? invoke('pymobiledevice3', ['apps', 'uninstall', '--udid', target, bundle], { operation: true })
        : devicectl(['uninstall', 'app', '--device', target, bundle], { operation: true }),
    ios, legacy, shell, shellResult, adb, devicectl, dvt, installed, androidInstalledIdentity, androidBackupApk, pids, hasUniqueIOSDisplayName, iosUrlSchemes, screen, volume, thermal,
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
    uiPoint: async (bundle, window, point, bounds) => {
      const read = async (...args) => {
        const result = await shellResult(['dumpsys', 'window', ...args], { timeout: 2500 });
        if (!androidDumpRejected(result)) return result.stdout.toString().trimEnd();
      };
      const detailed = await read('-a');
      const initial = detailed ? androidUiPoint(detailed, bundle, window, point, detailed, bounds)
        : { code: 'UI_WINDOW_UNVERIFIED', reason: 'window-dump-unavailable', evidence: { available: false } };
      if (initial?.code !== 'UI_WINDOW_UNVERIFIED') return initial;
      const displays = await read('displays');
      const windows = await read('windows');
      const detailedEvidence = { reason: initial.reason, ...initial.evidence };
      if (!displays || !windows) {
        const split = { displaysAvailable: !!displays, windowsAvailable: !!windows,
          displays: androidDisplayGeometry(windowSections(displays ?? '')),
          windows: safeWindowRows(androidWindowGeometry(windowsSections(windowSections(windows ?? ''))[0] ?? ''), window) };
        return { ...initial, evidence: { detailed: detailedEvidence, split } };
      }
      const issue = androidUiPoint(windows, bundle, window, point, displays, bounds);
      if (issue?.code) return issue.evidence ? { ...issue, evidence: { detailed: detailedEvidence, split: issue.evidence } } : issue;

      // Each split read holds its own WM lock. Check the same display geometry
      // and focus again after the window list before allowing input.
      const confirmed = await read('displays');
      const confirmedIssue = confirmed && androidUiPoint(windows, bundle, window, point, confirmed, bounds);
      if (confirmedIssue?.code && !confirmedIssue.evidence) return confirmedIssue;
      const before = androidDisplayGeometry(windowSections(displays));
      const after = androidDisplayGeometry(windowSections(confirmed ?? ''));
      if (confirmed && !confirmedIssue?.code && JSON.stringify(before) === JSON.stringify(after)) return confirmedIssue;
      const reason = confirmed ? 'display-changed' : 'display-readback-unavailable';
      return { code: confirmedIssue?.code ?? 'UI_WINDOW_UNVERIFIED', reason: confirmedIssue?.reason ?? reason,
        evidence: { detailed: detailedEvidence, split: {
          displaysBefore: before, displaysAfter: after,
          windows: safeWindowRows(androidWindowGeometry(windowsSections(windowSections(windows))[0] ?? ''), window),
        } } };
    },
    approvedUi: async (bundle, mode, selection, inspectFocus) => {
      const result = await androidUiDump(bundle, 8000, mode, selection, inspectFocus ? 'uiautomator' : '');
      if (result.code === 0 && !result.timedOut) return JSON.parse(result.stdout);
      if (inspectFocus) {
        const activity = await inspectFocus();
        if (result.timedOut || result.code === 44) {
          const compressed = await androidUiDump(bundle, 8000, mode, selection, 'uiautomator-compressed');
          if (compressed.code === 0 && !compressed.timedOut) return JSON.parse(compressed.stdout);
          const current = await inspectFocus();
          if (activity && activity === current) {
            const views = await androidUiDump(bundle, 8000, mode, selection, 'activity-view', current);
            if (views.code === 0 && !views.timedOut) return JSON.parse(views.stdout);
            await inspectFocus();
          }
          throw Object.assign(Error('Android UI did not reach idle and no focused activity view hierarchy was available; use a screenshot for coordinates'), { kind: 'NOT_IDLE' });
        }
        throw Object.assign(Error('Android did not return a valid accessibility hierarchy'), { kind: result.code === 42 ? 'HIERARCHY_INVALID' : 'UI_DUMP_FAILED' });
      }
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
      const applicationId = row.Entitlements?.['application-identifier'] ?? row.ApplicationIdentifier;
      return {
        // Enterprise (In-House) apps may omit the team entitlement; the
        // application-identifier prefix names the same team.
        team: row.Entitlements?.['com.apple.developer.team-identifier'] ?? row.TeamIdentifier
          ?? (typeof applicationId === 'string' && applicationId.includes('.') ? applicationId.split('.')[0] : undefined),
        applicationId,
        ...(typeof row.Container === 'string' && row.Container.startsWith('/') && { container: row.Container }),
        developerSigned: row.Entitlements?.['get-task-allow'] === true
          || /^(?:Apple Development|iPhone Developer)(?::|$)/.test(row.SignerIdentity ?? '') ? true
          : row.Entitlements?.['get-task-allow'] === false ? false : undefined,
      };
    },
    artifact: async (file, identity = false) => ios
      ? JSON.parse(await execute('python3', ['-B', '-c', plistInfo, file, ...(identity ? ['identity'] : [])], 'iOS package metadata'))
      : apkMetadata(await execute('sh', ['-c', inspectApk, 'inspect-apk', file], 'APK metadata', { timeout: apkInspectionMs(fs.statSync(file).size) })),
    hash: file => artifactDigest(file, invoke, ios ? undefined : apkInspectionMs(fs.statSync(file).size)),
    processRunning: async executable => {
      const { runningProcesses } = await coreInfo('processes', [], false, true);
      if (!Array.isArray(runningProcesses) || !runningProcesses.length) throw Error('unknown CoreDevice process inventory shape');
      return runningProcesses.some(row => typeof row.executable === 'string' && executable.test(row.executable));
    },
    backboardPid: async () => {
      const { runningProcesses } = await coreInfo('processes', [], false, true);
      const pids = runningProcesses.filter(row => /^(?:file:\/\/)?\/usr\/libexec\/backboardd$/.test(row.executable))
        .map(row => row.processIdentifier);
      if (pids.length !== 1 || !Number.isSafeInteger(pids[0]) || pids[0] < 1) throw Error('unverified BackBoard PID');
      return pids[0];
    },
    interfaceOrientation: async () => execute('pymobiledevice3', ['springboard', 'orientation', '--udid', target, '--no-mobdev2'],
      'SpringBoard interface orientation', { timeout: 5000, outputLimit: 4096 }),
    displayPixels: () => execute('sh', ['-c', screenshotDvt, 'screenshot', target, '--geometry', '--no-mobdev2', '--userspace'],
      'iOS display dimensions', { deviceTool: 'pymobiledevice3', timeout: 10_000, outputLimit: 4096 }).then(JSON.parse),
    screenshot: (operation = true, options) => ios ? invoke('sh', ['-c', screenshotDvt, 'screenshot', target,
      ...(!legacy && options?.directDvt ? ['--no-mobdev2', '--userspace'] : [])],
    { retry: true, operation, deviceTool: 'pymobiledevice3', ...options })
      : adb(['exec-out', 'screencap', '-p'], { retry: true, operation, ...options }),
    screenrecord: (file, seconds, lifetime, options) => {
      if (ios || !recordingDevicePath.test(file)) throw Error('invalid recording path or platform');
      return shellResult(['sh', '-c', androidRecordingScript, 'res-screenrecord', file, String(seconds), String(lifetime)], options);
    },
    recordingControl: async (file, suffix) => {
      if (ios || !recordingDevicePath.test(file) || !['stop', 'finish', 'keep'].includes(suffix)) throw Error('invalid recording control');
      return shell(['sh', '-c', 'if [ -e "$1" ] || [ -L "$1" ]; then [ -f "$1" ] && [ ! -L "$1" ]; else set -C; printf "%s" "$2" > "${1:?}"; fi',
        'res-screenrecord-control', file + '.' + (suffix === 'keep' ? 'finish' : suffix), suffix], 'screenrecord control', { timeout: 2500 });
    },
    recordingSize: async file => {
      if (ios || !recordingDevicePath.test(file)) throw Error('invalid recording path or platform');
      const result = await shellResult(['stat', '-c', '%s', file], { timeout: 2500 });
      const size = result.stdout.toString().trim();
      return result.code === 0 && !result.timedOut && /^\d+$/.test(size) && Number.isSafeInteger(Number(size)) ? Number(size) : null;
    },
    pullRecording: (file, options) => {
      if (ios || !recordingDevicePath.test(file)) throw Error('invalid recording path or platform');
      // Stream the named output into an already-open 0600 descriptor. adb pull
      // would reopen a pathname and could change its mode or follow a symlink.
      return adb(['exec-out', 'cat', file], options);
    },
    recordingLeftovers: async () => {
      if (ios) throw Error('Android recording recovery only');
      const output = await shell(['sh', '-c', androidRecordingLeftoversScript, 'res-screenrecord-leftovers'], 'recording leftovers', { timeout: 2500 });
      return output.trim() ? output.trim().split(/\r?\n/) : [];
    },
    removeRecording: async file => {
      if (ios || !recordingDevicePath.test(file)) throw Error('invalid recording recovery path');
      const output = await shell(['sh', '-c', androidRemoveRecordingScript, 'res-screenrecord-recover', file], 'recording leftover removal', { timeout: 8000 });
      return output.trim() === 'REMOVED';
    },
    iosLog: (name, pid, options) => pmd(['syslog', 'live', '--process-name', name, '--pid', String(pid)], options),
    iosSystemLog: options => pmd(['syslog', 'live', '--format', 'json'], options),
    iosCleanupLog: options => pmd(['syslog', 'live', '--format', 'json', '--match', 'TTK_CLEANUP'], options),
    iosRegionLog: (pid, options) => pmd(['syslog', 'live', '--format', 'json', '--match', 'TTK_REGION',
      ...(pid === undefined ? [] : ['--pid', String(pid)])], options),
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
        cellular: await safely(async () => binary(await read('mobile_data'))),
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
        cellular: ['svc', 'data'],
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
