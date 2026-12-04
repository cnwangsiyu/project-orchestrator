export const TRAE_QUEUE_FRESH_MS = 10 * 60_000;
export const TRAE_PROBE_INSTANT_MS = 10_000;

export const freshTraeQueueTime = (t, now) =>
  Number.isFinite(t) && t <= now && now - t <= TRAE_QUEUE_FRESH_MS;

// Retained, already-normalized snapshots can still carry the old 30-minute TTL.
export const traeQueueValue = (observation, now) =>
  observation?.status === 'KNOWN' && freshTraeQueueTime(observation.sampledAt, now)
    ? observation.value : null;
