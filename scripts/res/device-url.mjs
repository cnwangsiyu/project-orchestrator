// Reject schemes that invoke an OS indirection or describe a local/inline payload.
const blocked = new Set(['about', 'android-app', 'blob', 'content', 'data', 'file', 'intent', 'javascript']);

export function normalizeUrlScheme(value) {
  if (typeof value !== 'string' || !/^[a-z][a-z0-9+.-]{0,119}$/i.test(value)) return null;
  const scheme = value.toLowerCase();
  return blocked.has(scheme) ? null : scheme;
}

export function ownedUrlScheme(value) {
  if (typeof value !== 'string' || value.length > 4096 || /[\s\x00-\x1f\x7f\\]/u.test(value)) return null;
  const colon = value.indexOf(':');
  if (colon < 1 || colon === value.length - 1) return null;
  const scheme = normalizeUrlScheme(value.slice(0, colon));
  if (!scheme) return null;
  try {
    const url = new URL(value);
    return url.protocol === scheme + ':' && !url.username && !url.password ? scheme : null;
  } catch { return null; }
}
