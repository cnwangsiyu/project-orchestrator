// Bound argument count independently of retained history size.
export function extrema(rows, value) {
  let min = Infinity, max = -Infinity;
  for (const row of rows) { const n = value(row); if (Number.isFinite(n)) { min = Math.min(min, n); max = Math.max(max, n); } }
  return { min: min === Infinity ? null : min, max: max === -Infinity ? null : max };
}

export async function collectReviewSection(name, errors, collect) {
  try { return await collect(); }
  catch (error) { errors[name] = String(error.message).split('\n')[0]; return null; }
}
