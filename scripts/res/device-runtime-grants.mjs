// install -g asks PackageManager for every declared runtime permission. Some OEMs
// leave a user-0 runtime grant or its corresponding app-op more restrictive.
// Never derive special-access operations from arbitrary manifest strings.
const ops = {
  CAMERA: 'CAMERA', RECORD_AUDIO: 'RECORD_AUDIO', READ_CONTACTS: 'READ_CONTACTS', WRITE_CONTACTS: 'WRITE_CONTACTS',
  READ_CALENDAR: 'READ_CALENDAR', WRITE_CALENDAR: 'WRITE_CALENDAR', POST_NOTIFICATIONS: 'POST_NOTIFICATION',
  ACCESS_FINE_LOCATION: 'FINE_LOCATION', ACCESS_COARSE_LOCATION: 'COARSE_LOCATION', ACTIVITY_RECOGNITION: 'ACTIVITY_RECOGNITION',
  BLUETOOTH_CONNECT: 'BLUETOOTH_CONNECT', BLUETOOTH_SCAN: 'BLUETOOTH_SCAN', BODY_SENSORS: 'BODY_SENSORS',
  BLUETOOTH_ADVERTISE: 'BLUETOOTH_ADVERTISE', NEARBY_WIFI_DEVICES: 'NEARBY_WIFI_DEVICES',
  READ_PHONE_STATE: 'READ_PHONE_STATE', READ_PHONE_NUMBERS: 'READ_PHONE_NUMBERS', CALL_PHONE: 'CALL_PHONE',
  READ_CALL_LOG: 'READ_CALL_LOG', WRITE_CALL_LOG: 'WRITE_CALL_LOG', ANSWER_PHONE_CALLS: 'ANSWER_PHONE_CALLS',
  READ_SMS: 'READ_SMS', SEND_SMS: 'SEND_SMS', RECEIVE_SMS: 'RECEIVE_SMS', RECEIVE_MMS: 'RECEIVE_MMS',
  RECEIVE_WAP_PUSH: 'RECEIVE_WAP_PUSH', GET_ACCOUNTS: 'GET_ACCOUNTS', USE_SIP: 'USE_SIP',
  READ_EXTERNAL_STORAGE: 'READ_EXTERNAL_STORAGE', WRITE_EXTERNAL_STORAGE: 'WRITE_EXTERNAL_STORAGE',
  READ_MEDIA_IMAGES: 'READ_MEDIA_IMAGES', READ_MEDIA_VIDEO: 'READ_MEDIA_VIDEO', READ_MEDIA_AUDIO: 'READ_MEDIA_AUDIO',
};

function runtime(dump, bundle) {
  const blocks = dump.split(/(?=^  Package \[)/m);
  const app = blocks.find(block => block.startsWith(`  Package [${bundle}] (`));
  if (!app) return null;
  const requested = app.match(/^    requested permissions:\s*\n((?:      [\w.]+\s*\n)*)/m)?.[1];
  const user = app.split(/^    User (?=\d+:)/m).slice(1).find(block => block.startsWith('0:'));
  const permissions = user?.match(/^      runtime permissions:[^\n]*\n((?:        [^\n]+(?:\n|$))*)/m)?.[1];
  if (!requested || !permissions) return null;
  const declared = new Set(requested.trim().split(/\s+/));
  return new Map([...permissions.matchAll(/^        ([\w.]+): granted=(true|false)\b/gm)]
    .filter(([, name]) => declared.has(name)).map(([, name, state]) => [name, state === 'true']));
}

export async function androidRuntimeGrants(bundle, command) {
  const read = async () => runtime(await command(['dumpsys', 'package', bundle]) ?? '', bundle);
  const initial = await read(), receipt = { method: 'install -g', granted: [], appops: [], unverified: [] };
  if (!initial) return { ...receipt, readback: 'UNVERIFIED' };
  // Android accepts background location/sensor grants only after their foreground grants.
  const background = name => Number(name.includes('BACKGROUND'));
  for (const [name, granted] of [...initial].sort(([a], [b]) => background(a) - background(b))) {
    if (!granted) await command(['pm', 'grant', '--user', '0', bundle, name]);
  }
  const current = [...initial.values()].every(Boolean) ? initial : await read();
  for (const [name] of initial) {
    if (!current?.get(name)) { receipt.unverified.push(name); continue; }
    receipt.granted.push(name);
    const op = name.startsWith('android.permission.') && ops[name.slice('android.permission.'.length)];
    if (!op || op.endsWith('_LOCATION') && !current.get('android.permission.ACCESS_BACKGROUND_LOCATION')) continue;
    const args = ['--user', '0', bundle, op];
    const hasAllow = async () => new RegExp('(?:^|\\n)' + op + ': allow(?:[;\\s]|$)').test(await command(['cmd', 'appops', 'get', ...args]) ?? '');
    if (!await hasAllow()) {
      await command(['cmd', 'appops', 'set', ...args, 'allow']);
      if (!await hasAllow()) { receipt.unverified.push(op); continue; }
    }
    receipt.appops.push(op);
  }
  return { ...receipt, readback: receipt.unverified.length ? 'UNVERIFIED' : 'VERIFIED' };
}
