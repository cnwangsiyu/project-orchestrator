import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { readRegularFile, replaceRegularFile } from './shared-file.mjs';
import { MODELHUB_MODEL, MODELHUB_TURNS, MODELHUB_UPSTREAM } from './responses-proxy-account.mjs';

const marker = '# Managed by codex-worker modelhub-setup';
const canBind = port => new Promise(resolve => {
  const server = net.createServer();
  server.once('error', () => resolve(false));
  server.listen({ port, host: '127.0.0.1', exclusive: true }, () => server.close(() => resolve(true)));
});

export async function setupModelhub(opts, registry, userHome) {
  const prev = registry.modelhub;
  if (prev && prev.kind !== 'modelhub') throw Error('account modelhub already belongs to another provider');
  const home = path.resolve(opts.home ?? prev?.home ?? path.join(userHome, '.codex-modelhub'));
  if (Object.entries(registry).some(([name, profile]) => name !== 'modelhub' && path.resolve(profile.home) === home)
    || home === path.join(userHome, '.codex')) throw Error('ModelHub needs a dedicated account home');
  const envFile = path.resolve(opts['modelhub-env-path'] ?? prev?.envFile ?? path.join(home, 'modelhub.env'));
  if (!envFile.startsWith(home + path.sep)) throw Error('ModelHub credential file must be inside its dedicated account home');
  const maxTurns = Number(opts['max-turns'] ?? prev?.maxTurns ?? MODELHUB_TURNS);
  if (!Number.isSafeInteger(maxTurns) || maxTurns < 1) throw Error('--max-turns must be a positive integer');
  const reserved = new Set([47321]);
  for (const [name, profile] of Object.entries(registry)) {
    if (name === 'modelhub') continue;
    reserved.add(Number(new URL(profile.hub).port));
    if (profile.searchPort) reserved.add(Number(profile.searchPort));
  }
  const port = async (requested, existing) => {
    if (requested == null && existing) requested = existing;
    if (requested != null) {
      const n = Number(requested);
      if (!Number.isInteger(n) || n < 1024 || n > 65535 || reserved.has(n)
        || (n !== Number(existing) && !await canBind(n))) throw Error('requested ModelHub port is unavailable');
      reserved.add(n);
      return n;
    }
    for (let n = 47322; n <= 65535; n++) {
      if (!reserved.has(n) && await canBind(n)) {
        reserved.add(n);
        return n;
      }
    }
    throw Error('no free ModelHub loopback port');
  };
  const hubPort = await port(opts.port, prev && new URL(prev.hub).port);
  const searchPort = await port(opts['search-port'], prev?.searchPort);
  const profile = { kind: 'modelhub', home, hub: `ws://127.0.0.1:${hubPort}`, searchPort,
    upstream: MODELHUB_UPSTREAM, models: [MODELHUB_MODEL], envFile, maxTurns };
  fs.mkdirSync(home, { mode: 0o700, recursive: true });
  if (fs.realpathSync(home) !== home) throw Error('ModelHub account home must resolve to its own directory');
  const config = path.join(home, 'config.toml');
  const desired = `${marker}
model = "${MODELHUB_MODEL}"
model_provider = "modelhub"
model_context_window = 1000000
model_auto_compact_token_limit = 240000
allow_login_shell = false

[shell_environment_policy]
exclude = ["MODELHUB_AK"]

[model_providers.modelhub]
name = "ModelHub"
base_url = "http://127.0.0.1:${searchPort}/"
wire_api = "responses"

[sandbox_workspace_write]
network_access = true
`;
  let existing;
  try { existing = readRegularFile(config).toString('utf8'); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (existing !== undefined && !existing.startsWith(marker + '\n'))
    throw Error('ModelHub account already has an unmanaged config.toml');
  if (existing !== desired) replaceRegularFile(config, desired, { exclusive: existing === undefined });
  return profile;
}
