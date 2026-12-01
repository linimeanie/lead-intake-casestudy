// The whole intake: Clean -> Score -> Route -> Output, with State carried
// between runs. Pure function: no files, no network. The CLI and the web app
// both call run().
import { parseCsv, toCsv } from './csv.js';
import { foldEvents, validate, mergeSamePerson, personKeys } from './clean.js';
import { scoreLead, tierOf } from './score.js';
import { parseTeam, route, weekCap, isAbsent } from './route.js?v=2';
import { isoUtc, lisbonParts, lisbonToUtc, workWeekOf, parseUtc, addDays } from './time.js';

export const CRM_COLUMNS = ['external_id', 'created_at_utc', 'first_name', 'last_name', 'email', 'phone', 'postcode',
  'country', 'language', 'service', 'project_stage', 'source', 'utm_source', 'utm_campaign', 'gclid', 'fbclid',
  'owner_rep_id', 'assigned_at_lisbon', 'lead_score', 'expected_value_eur', 'assignment_reason', 'merged_external_ids'];
export const REJECTED_COLUMNS = ['event_id', 'external_id', 'reason'];

export const emptyState = () => ({ version: 1, runs: [], seen_events: [], people: {}, leads: {}, deleted: [] });

// Used capacity of a rep at time t. Default ('week'): max_open_leads is a
// weekly quota, so we count the leads of the same work week (Mon-Fri, a lead
// arriving on Sat/Sun belongs to the next week). Alternatives: a number n = a lead counts as open for n days;
// null = every lead counts forever.
export const DEFAULT_OPEN_DAYS = 'week';
export function openCount(state, repId, t, openDays = DEFAULT_OPEN_DAYS) {
  if (openDays === 'week') {
    const wk = workWeekOf(t);
    let n = 0;
    for (const l of Object.values(state.leads)) if (l.owner === repId && !l.merged_into && (l.wk ?? workWeekOf(new Date(l.at ?? 0))) === wk) n++;
    return n;
  }
  const from = openDays == null ? -Infinity : t.getTime() - openDays * 86400000;
  let n = 0;
  for (const l of Object.values(state.leads)) if (l.owner === repId && !l.merged_into && (l.at ?? 0) > from) n++;
  return n;
}

export function run({ eventsCsv, teamCsv, model, state = emptyState(), now = new Date(), fileName = 'input.csv', openDays = DEFAULT_OPEN_DAYS }) {
  state = JSON.parse(JSON.stringify(state || emptyState()));
  const { header, rows } = parseCsv(eventsCsv);
  const missing = ['event_type', 'external_id'].filter(c => !header.includes(c));
  if (missing.length) throw new Error(`The file is missing the column(s): ${missing.join(', ')}. Expected the format of lead_events.csv.`);
  const team = parseTeam(parseCsv(teamCsv).rows);

  // ---- 1 Clean
  const folded = foldEvents(rows, new Set(state.seen_events));
  const rejected = folded.skipped.map(({ event_id, external_id, reason }) => ({ event_id, external_id, reason }));
  const deletedNow = [], crmDeletions = [], crmUpdates = [];
  const valid = [];
  const deletedSet = new Set(state.deleted);
  for (const raw of folded.leads) {
    if (raw.deleted) {
      if (raw.created) rejected.push({ event_id: raw.event_id, external_id: raw.external_id, reason: `deleted on request (${raw.deleted})` });
      else if (state.leads[raw.external_id]) crmDeletions.push({ external_id: raw.external_id, reason: raw.deleted });
      else deletedNow.push({ external_id: raw.external_id, reason: raw.deleted, note: 'not found' });
      deletedSet.add(raw.external_id);
      continue;
    }
    if (!raw.created) continue;
    if (deletedSet.has(raw.external_id)) { rejected.push({ event_id: raw.event_id, external_id: raw.external_id, reason: 'deleted on request in an earlier run' }); continue; }
    if (state.leads[raw.external_id]) { rejected.push({ event_id: raw.event_id, external_id: raw.external_id, reason: 'already in CRM (same external_id)' }); continue; }
    const { lead, problems } = validate(raw);
    if (problems.length) { rejected.push({ event_id: raw.event_id, external_id: raw.external_id, reason: problems.join('; ') }); continue; }
    valid.push(lead);
  }
  // Updates for leads that were imported in an earlier run: report them for the CRM.
  for (const u of folded.orphanUpdates) {
    if (state.leads[u.external_id]) crmUpdates.push(u);
  }
  // CRM deletions: free up the owner's capacity and forget the person.
  for (const d of crmDeletions) forget(state, d.external_id);

  const people = mergeSamePerson(valid);
  const imported = [];
  for (const lead of people) {
    const existing = personKeys(lead).map(k => state.people[k]).find(Boolean);
    if (existing) {
      rejected.push({ event_id: lead.event_id, external_id: lead.external_id, reason: `already in CRM as ${existing} (same person)` });
      for (const m of lead.merged) rejected.push({ event_id: '', external_id: m, reason: `already in CRM as ${existing} (same person)` });
      continue;
    }
    imported.push(lead);
  }

  // ---- 2 Score, then select: we only pursue the best leads the team can work.
  // Leads are worked in weekly batches (the week a rep would start on them).
  // Within a week, best score first: partner leads always go to the partner
  // manager; hot leads always get a rep (the queue if nobody has room);
  // standard leads only while a fitting rep has quota left; low leads are not
  // pursued. Not pursued leads go to rejected.csv with the reason.
  for (const lead of imported) { const s = scoreLead(model, lead); lead.score = s.score; lead.expected = s.expected; lead.tier = tierOf(model, s.score); }
  // Partner leads only ever go to the partner manager. With a weekly quota she
  // takes the highest scoring ones up to her quota; the rest carry over to the
  // next week and compete again there, by score, with that week's partner
  // leads. (The score uses only intake facts, so it is the same next week.)
  const pm = team.find(r => r.partner);
  const pending = new Map();
  const add = (wk, lead) => { if (!pending.has(wk)) pending.set(wk, []); pending.get(wk).push(lead); };
  for (const l of imported) add(workWeekOf(l.created_at), l);
  // Partner leads held back by an earlier run (quota full in its last week).
  for (const c of state.carry || []) {
    if (deletedSet.has(c.external_id) || state.leads[c.external_id]) continue;
    add(c.week, { ...c, created_at: new Date(c.created_at) });
  }
  // A lead is never carried past the last week of the data: it is held in
  // state.json instead, and the next run assigns it (by score, first).
  const lastWeek = [...pending.keys()].sort().pop();
  const held = [];
  const crm = [];
  const notPursued = [];
  // What to flag per week: partner demand vs quota, medium leads without room,
  // hot leads that had to queue.
  const wkStat = {};
  const ws = wk => (wkStat[wk] ||= { partnerIn: 0, partnerOut: 0, noRoom: 0, hotQueue: 0 });
  while (pending.size) {
    const wk = [...pending.keys()].sort()[0];
    const batch = pending.get(wk)
      .sort((a, b) => (b.source === 'partner_api') - (a.source === 'partner_api') || b.score - a.score || a.created_at - b.created_at || a.order - b.order);
    pending.delete(wk);
    const weekStart = lisbonToUtc(wk, 0);
    for (const lead of batch) {
      const partner = lead.source === 'partner_api';
      if (!partner && lead.tier === 'low') { notPursued.push([lead, `not pursued: low score (${lead.score.toFixed(2)})`]); continue; }
      // A carried lead is worked from the start of the week it was carried to.
      const carried = lead.carriedFrom ? { ...lead, created_at: weekStart } : lead;
      if (partner) ws(wk).partnerIn++;
      if (partner && pm && openDays === 'week' && openCount(state, pm.id, carried.created_at, openDays) >= weekCap(pm, wk)) {
        lead.carriedFrom ||= wk;
        ws(wk).partnerOut++;
        const next = addDays(wk, 7);
        if (next > lastWeek) held.push({ lead, week: next, from: wk }); else add(next, lead);
        continue;
      }
      const r = route(carried, team, (id, when) => openCount(state, id, openDays === 'week' ? carried.created_at : (when || carried.created_at), openDays), model, openDays === 'week' ? r => weekCap(r, wk) : r => r.max);
      if (lead.carriedFrom) r.reason += `; carried over from the week of ${shortDate(lead.carriedFrom)} (partner quota full)`;
      // Medium leads are only dropped when the fitting reps are full; a lead no
      // rep can take at all (language or service) goes to the queue (rule 5).
      if (!partner && lead.tier === 'standard' && r.reason.startsWith('queue: all reps')) { ws(wk).noRoom++; notPursued.push([lead, `not pursued: medium score, no rep with room this week (${lead.score.toFixed(2)})`]); continue; }
      if (lead.tier === 'hot' && r.reason.startsWith('queue')) ws(wk).hotQueue++;
      crm.push({
        external_id: lead.external_id, created_at_utc: isoUtc(lead.created_at),
        first_name: lead.first_name, last_name: lead.last_name, email: lead.email, phone: lead.phone,
        postcode: lead.postcode, country: lead.country, language: lead.language, service: lead.service,
        project_stage: lead.project_stage, source: lead.source, utm_source: lead.utm_source, utm_campaign: lead.utm_campaign,
        gclid: lead.gclid, fbclid: lead.fbclid, owner_rep_id: r.owner, assigned_at_lisbon: r.assigned_at,
        lead_score: lead.score.toFixed(2), expected_value_eur: lead.expected, assignment_reason: r.reason,
        merged_external_ids: lead.merged.join(';'), work_week: wk, _order: lead.created_at.getTime() * 1000 + (lead.order || 0),
      });
      // ---- 5 State
      const keys = personKeys(lead);
      for (const k of keys) state.people[k] = lead.external_id;
      state.leads[lead.external_id] = { owner: r.owner, keys, at: lead.created_at.getTime(), slot: slotTime(r.assigned_at), wk };
      for (const m of lead.merged) state.leads[m] = { owner: r.owner, keys: [], merged_into: lead.external_id };
    }
  }
  crm.sort((a, b) => a._order - b._order);
  for (const r of crm) delete r._order;
  // Held partner leads: listed in rejected.csv for now, assigned next run.
  const heldIds = new Map();
  for (const { lead, from } of held) {
    const reason = `carried over to next week: partner quota full, assigned in the next run (${lead.score.toFixed(2)})`;
    rejected.push({ event_id: lead.event_id, external_id: lead.external_id, reason });
    heldIds.set(lead.external_id, from);
    for (const m of lead.merged) { rejected.push({ event_id: '', external_id: m, reason: `carried over to next week (merged into ${lead.external_id})` }); heldIds.set(m, from); }
  }
  state.carry = held.map(({ lead, week }) => ({ ...lead, created_at: lead.created_at.getTime(), week }));
  for (const [lead, reason] of notPursued) {
    rejected.push({ event_id: lead.event_id, external_id: lead.external_id, reason });
    for (const m of lead.merged) rejected.push({ event_id: '', external_id: m, reason: `${reason.replace(/ \(.*\)$/, '')} (merged into ${lead.external_id})` });
  }
  for (const id of folded.seenNow) if (!id.startsWith('row:')) state.seen_events.push(id);
  state.deleted = [...deletedSet];

  // ---- Flags: things a sales lead should see before the week starts.
  const flags = [];
  for (const wk of Object.keys(wkStat).filter(w => w <= lastWeek).sort()) {
    const st = wkStat[wk];
    if (openDays === 'week') for (const r of team) {
      const cap = weekCap(r, wk);
      if (cap >= r.max) continue;
      const off = [0, 1, 2, 3, 4].map(i => addDays(wk, i)).filter(d => isAbsent(r, d));
      flags.push({ week: wk, kind: 'capacity', rep: r.id, text: `${r.name} is off ${off.length} day${off.length > 1 ? 's' : ''} (${off.map(shortDate).join(', ')}): quota ${cap} instead of ${r.max}. Hot leads from those days go to other reps who speak the language.` });
    }
    if (pm && st.partnerOut) flags.push({ week: wk, kind: 'partner', rep: pm.id, text: `${pm.name}: ${st.partnerIn} partner leads for ${weekCap(pm, wk)} places. The best ${st.partnerIn - st.partnerOut} are worked this week, ${st.partnerOut} carry over to next week.` });
    if (st.hotQueue) flags.push({ week: wk, kind: 'hot', text: `${st.hotQueue} hot lead${st.hotQueue > 1 ? 's' : ''} had no fitting rep with room: in ${(team.find(r => r.id === 'rep_06') || {}).name || 'the'} queue. Add help this week.` });
    if (st.noRoom) flags.push({ week: wk, kind: 'room', text: `${st.noRoom} medium lead${st.noRoom > 1 ? 's' : ''} not pursued: no fitting rep with room this week.` });
  }

  // ---- 4 Output
  const summary = {
    flags,
    file: fileName, ran_at: lisbonParts(now).text, events: rows.length,
    imported: crm.length, rejected: rejected.length,
    merged: crm.reduce((s, r) => s + (r.merged_external_ids ? r.merged_external_ids.split(';').length : 0), 0),
    deleted: rejected.filter(r => r.reason.startsWith('deleted')).length + crmDeletions.length,
    queue: crm.filter(r => r.assignment_reason.startsWith('queue')).length,
    updates_applied: folded.leads.reduce((s, l) => s + (l.updates || 0), 0),
    expected_value: crm.reduce((s, r) => s + r.expected_value_eur, 0),
    not_pursued: { low: notPursued.filter(([, r]) => r.includes('low score')).length, no_room: notPursued.filter(([, r]) => r.includes('no rep with room')).length },
    priority: Object.fromEntries(['hot', 'standard', 'low'].map(t => [t, crm.filter(r => r.assignment_reason.includes(`priority ${t}`)).length])),
    ask_phone: crm.filter(r => r.assignment_reason.includes('(ask for phone)')).length,
    held: held.length,
    carried: Object.entries(crm.filter(r => r.assignment_reason.includes('carried over')).reduce((a, r) => ({ ...a, [r.work_week]: (a[r.work_week] || 0) + 1 }), {})).sort(),
    per_rep: perRep(team, crm, id => openCount(state, id, lastLeadTime(imported, now), openDays), openDays === 'week' ? r => weekCap(r, workWeekOf(lastLeadTime(imported, now))) : r => r.max),
    open_days: openDays,
    reasons: countReasons(rejected),
    crm_deletions: crmDeletions, crm_updates: crmUpdates, unknown_deletions: deletedNow,
  };
  state.runs.push({ at: isoUtc(now), file: fileName, imported: crm.length, rejected: rejected.length });
  // Per work week: the same two files, split by the week a row belongs to
  // (a selected lead by the week it is worked, a rejected row by its event time;
  // Sat/Sun count for the next week). Same columns as the CRM templates.
  const evAt = new Map(), idAt = new Map();
  for (const r of rows) {
    const t = parseUtc(r.occurred_at_utc); if (!t) continue;
    if (r.event_id && !evAt.has(r.event_id)) evAt.set(r.event_id, t);
    const created = /created/.test(String(r.event_type).toLowerCase());
    if (r.external_id && (!idAt.has(r.external_id) || created && !idAt.get(r.external_id).created)) idAt.set(r.external_id, Object.assign(new Date(t), { created }));
  }
  const crmWeek = crm.map(r => r.work_week);
  const rejWeek = rejected.map(r => { if (heldIds.has(r.external_id)) return heldIds.get(r.external_id); const t = evAt.get(r.event_id) || idAt.get(r.external_id); return t ? workWeekOf(t) : ''; });
  // Week numbers count from the first week the memory knows, so a later file
  // goes on with Week 3, Week 4.
  const firstWeek = Object.values(state.leads).map(l => l.wk).filter(Boolean).sort()[0];
  const weekNumber = w => (firstWeek && firstWeek < w ? Math.round((Date.parse(w) - Date.parse(firstWeek)) / 6048e5) : 0) + 1;
  const byWeek = [...new Set([...crmWeek, ...rejWeek].filter(Boolean))].sort().map(week => {
    const c = crm.filter((_, i) => crmWeek[i] === week), j = rejected.filter((_, i) => rejWeek[i] === week);
    return { week, n: weekNumber(week), flags: flags.filter(f => f.week === week), crm: c.length, rejected: j.length, crmCsv: toCsv(CRM_COLUMNS, c), rejectedCsv: toCsv(REJECTED_COLUMNS, j) };
  });
  return {
    crm, rejected, summary, state, byWeek,
    crmCsv: toCsv(CRM_COLUMNS, crm),
    rejectedCsv: toCsv(REJECTED_COLUMNS, rejected),
    report: reportText(summary, state),
  };
}

const shortDate = d => `${+d.slice(8, 10)} ${['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'][+d.slice(5, 7) - 1]}`;
const slotTime = s => { const [d, hm] = s.split(' '); const [h, m] = hm.split(':').map(Number); return lisbonToUtc(d, h * 60 + m).getTime(); };
const lastLeadTime = (leads, now) => (leads.length ? leads[leads.length - 1].created_at : now);

function forget(state, id) {
  const l = state.leads[id];
  if (!l) return;
  for (const k of l.keys || []) if (state.people[k] === id) delete state.people[k];
  delete state.leads[id];
}

function perRep(team, crm, openOf, capOf) {
  return team.map(r => ({
    id: r.id, name: r.name, max: capOf(r), open: openOf(r.id),
    this_run: crm.filter(c => c.owner_rep_id === r.id).length,
    queue: crm.filter(c => c.owner_rep_id === r.id && c.assignment_reason.startsWith('queue')).length,
  }));
}

function countReasons(rejected) {
  const c = {};
  for (const r of rejected) for (const part of r.reason.split('; ')) {
    const k = part.replace(/ as \S+/, '').replace(/\(.*\)/, '').trim();
    c[k] = (c[k] || 0) + 1;
  }
  return Object.entries(c).sort((a, b) => b[1] - a[1]);
}

export function reportText(s, state) {
  const L = [];
  L.push(`Lead intake run, ${s.ran_at} Lisbon`);
  L.push(`Input: ${s.file} (${s.events} events). Run number ${state.runs.length}.`);
  L.push('');
  L.push(`Imported ${s.imported} leads, rejected ${s.rejected}, merged ${s.merged} duplicates into existing leads, ${s.deleted} deleted on request, ${s.updates_applied} updates applied.`);
  L.push(`Expected value of imported leads: EUR ${s.expected_value.toLocaleString('en-US')}.`);
  L.push(`Selected: ${s.priority.hot} hot (senior rep first, call today), ${s.priority.standard} medium (only while a rep had room), ${s.priority.low} low (partner leads only). ${s.ask_phone} have no phone: ask for one first.`);
  L.push(`Not pursued: ${s.not_pursued.low} low score, ${s.not_pursued.no_room} medium score with no rep free that week (listed in rejected.csv).`);
  if (s.carried?.length) L.push(`Partner leads carried over because the partner manager's weekly quota was full (best scores first, the rest next week): ${s.carried.map(([w, k]) => `${k} now worked in the week of ${shortDate(w)}`).join(', ')}.`);
  if (s.held) L.push(`${s.held} partner lead${s.held === 1 ? '' : 's'} did not fit the partner manager's quota in the last week of the data: carried over to next week, listed in rejected.csv for now and kept in state.json, so the next run puts ${s.held === 1 ? 'it' : 'them'} back into the partner manager's pool, ranked by score with that week's new partner leads.`);
  if (s.flags?.length) {
    L.push('');
    L.push('FLAGS (check before the week starts):');
    for (const f of s.flags) L.push(`  Week of ${shortDate(f.week)}: ${f.text}`);
  }
  L.push('');
  L.push(s.open_days === 'week' ? 'Leads per rep (this run / in the week of the last lead / weekly quota). Capacity is a weekly quota (work weeks; a Sat/Sun lead counts for the next week), max_open_leads / 5 per working day, so absent days lower it:'
    : `Leads per rep (this run / open at the last lead / capacity). A lead counts as open for ${s.open_days == null ? 'ever' : s.open_days + ' days'}:`);
  for (const r of s.per_rep) L.push(`  ${r.id} ${r.name.padEnd(10)} ${String(r.this_run).padStart(4)} / ${String(r.open).padStart(4)} / ${r.max}${r.open > r.max ? '  OVER CAPACITY' : ''}`);
  if (s.queue) L.push(`  ${s.queue} leads went to rep_06 as "queue": nobody eligible had capacity or the right language/service.`);
  L.push('');
  L.push('Why leads were rejected:');
  for (const [k, n] of s.reasons) L.push(`  ${String(n).padStart(4)}  ${k}`);
  if (!s.reasons.length) L.push('  none');
  if (s.crm_deletions.length) {
    L.push('');
    L.push('ACTION: delete these leads from the CRM (they were imported in an earlier run):');
    for (const d of s.crm_deletions) L.push(`  ${d.external_id}  (${d.reason})`);
  }
  if (s.crm_updates.length) {
    L.push('');
    L.push('ACTION: update these leads in the CRM (imported earlier, changed now):');
    for (const u of s.crm_updates) L.push(`  ${u.external_id}  ${Object.entries(u.fields).map(([k, v]) => `${k}=${v}`).join(', ')}`);
  }
  if (s.unknown_deletions.length) {
    L.push('');
    L.push('Deletion requests for leads we have never seen (nothing to delete):');
    for (const d of s.unknown_deletions) L.push(`  ${d.external_id}`);
  }
  return L.join('\n') + '\n';
}
