// Raw client configuration ceilings from TRAE model/list and the Codex lane
// catalogs. Unknown models and Cursor retain provider defaults; do not guess.
const contexts = groups => Object.fromEntries(groups.flatMap(([window, models]) =>
  models.split(' ').map(model => [model, window])));
const personal = contexts([[872000, 'gpt-6.2-sol gpt-6.2-astra gpt-6.1-terra gpt-6.1-sol gpt-6-astra gpt-6-sol gpt-6-luna gpt-5.6-luna']]);
const windows = {
  trae: contexts([
    [1000000, 'gpt-6.2-sol gpt-6.2-astra deepseek-v4.1-flash deepseek-v4-pro glm-5.4 seed-code-ultrafast seed-evolving'],
    [800000, 'gpt-6.1-sol gpt-6-astra gpt-5.6-sol gpt-5.6-terra gpt-5.6-luna'],
    [200000, 'seed-2.1-pro-0915 seed-2.1-turbo seed-dogfooding-2.0'],
    [116000, 'seed-code'],
  ]),
  ttadk: { ...personal, ...contexts([
    [1048576, 'gemini-4-neon gemini-4-hydrogen'],
    [1000000, 'gpt-6.2-sol gpt-6.1-sol gpt-5.6-terra deepseek-v4.1-flash deepseek-v4-pro-0813 deepseek-v4-flash-0731 glm-5.3 glm-5.3-flash kimi-k3'],
    [872000, 'gpt-5.6-sol'],
    [272000, 'gpt-5.4 gpt-5.5'],
    [262144, 'kimi-k2.5'],
  ]) },
  modelhub: contexts([[1000000, 'gpt-6.2-sol']]),
  chatgpt: personal,
};

export function workerContextPolicy(kind, model) {
  const row = Object.hasOwn(windows, kind) ? windows[kind] : null;
  let id = typeof model === 'string' ? model.toLowerCase() : '';
  if (kind === 'trae') {
    id = id.replace(/^doubao-/, '').replace(/^seed-2\.1-pro$/, 'seed-2.1-pro-0915');
  }
  const window = row && Object.hasOwn(row, id) ? row[id] : undefined;
  // Reserve 10% of the raw window (providers generally expose 95% as effective).
  return window === undefined ? {} : {
    model_context_window: window,
    model_auto_compact_token_limit: Math.min(240000, Math.floor(window * 0.9)),
  };
}
