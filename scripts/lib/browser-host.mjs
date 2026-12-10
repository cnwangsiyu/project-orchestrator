export const browserCategories = ['browser', 'ui-browser'];
export const mainMiniHostname = 'Bytedances-Mac-mini-main.local';

export const isBrowserHost = host => host === 'mini';
export const isBrowserHostMachine = (host, hostname) => isBrowserHost(host)
  && hostname.toLowerCase().replace(/\.local$/, '') === mainMiniHostname.toLowerCase().replace(/\.local$/, '');

// Runtime readiness alone does not prove which browser machine was attached.
// Only this harness supplies and verifies the target machine's loopback page.
export const supportsBrowserHostProof = (host, account, candidate) => isBrowserHost(host)
  && account?.kind === 'claude' && candidate.harness === 'claude-bg';
