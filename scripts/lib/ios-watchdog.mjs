export const watchdogCode = 0x8badf00d;
export const watchdogSignature = /\b0x8badf00d\b/i;

export function watchdogTargetPid(cause, bundle) {
  const targets = [...cause.matchAll(/\bapp<([\w.-]+)(?:\([\w-]+\))?>:([1-9]\d{0,9})\b/g)];
  if (targets.length && targets.every(([, id, pid]) => id === bundle && pid === targets[0][2])) return Number(targets[0][2]);
}

// Retain only Apple's named event and thermal fields, never the explanation
// (which can contain process paths, identifiers and the full scene context).
export function watchdogDetails(text) {
  const event = text.match(/\bWatchdogEvent:[ \t]*([\w-]+)\b/i)?.[1]?.toLowerCase()
    ?? text.match(/\b([\w-]+) watchdog transgression\b/i)?.[1]?.toLowerCase();
  const state = text.match(/\bThermal State:[ \t]*(nominal|fair|serious|critical)\b/i)?.[1]?.toLowerCase();
  const level = text.match(/\bThermal Level:[ \t]*([0-9])\b/i)?.[1];
  return {
    ...(/^(?:scene-create|scene-update|process-launch|process-exit|suspend|resume)$/.test(event) && { event }),
    ...((state || level !== undefined) && { thermal: { ...(state && { state }), ...(level !== undefined && { level: Number(level) }) } }),
  };
}
