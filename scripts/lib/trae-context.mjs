export const CONTEXT_MODES = Object.freeze(['default', 'large']);

// Retain the old route flag's admission contract; the lane policy sets the
// actual window and auto-compact threshold whether the flag is present or not.
export const supportsLegacyLargeContext = (kind, model) => kind === 'trae'
  && typeof model === 'string' && model.toLowerCase() === 'gpt-6.2-sol';
