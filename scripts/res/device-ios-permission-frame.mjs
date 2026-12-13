const titles = {
  'local-network': 'would like to find and connect to devices on your local network',
  camera: 'would like to access the camera',
  microphone: 'would like to access the microphone',
  notifications: 'would like to send you notifications',
  bluetooth: 'would like to use bluetooth',
};
const tidy = text => text.replace(/[“”]/g, '"').replace(/’/g, "'").replace(/\s+/g, ' ').trim();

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
