export const CONTEXT_MODES = Object.freeze(['default', 'large']);

// Keep this below the observed CLI override ceiling and above the default
// compaction point. This is a client budget, not a backend variant or quota tier.
export function traeContextWindow(kind, model, mode) {
  return mode === 'large' && kind === 'trae' && typeof model === 'string' && model.toLowerCase() === 'gpt-6.2-sol' ? 600000 : undefined;
}
