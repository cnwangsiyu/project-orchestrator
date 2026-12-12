// Keep a small, time-bounded window; older hosts' peak-only records can seed
// the window, but must not keep an outlier alive indefinitely.
const windowMs = 14 * 86400_000;
const positive = value => Number.isFinite(value) && value > 0;

export function recentUsage(rows, now = Date.now()) {
  return (Array.isArray(rows) ? rows : []).filter(row => Number.isFinite(row?.at)
    && now - row.at >= 0 && now - row.at <= windowMs
    && (positive(row.cores) || positive(row.memory)))
    .toSorted((a, b) => a.at - b.at).slice(-21);
}

export function usageP75(rows, now = Date.now()) {
  const samples = recentUsage(rows, now);
  const percentile = name => {
    const values = samples.map(row => row[name]).filter(positive).sort((a, b) => a - b);
    return values[Math.ceil(values.length * 0.75) - 1];
  };
  return { cores: percentile('cores'), memory: percentile('memory') };
}
