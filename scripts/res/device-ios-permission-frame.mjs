const titles = {
  'local-network': 'would like to find and connect to devices on your local network',
  camera: 'would like to access the camera',
  microphone: 'would like to access the microphone',
  notifications: 'would like to send you notifications',
  bluetooth: 'would like to use bluetooth',
};
const tidy = text => text.replace(/[“”]/g, '"').replace(/’/g, "'").replace(/\s+/g, ' ').trim();
const modalControl = /local networks?|allow .?tiktok m-staff|(?:^|\s)(?:don't allow|allow|cancel|ok|not now)(?:$|\s)|^(?:continue|agree|confirm|close|delete|pay|subscribe|sign out|允许|不允许|取消|继续|同意|关闭|确认)$/;
const unit = value => Number.isFinite(value) && value >= 0 && value <= 1;
const validClearanceRow = row => typeof row?.text === 'string' && row.text.length <= 256
  && [row.x, row.y, row.height].every(unit) && row.height > 0;

// Require the qualified M-Staff surface, not just the absence of recognized alert text.
export function iosMStaffClearSurface(rows) {
  if (!Array.isArray(rows) || rows.length > 96 || !rows.every(row => row && typeof row.text === 'string'
    && [row.x, row.y, row.height].every(value => Number.isFinite(value) && value >= 0 && value <= 1))) return false;
  const rowsWithText = rows.map(row => ({ ...row, text: tidy(row.text).toLowerCase() }));
  const panel = rowsWithText.filter(row => row.x >= 0.15 && row.x <= 0.85 && row.y >= 0.18 && row.y <= 0.83);
  if (panel.some(({ text }) => modalControl.test(text))) return false;
  const top = rowsWithText.filter(row => row.y >= 0.045 && row.y <= 0.16).map(row => row.text).join(' ');
  const tabs = rowsWithText.filter(row => row.y >= 0.89 && row.y <= 0.98).map(row => row.text).join(' ');
  return /\bfor you\b/.test(top) && /\bhome\b/.test(tabs) && /\b(?:inbox|profile)\b/.test(tabs);
}

// iOS asks how to share contacts on a full page run by its own hidden app and
// hosted by SpringBoard. It is not an alert element, so WDA's alert endpoint
// finds nothing. Its process can outlive the page, so match the page's own text.
export const iosContactsPage = { kind: 'contacts-access', owner: 'com.apple.ContactsUI.LimitedAccessPromptView',
  executable: /\/Applications\/LimitedAccessPromptView\.app\/LimitedAccessPromptView$/ };
const contactsPageText = /how do you want to share contacts|share all \d+ contacts?|allow selected contacts?|allow access to \d+ contacts?|no contacts selected|你要如何共享联系人|共享所有\s*\d+\s*位联系人|允许所选联系人|允许访问\s*\d+\s*位联系人/;
export function iosContactsPageFrame(rows) {
  if (!Array.isArray(rows) || !rows.length || rows.length > 96 || !rows.every(validClearanceRow)) return 'UNREADABLE';
  const text = tidy([...rows].sort((a, b) => a.y - b.y || a.x - b.x).map(row => row.text).join(' ')).toLowerCase();
  return contactsPageText.test(text) ? 'SHOWN' : iosMStaffClearSurface(rows) ? 'CLEAR' : 'NOT_RECOGNIZED';
}

// Only corroborates a fresh WDA no-alert response; never proves focus or authorizes input.
export function iosAlertFrameClearance(rows, { alertTitle, alertText, button }) {
  const normalize = value => tidy(value).normalize('NFKC').toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const title = normalize(alertTitle ?? ''), control = normalize(button ?? '');
  if (!title || !control || !Array.isArray(rows) || !rows.length || rows.length > 96
    || !rows.every(validClearanceRow)) return { status: 'DVT_FRAME_OCR_UNVERIFIED' };
  const ordered = [...rows].sort((a, b) => a.y - b.y || a.x - b.x).map(row => ({ ...row, text: normalize(row.text) }));
  const recognized = ordered.map(row => row.text).filter(Boolean).join(' ');
  if (!recognized) return { status: 'DVT_FRAME_OCR_UNVERIFIED' };
  const contains = (line, phrase) => ` ${line} `.includes(` ${phrase} `);
  // Vision often splits a permission title at a line break. A distinctive
  // fragment or a recognizable control is enough to withhold clearance.
  const fragments = (text, size, min) => {
    const words = text.split(' ');
    return words.slice(size - 1).map((_, i) => words.slice(i, i + size).join(' ')).filter(fragment => fragment.length >= min);
  };
  const body = normalize((alertText ?? '').split('\n').slice(1).join(' '));
  if ([title, control, ...fragments(title, 3, 12), ...fragments(body, 4, 18)].some(phrase => contains(recognized, phrase))) {
    return { status: 'TAPPED_ALERT_TEXT_VISIBLE' };
  }
  // This advisory label is only emitted for the recognized Terms panel.
  const panel = ordered.filter(row => row.x >= 0.35 && row.x <= 0.65 && row.y >= 0.25 && row.y <= 0.75);
  const terms = panel.find(row => row.text === 'updates to our terms');
  const modal = terms && panel.some(row => row.text === 'ok' && row.y > terms.y);
  return { status: 'CLEAR', ...(modal && { nextSurface: 'in-app-modal' }) };
}

// This proof is calibrated only for the M-Staff dark tab rail. It does not
// identify the app or system alerts; the controller proves those separately.
export function iosProfileFrameClearance(frame, point) {
  const { rows, anchors } = frame ?? {};
  if (!Array.isArray(rows) || !rows.length || rows.length > 96 || !rows.every(validClearanceRow)
    || !Array.isArray(anchors) || anchors.length > 96) return { status: 'DVT_FRAME_OCR_UNVERIFIED' };
  const namedAnchor = label => {
    const byLabel = anchors.filter(row => row?.label === label);
    if (byLabel.length !== 1) return;
    const row = byLabel[0];
    if ([row.x, row.y, row.width, row.height].every(unit) && row.y > 0.91 && row.y < 0.98
      && row.width > 0 && row.height > 0) return row;
  };
  const home = namedAnchor('home'), profile = namedAnchor('profile');
  const sample = (label, luma, minimumContrast) => {
    const maxBackground = 16;
    const gray = value => Number.isInteger(value) && value >= 0 && value <= 255;
    const limits = { label, minimumContrast, maxBackground };
    if (!gray(luma?.ink) || !gray(luma?.background)) return { ...limits, status: 'UNVERIFIED' };
    const { ink, background } = luma, contrast = ink - background;
    return { ...limits, ink, background, contrast, status: contrast >= minimumContrast && background <= maxBackground ? 'PASS' : 'FAIL' };
  };
  // Ten retained normal rails read Home 246 and Profile 231–234. A 6%
  // dimmed control read 231/219. Preserve the dark-rail bound as well.
  const tabBar = [sample('home', home?.luma, 238), sample('profile', profile?.luma, 226)];
  const result = status => ({ status, tabBar });
  const panel = rows.filter(row => row.x >= 0.15 && row.x <= 0.98 && row.y >= 0.18 && row.y <= 0.98);
  if (panel.some(({ text }) => {
    const normalized = tidy(text).normalize('NFKC').toLowerCase();
    return modalControl.test(normalized) || normalized === 'updates to our terms';
  })) return result('DVT_IN_APP_MODAL_VISIBLE');
  if (!home || !profile || home.x >= 180 / 828 || profile.x <= 680 / 828 || profile.x >= 805 / 828
    || Math.abs(home.y - profile.y) >= 20 / 1792) return result('DVT_PROFILE_TARGET_UNVERIFIED');
  if (point && (!unit(point.x) || !unit(point.y) || Math.abs(point.x - profile.x) > profile.width / 2
    || Math.abs(point.y - profile.y) > profile.height / 2)) return result('DVT_PROFILE_TARGET_UNVERIFIED');
  return result(tabBar.every(row => row.status === 'PASS') ? 'CLEAR' : 'DVT_PROFILE_SCRIM_UNVERIFIED');
}

// Advisory only: pixels don't identify SpringBoard or prove native lock state.
// Match the exact owner's standard title and a single deny/grant row. Never
// export surrounding text or coordinates, and never use this result for input.
export function iosPermissionFrame(rows, appName) {
  if (!Array.isArray(rows) || rows.length < 3 || rows.length > 32 || !rows.every(row => row
    && typeof row.text === 'string' && row.text.length > 0 && row.text.length <= 256
    && [row.x, row.y, row.height].every(Number.isFinite) && row.x >= 0.13 && row.x <= 0.87 && row.y >= 0.23 && row.y <= 0.77
    && row.height >= 0.008 && row.height <= 0.06)) return;
  const sorted = [...rows].sort((a, b) => a.y - b.y);
  const bottom = sorted.at(-1).y;
  const controls = sorted.filter(row => bottom - row.y < 0.018).sort((a, b) => a.x - b.x);
  if (controls.length !== 2 || controls[0].x >= 0.48 || controls[1].x <= 0.52) return;
  const buttons = controls.map(row => tidy(row.text));
  if (!buttons.includes("Don't Allow") || !buttons.includes('Allow')) return;
  const prefix = `"${tidy(appName)}" `;
  let title = '';
  for (const row of sorted.slice(0, Math.min(4, sorted.length - controls.length))) {
    if (Math.abs(row.x - 0.5) > 0.10) return;
    title += (title ? ' ' : '') + row.text;
    const normalized = tidy(title);
    if (!normalized.startsWith(prefix)) return;
    const phrase = normalized.slice(prefix.length).toLowerCase();
    const kind = Object.entries(titles).find(([, expected]) => expected === phrase)?.[0];
    if (kind) return { kind, title: title.replace(/\s+/g, ' ').trim(), buttons: controls.map(row => row.text.trim()) };
  }
}
