import { readProjectAliases } from './project-aliases.mjs';
import { findDecision, isRouteDecision, nameMatches, routedSeat, compareLaunch } from './global-rules.mjs';
import { rulesAcknowledgements } from './rules-acknowledgements.mjs';

export function expectsLaunchEvidence(row) {
  if (!isRouteDecision(row) || row.kindResult === 'blocked' || row.executable === false) return false;
  // Dry checks normally leave no record. A route-check probe that was logged has no launch scope, or a scratch directory as one.
  if (!Array.isArray(row.routeArgs)) return true;
  if (row.routeArgs.includes('--dry')) return false;
  if (!/^(?:R-)?route-check$/.test(row.name)) return true;
  return row.launchContract ? !/\/\.claude\/jobs\/[^/]+\/tmp\//.test(row.launchContract.taskDir ?? '')
    : row.routeArgs.some(arg => /^--(?:cwd|task-dir)(?:=|$)/.test(arg));
}

export const auditGlobalRules = ({ records, version, since, profiles = {}, ledgerRoot, shared }) => {
  const aliases = readProjectAliases(shared);
  const recent = records.filter((row) => row.t >= since && row.t <= Date.now());
  const launches = recent.filter((row) => row.kind === 'launch');
  const attributions = records.filter(row => row.kind === 'launch-attribution');
  const unrouted = recent.filter((row) => row.kind === 'unrouted').map(row => {
    const attribution = attributions.findLast(a => a.name === row.name &&
      (a.auditId ? a.auditId === row.auditId : a.launchAt === row.t));
    return attribution ? { ...row, attributedOwner: attribution.owner, attributionNote: attribution.note } : row;
  });
  const launchMismatches=recent.filter(row=>row.kind==='launch-mismatch');
  const personalQuotaWithoutOK = [], traeGPTOnSecurity = [];
  for (const launch of launches) {
    const route = Number.isFinite(launch.routeAt)
      ? records.find((row) => isRouteDecision(row) && row.t === launch.routeAt && (!launch.project||aliases.same(row.project,launch.project)) && nameMatches(launch.name, row, launch.project, aliases))
      : findDecision(records, launch.name, launch.t,launch.project??undefined,aliases);
    const mismatch=compareLaunch(launch.routed??routedSeat(route,launch.name,launch.role,launch.project,aliases),launch,profiles);
    if(mismatch&&!launchMismatches.some(r=>r.auditId?r.auditId===launch.auditId:r.t===launch.t&&r.name===launch.name))
      launchMismatches.push({...launch,kind:'launch-mismatch',...mismatch});
    if (!route&&!launch.routed) continue;
    const replacementOK=route?.approvalRef??launch.routeApprovalRef;
    const recordedOK = mismatch?.companyToPersonal?replacementOK:launch.userOK || route?.personalApproved || route?.approvalRef || records.some((row) =>
      row.kind === 'approval' && row.userOK === true && row.t <= launch.t && row.t >= route?.t && nameMatches(launch.name, row, launch.project, aliases));
    const needsPersonal = mismatch?.companyToPersonal||(route?.needsOK ?? []).some((line) => /^personal quota:/i.test(line));
    const company = launch.vendor !== 'claude' && (['ttadk', 'trae'].includes(launch.account)
      || ['ttadk', 'trae'].includes(profiles[launch.account]?.kind));
    if (needsPersonal && !company && !recordedOK) personalQuotaWithoutOK.push({ ...launch, needsOK: route?.needsOK });
    if (route?.security && (launch.account === 'trae' || profiles[launch.account]?.kind === 'trae')
      && /^gpt[- ]/i.test(launch.model ?? '')) traeGPTOnSecurity.push({ ...launch, decisionModel: route.pick?.model });
  }
  const acknowledgements = rulesAcknowledgements({ version, ledgerRoot, shared });
  const byOrchestrator = {};
  const add = (row, violation) => {
    const owner = row.attributedOwner ?? row.orchestrator ?? acknowledgements.find((ack) => aliases.same(ack.project, row.project)
      || (!row.project && typeof row.name === 'string' && row.name.startsWith(`${ack.project}-`)))?.orchestrator
      ?? row.project ?? '(unknown owner)';
    (byOrchestrator[owner] ??= []).push({ violation, name: row.name ?? null, account: row.account ?? null, model: row.model ?? null });
  };
  for (const row of unrouted) add(row, 'unrouted launch');
  for (const row of personalQuotaWithoutOK) add(row, 'personal quota without recorded user OK');
  for (const row of traeGPTOnSecurity) add(row, 'TRAE GPT launched on a security decision');
  for (const row of launchMismatches) add(row,`launch mismatch: ${row.differences.map(d=>d.field).join(', ')}${row.blocked?' (blocked; missing recorded personal approval)':''}`);
  for (const row of acknowledgements.filter((ack) => ack.current === false)) add(row, `rules-ack ${row.version ?? 'missing'} != ${version}`);
  for (const row of acknowledgements.filter(ack => ack.status === 'UNKNOWN')) add(row, 'rules-ack UNKNOWN: acknowledgement unavailable');
  const voided = new Set(records.filter(row => row.kind === 'void' && row.routeId).map(row => row.routeId));
  const launchEvidenceGaps = recent.filter(row => expectsLaunchEvidence(row) && !voided.has(row.routeId) && !launches.some(launch => {
    if (launch.routeId && row.routeId) return launch.routeId === row.routeId;
    return launch.routeAt === row.t && (!launch.project || aliases.same(launch.project, row.project))
      && nameMatches(launch.name, row, launch.project, aliases);
  })).map(({ t, routeId, project, name, kindResult }) => ({ t, routeId: routeId ?? null, project: project ?? null,
    name: name ?? null, kindResult: kindResult ?? null, status: 'UNKNOWN' }));
  return { version, unrouted, personalQuotaWithoutOK, traeGPTOnSecurity, launchMismatches, acknowledgements, byOrchestrator,
    coverage: { launches: launches.length, decisionsWithoutLaunchEvidence: launchEvidenceGaps.length, launchEvidenceGaps,
    note: 'Decisions without an exact launch link may never have been used; missing evidence is not a violation. Approval references record user decisions, not automatic authorization.' },
    orchUsage: { script: 'scripts/orch-usage.mjs', hours: (Date.now() - since) / 3600000,
      flags: ['edits source files itself', 'runs tests/builds itself', 'blocking', 'sleep polls'],
      instruction: 'Read the nightly launcher orch-usage data flags/blockedMinutes alongside these per-orchestrator violations.' } };
};
