import { sameProject } from './project-aliases.mjs';
// Named recipients come from the existing ledger/ack, local session and roster union.
import { appendEvent, readEvents, validOwner } from './worker-events.mjs';
import { retiredOrchestratorTitle } from './hook-context.mjs';
import fs from 'node:fs';
import path from 'node:path';

const unique = rows => rows.length === 1 ? rows[0] : undefined;

export function nightlyRecipients(review, agents = [], roster = '') {
  const rows = [];
  // Session identity can join projects; a shared title alone cannot.
  const liveSessions = new Set((Array.isArray(agents) ? agents : []).filter(a =>
    /主对话$/.test(a?.name ?? '') && !retiredOrchestratorTitle(a.name)).map(a => a.sessionId).filter(validOwner));
  const matchRow = (name, session, project) => {
    const exact = rows.filter(r => validOwner(session) && r.aliases.includes(session));
    if (exact.length) return unique(exact);
    return unique(rows.filter(r => r.aliases.includes(name) && (!project || !r.projects.length || r.projects.some(slug => sameProject(slug, project)))
      && !(liveSessions.has(session) && r.aliases.some(id => liveSessions.has(id) && id !== session))));
  };
  for (const a of review?.globalRules?.acknowledgements ?? []) {
    if (retiredOrchestratorTitle(a.orchestrator)) continue;
    const match = matchRow(a.orchestrator, a.session, a.project);
    if (!match) {
      rows.push({ name: a.orchestrator, owner: a.session, project: a.project, host: a.host,
        aliases: [a.orchestrator, a.session].filter(Boolean), projects: a.project ? [a.project] : [], at: a.at ?? 0 });
      continue;
    }
    match.aliases = [...new Set([...match.aliases, a.orchestrator, a.session].filter(Boolean))];
    match.projects = [...new Set([...match.projects, a.project].filter(Boolean))];
    if ((a.at ?? 0) >= match.at) {
      match.name = a.orchestrator;
      match.owner = a.session ?? match.owner;
      match.project = a.project ?? match.project;
      match.host = a.host ?? match.host;
      match.at = a.at ?? 0;
    }
  }
  for (const a of Array.isArray(agents) ? agents : []) {
    if (!/主对话$/.test(a?.name ?? '') || retiredOrchestratorTitle(a.name)) continue;
    const match = matchRow(a.name, a.sessionId, a.project);
    // Only sessionId can be used by hooks; a job id is not a session identity.
    if (match) {
      match.aliases = [...new Set([...match.aliases, a.name, a.sessionId].filter(Boolean))];
      match.projects = [...new Set([...match.projects, a.project].filter(Boolean))];
      match.name = a.name;
      match.owner = a.sessionId ?? match.owner;
      match.project = a.project ?? match.project;
    } else rows.push({ name: a.name, owner: a.sessionId ?? null, project: a.project ?? null, host: a.host ?? null,
      aliases: [a.name, a.sessionId].filter(Boolean), projects: a.project ? [a.project] : [] });
  }
  for (const name of roster.split('\n').map(s => s.trim()).filter(s => s && !s.startsWith('#') && !retiredOrchestratorTitle(s))) {
    if (!rows.some(r => r.name === name)) rows.push({ name, owner: null });
  }
  return rows.map(({ at, ...row }) => row);
}

const recipientProjects = r => [...new Set([r.project, ...(r.projects ?? [])].filter(Boolean))].sort();

export function weeklyReviewFindings(day, evidence, recipients) {
  const source = { class: 'weekly', value: day, evidence };
  const eligible = recipients.filter(r => validOwner(r.owner) && !retiredOrchestratorTitle(r.name));
  const scoped = eligible.filter(r => unique(eligible.filter(other => other.owner === r.owner)))
    .map(r => ({ ...source, id: `weekly-full-review/${r.owner}`, owner: r.owner, recipient: r.name, projects: recipientProjects(r) }))
    .sort((a, b) => a.id.localeCompare(b.id));
  return scoped.length ? scoped : [{ ...source, id: 'weekly-full-review', analysisOnly: true }];
}

export function rulesOwner(recipients) {
  recipients = recipients.filter(r => !retiredOrchestratorTitle(r.name));
  for (const matches of [recipients.filter(r => r.name === '全局规则主对话'),
    recipients.filter(r => r.project === 'routing'), recipients.filter(r => r.project === 'orchestrator')]) {
    if (matches.length) return unique(matches);
  }
}

export function decisionMessage(day, decisions, reportPath) {
  for (const d of decisions) {
    if (typeof d.question !== 'string' || !Array.isArray(d.options) || d.options.length < 2 || d.options.length > 4
      || !Number.isInteger(d.recommended) || d.recommended < 0 || d.recommended >= d.options.length
      || !d.options.every(o => typeof o.label === 'string' && typeof o.description === 'string')
      || typeof d.default !== 'string' || !/^不回答则(?:保持现状|\s+.+起按推荐项执行)$/.test(d.default)) throw Error(`decision ${d.id ?? '?'} requires options, recommendation and explicit default`);
  }
  return `夜间复盘 ${day}：请全局规则主对话直接为以下 ${decisions.length} 个决定向用户出卡；报告 ${reportPath}。\n` + decisions.map(d =>
    `${d.id}: ${d.question}\n${d.options.map((o, i) => `${i + 1}. ${o.label}${i === d.recommended ? '（推荐）' : ''}：${o.description}`).join('\n')}\n${d.default}`).join('\n\n');
}

export function deliveryPlan(result, notify, recipients, reportPath) {
  const groups = new Map(), unresolved = [], droppedActions = [];
  recipients = recipients.filter(r => !retiredOrchestratorTitle(r.name));
  const matches = identity => typeof identity === 'string' && identity ? recipients.filter(r =>
    r.owner === identity || r.name === identity || sameProject(r.project, identity) || r.aliases?.includes(identity) || r.projects?.some(slug => sameProject(slug, identity))) : [];
  const routing = rulesOwner(recipients);
  // Only unscoped findings go to rules. A missing or conflicting project owner is not a global finding.
  const ownerOf = row => {
    if (row.ownerResolution) return undefined;
    const identity = row.owner || row.project;
    return identity ? unique(matches(identity)) : routing;
  };
  const push = (recipient, text, findingId, reason = 'recipient session unavailable') => {
    if (!recipient || !validOwner(recipient.owner)) { unresolved.push({ recipient: recipient?.name ?? null, findingId, reason, text }); return; }
    if (!groups.has(recipient.owner)) groups.set(recipient.owner, { owner: recipient.owner, name: recipient.name, items: [] });
    const items = groups.get(recipient.owner).items;
    if (!items.includes(text)) items.push(text);
  };
  for (const f of result.findings.filter(f => f.class !== 'weekly')) {
    if (f.items?.length) {
      const own = new Map();
      for (const i of f.items) {
        const r = ownerOf(i);
        const identity = r?.owner ?? r?.name ?? null;
        if (!own.has(identity)) own.set(identity, { r, names: [] });
        own.get(identity).names.push(i.name ?? '(unnamed)');
      }
      const advice = f.id === 'lane-devbox-imbalance' ? `mini lane p90 ${f.laneWaitP90Minutes} min; devbox occupancy ${f.devboxOccupancyPct}%; ${f.recommendation}; ` : '';
      for (const { r, names } of own.values()) push(r, `${f.id}: ${names.length} own items (${names.join(', ')}); ${advice}${f.evidence.join(', ')}`, f.id);
    } else push(ownerOf(f), `${f.id}: ${f.value}; threshold ${f.comparison ?? ''} ${f.threshold ?? ''}; ${f.evidence.join(', ')}`, f.id, f.ownerResolution);
  }
  for (const [index, a] of (notify.actions ?? []).entries()) {
    const drop = (reason, findingIds = a?.findingIds) => droppedActions.push({ index, recipient: a?.orchestrator ?? null, findingIds, reason });
    if (typeof a?.text !== 'string' || !a.text.trim()) { drop('model action requires concrete text'); continue; }
    if (retiredOrchestratorTitle(a.orchestrator)) { drop('retired recipient'); continue; }
    const candidates = matches(a.orchestrator);
    if (candidates.length > 1) { drop('ambiguous recipient'); continue; }
    const recipient = candidates[0];
    if (!recipient || !validOwner(recipient.owner)) { drop('unknown recipient'); continue; }
    const ownedFindings = result.findings.filter(f => f.class !== 'weekly' && !f.scriptOnly &&
      (f.items?.length ? f.items : [f]).some(row => ownerOf(row)?.owner === recipient.owner));
    const weekly = result.findings.find(f => f.class === 'weekly' && f.id === `weekly-full-review/${recipient.owner}` && f.owner === recipient.owner);
    const evidence = typeof a.evidence === 'string' ? [a.evidence] : a.evidence;
    // A title or alias may resolve the address, but must not transfer the weekly scope to another session.
    const matchingProject = weekly?.projects.length
      ? weekly.projects.some(slug => sameProject(slug, a.project)) && recipientProjects(recipient).some(slug => sameProject(slug, a.project))
      : a.project == null;
    if (weekly && matchingProject && Array.isArray(evidence) && evidence.length
      && evidence.every(p => typeof p === 'string' && weekly.evidence.some(e => p === e || p.startsWith(e + '#')))) ownedFindings.push(weekly);
    if (!Array.isArray(a.findingIds) || !a.findingIds.length) { drop('model action requires findingIds'); continue; }
    const rejected = a.findingIds.filter(id => !ownedFindings.some(f => f.id === id));
    // Text can mix scopes: keep the whole offending action out of every inbox.
    // Deterministic findings above and independent valid actions still survive.
    if (rejected.length) { drop('model action must reference only findings owned by its recipient', rejected); continue; }
    push(recipient, a.text, a.findingIds.join(','));
  }
  const messages = [...groups.values()].map(g => ({ owner: g.owner, recipient: g.name,
    text: `夜间复盘 ${result.day}：${g.items.join('; ')}。报告 ${reportPath}。无需回复。` }));
  if (notify.decisions?.length) messages.push({ owner: routing?.owner ?? null,
    recipient: routing?.name ?? '全局规则主对话', type: 'decisions', text: decisionMessage(result.day, notify.decisions, reportPath) });
  return { messages, unresolved, droppedActions };
}

export async function deliverNightly(plan, { day, outFile, append = appendEvent, events = readEvents } = {}) {
  const sent = [], unresolved = [...plan.unresolved];
  for (const m of plan.messages) {
    if (!validOwner(m.owner) || retiredOrchestratorTitle(m.recipient)) { unresolved.push(m); continue; }
    const type = m.type ?? 'findings';
    const runId = `nightly/${day}/${m.owner}/${type}`;
    // A replay after a receipt-write crash must not duplicate the retained event.
    let event = events().find(r => r.runId === runId && r.owner === m.owner && r.event === 'message');
    if (!event) {
      // The hook renders at most 2000 chars. A longer message keeps its complete body in the outbox artifact.
      let messageFile = outFile;
      if (m.text.length > 1900) {
        messageFile = `${outFile}.${encodeURIComponent(m.owner)}.${type}.txt`;
        fs.mkdirSync(path.dirname(messageFile), {recursive: true});
        fs.writeFileSync(messageFile, m.text + '\n', {mode: 0o600});
      }
      const text = m.text.length <= 1900 ? m.text : `${m.text.slice(0, 1400)} … 完整本会话消息（必须读取，包含所有选项和默认项） ${messageFile}`;
      event = append({ runId, owner: m.owner, event: 'message', kind: 'info', wake: false,
        name: `nightly-review-${day}`, text, outFile: messageFile });
    }
    sent.push({ recipient: m.recipient, owner: m.owner, eventId: event.id, delivery: 'inbox', confirmed: false });
  }
  return { delivery: unresolved.length ? 'blocked' : 'sent', sent, unresolved, droppedActions: plan.droppedActions ?? [],
    note: unresolved.length ? 'Recipient session unavailable; no guessed owner or delivery acknowledgement' : 'queued in worker-event inbox; receipt is enqueue, not task acceptance' };
}
