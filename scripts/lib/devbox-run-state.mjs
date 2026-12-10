const statuses = { slotWaitAdmission: 'acquiring', sourceTransferIn: 'preparing', inputPreparation: 'preparing',
  remoteCommand: 'running', artifactCollection: 'collecting', transferOut: 'transferring', cleanup: 'returning' };

export function runState(publish, clock = Date.now) {
  let current = {}, transitions = [];
  const update = fields => {
    const at = new Date(clock()).toISOString();
    if (fields.phase && fields.phase !== current.phase) {
      current.phaseStartedAt = at;
      transitions = [...transitions, { phase: fields.phase, at }].slice(-32);
    }
    current = { ...current, ...fields, updatedAt: at, transitions };
    const preparingSec = current.admittedAt && !current.commandStartedAt
      ? Math.max(0, (clock() - Date.parse(current.admittedAt)) / 1000) : 0;
    publish({ ...current, preparingSec, preparationOverMinute: preparingSec > 60 });
  };
  return {
    update,
    phase: phase => update({ phase, status: statuses[phase] }),
    admitted: slot => update({ slot, admittedAt: new Date(clock()).toISOString(), commandStartedAt: null }),
    started: () => update({ commandStartedAt: new Date(clock()).toISOString() }),
    heartbeat: () => update({}),
  };
}
