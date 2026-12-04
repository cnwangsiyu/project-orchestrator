// Provider quota names can arrive before modelQuotas includes their catalog ID.
const aliases = Object.freeze({
  gpt_6: 'gpt-6-astra',
  gpt_6_1: 'gpt-6.1-sol',
  gpt_6_2: 'gpt-6.2-sol',
  gpt_6_2_astra: 'gpt-6.2-astra',
});

export const traeQuotaBucket = model => Object.entries(aliases).find(([, id]) => id === model)?.[0] ?? model;

export function normalizeTraeDaily(daily) {
  if (!daily || typeof daily !== 'object' || Array.isArray(daily)) return {};
  const normalized = {};
  for (const [id, bucket] of Object.entries(daily)) {
    const model = aliases[id] ?? id;
    // Explicit catalog mappings take precedence over a fallback alias.
    if (model === id || !Object.hasOwn(daily, model)) normalized[model] = bucket;
  }
  return normalized;
}
