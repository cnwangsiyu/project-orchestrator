// Public installed identity only; no app data, profiles or signing material.
export function installedProofIdentity(app, signing) {
  return {
    bundle: app.bundle, name: app.name, version: app.version, url: app.url,
    team: signing.team, applicationId: signing.applicationId,
    ...(signing.container && { container: signing.container }),
  };
}

export function verifiableInstallIdentity(identity) {
  return typeof identity.url === 'string' && /^(?:file:\/\/)?\/[^\s]/.test(identity.url)
    && /^[A-Z0-9]{10}$/.test(identity.team ?? '')
    && /^[A-Z0-9]{10}\./.test(identity.applicationId ?? '')
    && identity.applicationId.endsWith('.' + identity.bundle);
}

export function matchesInstallProof(proof, identity) {
  return proof?.schema === 1 && /^[a-f0-9]{64}$/.test(proof.sha256 ?? '')
    && typeof proof.cardId === 'string' && typeof proof.project === 'string' && typeof proof.task === 'string'
    && verifiableInstallIdentity(identity) && JSON.stringify(proof.identity) === JSON.stringify(identity);
}

export function versionAtLeast(candidate, original) {
  const parse = value => /^(\d+(?:\.\d+)*)\/(\d+)$/.exec(value ?? '');
  const next = parse(candidate), previous = parse(original);
  if (!next || !previous || BigInt(next[2]) < BigInt(previous[2])) return false;
  const a = next[1].split('.').map(BigInt), b = previous[1].split('.').map(BigInt);
  for (let index = 0; index < Math.max(a.length, b.length); index++) {
    const left = a[index] ?? 0n, right = b[index] ?? 0n;
    if (left !== right) return left > right;
  }
  return true;
}
