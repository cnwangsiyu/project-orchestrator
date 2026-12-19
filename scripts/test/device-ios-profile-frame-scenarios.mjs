import '../lib/suite-direct-hint.mjs';
import assert from 'node:assert/strict';
import { iosProfileFrameClearance } from '../res/device-ios-permission-frame.mjs';

const frame = (homeInk, profileInk, homeBar = 0, profileBar = 0) => {
  const anchors = [
    { label: 'home', x: 0.10, y: 0.949, width: 0.07, height: 0.01, luma: { ink: homeInk, background: homeBar } },
    { label: 'profile', x: 0.90, y: 0.949, width: 0.08, height: 0.01, luma: { ink: profileInk, background: profileBar } },
  ];
  return { anchors, rows: anchors.map(({ label, x, y, height }) => ({ text: label, x, y, height })) };
};
const point = { x: 0.90, y: 0.949 };
const assess = input => iosProfileFrameClearance(input, point);

// Lowest measured normal Profile P95 versus the locally dimmed rail.
const normal = frame(246, 231);
assert.deepEqual(assess(normal), { status: 'CLEAR', tabBar: [
  { label: 'home', minimumContrast: 238, maxBackground: 16, ink: 246, background: 0, contrast: 246, status: 'PASS' },
  { label: 'profile', minimumContrast: 226, maxBackground: 16, ink: 231, background: 0, contrast: 231, status: 'PASS' },
] });
assert.equal(assess(frame(246, 231, 8, 5)).status, 'CLEAR');
for (const [input, outcomes] of [
  [frame(231, 219), ['FAIL', 'FAIL']], // measured 6% dim control
  [frame(120, 120), ['FAIL', 'FAIL']],
  [frame(246, 231, 9, 0), ['FAIL', 'PASS']],
  [frame(246, 231, 0, 6), ['PASS', 'FAIL']],
  [frame(246, 255, 0, 17), ['PASS', 'FAIL']], // high contrast cannot prove a dark rail
  [frame(246, '231'), ['PASS', 'UNVERIFIED']],
]) {
  const verdict = assess(input);
  assert.equal(verdict.status, 'DVT_PROFILE_SCRIM_UNVERIFIED');
  assert.deepEqual(verdict.tabBar.map(row => row.status), outcomes);
}
for (const anchors of [normal.anchors.slice(0, 1), [...normal.anchors, normal.anchors[1]]]) {
  const verdict = assess({ ...normal, anchors });
  assert.equal(verdict.status, 'DVT_PROFILE_TARGET_UNVERIFIED');
  assert.equal(verdict.tabBar[1].status, 'UNVERIFIED');
}
assert.equal(iosProfileFrameClearance(normal, { ...point, x: 0.81 }).status, 'DVT_PROFILE_TARGET_UNVERIFIED');
assert.equal(assess({ ...normal, rows: [...normal.rows,
  { text: 'Updates to our Terms', x: 0.5, y: 0.42, height: 0.02 },
  { text: 'OK', x: 0.5, y: 0.65, height: 0.02 },
] }).status, 'DVT_IN_APP_MODAL_VISIBLE');
