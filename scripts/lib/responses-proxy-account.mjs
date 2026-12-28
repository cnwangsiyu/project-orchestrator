import path from 'node:path';

export const MODELHUB_MODEL = 'gpt-6.2-sol';
export const MODELHUB_UPSTREAM = 'https://aidp-i18ntt-sg.tiktok-row.net/api/modelhub/online/unified/v1';
export const MODELHUB_TURNS = 3;
export const PROXY_PATH = 'search-proxy.log';
export const proxyUrl = profile => profile?.searchPort && ['ttadk', 'modelhub'].includes(profile.kind)
  ? `http://127.0.0.1:${profile.searchPort}` : null;
export const proxyArgs = (script, profile) => [
  path.join(path.dirname(script), 'ttadk-search-proxy.mjs'),
  '--port', String(profile.searchPort), '--upstream', profile.upstream ?? 'https://llmbox-global.byteintl.net',
  '--log', path.join(profile.home, PROXY_PATH),
  ...(profile.kind === 'modelhub' ? ['--modelhub', '--modelhub-env-path', profile.envFile] : []),
];
