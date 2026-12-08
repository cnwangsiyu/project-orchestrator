const settings = new Set(['http_proxy', 'global_http_proxy_host', 'global_http_proxy_port',
  'global_http_proxy_exclusion_list', 'global_proxy_pac_url', 'private_dns_mode', 'private_dns_specifier',
  'always_on_vpn_app', 'always_on_vpn_lockdown']);

module.exports = ({ args, s, save, out, error }) => {
  const always = s.netroute ?? {};
  if (args[0] !== '-s' || args[1] !== 'FAKEANDROID') return false;
  const [,, verb, request, selector] = args;
  if (verb === 'reverse' || verb === 'forward') {
    const rows = always[verb] ?? [];
    if (request === '--list') out(rows.join('\n'));
    else if (request === '--remove') {
      if (!always.keepTunnel) {
        always[verb] = rows.filter(row => {
          const [transport, local] = row.split(' ');
          return (verb === 'forward' && transport !== 'FAKEANDROID') || local !== selector;
        });
        s.netroute = always; save();
      }
    } else error('unexpected tunnel command');
    return true;
  }
  if (verb !== 'shell' || !request) return false;
  if (request.startsWith("printf '%s\\t%s\\n'")) {
    const keys = [...request.matchAll(/printf '%s\\t%s\\n' '([^']+)'/g)].map(match => match[1]);
    for (const key of keys) {
      if (!settings.has(key)) error('unexpected settings read');
      out(`${key}\t${always.unreadable?.includes(key) ? 'UNVERIFIED' : always.settings?.[key] ?? 'null'}`);
    }
    return true;
  }
  const words = [...request.matchAll(/'([^']*)'/g)].map(match => match[1]);
  if (words.join(' ') === 'dumpsys connectivity') {
    out(always.connectivity ?? 'Active default network: 101\nCurrent Networks:\n  NetworkAgentInfo{network{101} lp{{InterfaceName: wlan0 Routes: []}} nc{[ Transports: WIFI Capabilities: INTERNET]}}\nNetwork Requests:');
    return true;
  }
  if (words[0] !== 'settings') return false;
  const [operation, , key, value] = words.slice(words[1] === '--user' ? 3 : 1);
  if (!settings.has(key)) return false;
  const config = always.settings ??= {};
  if (operation === 'get') {
    if (always.unreadable?.includes(key)) error('fixture settings read failure');
    out(config[key] ?? 'null');
  } else if (operation === 'put' && key === 'http_proxy') {
    if (always.rejectReset && value === ':0') { out('Error: reset rejected'); return true; }
    config[key] = value;
    if (value === ':0') {
      // Simulate a separate running proxy, which settings delete alone never resets.
      always.activeGlobal = null;
    } else {
      [config.global_http_proxy_host, config.global_http_proxy_port] = value.split(':');
      always.activeGlobal = value;
    }
    s.netroute = always; save();
  } else if (operation === 'delete') {
    delete config[key]; s.netroute = always; save();
  } else error('unexpected settings command');
  return true;
};
