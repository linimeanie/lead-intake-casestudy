// Step 3: Route. The five business rules from the brief, in order.
import { lisbonParts, lisbonToUtc, addDays, hhmm } from './time.js';
import { tierOf } from './score.js';

const WORKDAYS = new Set(['Mon', 'Tue', 'Wed', 'Thu', 'Fri']);
const SENIORITY = { senior: 3, mid: 2, junior: 1 };

export function parseTeam(rows) {
  return rows.map(r => {
    const [start, end] = String(r.working_hours_lisbon || '09:00-18:00').split('-').map(t => {
      const [h, m] = t.trim().split(':').map(Number); return h * 60 + (m || 0);
    });
    const absent = String(r.absent || '').split(/[;,]/).map(s => s.trim()).filter(Boolean).map(s => {
      const [a, b] = s.split('..').map(x => x.trim()); return [a, b || a];
    });
    return {
      id: r.rep_id.trim(), name: (r.name || '').trim(),
      languages: split(r.languages), services: split(r.services),
      max: +r.max_open_leads || 0, start, end, absent,
      seniority: (r.seniority || '').trim().toLowerCase(),
      partner: /^(yes|true|1)$/i.test(String(r.partner_manager || '').trim()),
    };
  });
}
const split = s => String(s || '').split(/[;,|]/).map(x => x.trim().toLowerCase()).filter(Boolean);

export const isAbsent = (rep, date) => rep.absent.some(([a, b]) => date >= a && date <= b);

// Weekly quota for a work week (Monday date): max_open_leads is for a full
// five-day week, so a rep gets max/5 per working day, e.g. 25 -> 5 a day,
// and only 10 in a week with three absent days.
export function weekCap(rep, wk) {
  if (!wk) return rep.max;
  let days = 0;
  for (let i = 0; i < 5; i++) if (!isAbsent(rep, addDays(wk, i))) days++;
  return Math.round(rep.max * days / 5);
}

// When can this rep first work on a lead that arrives at `at`?
// Now if they are working, otherwise their next start (Mon-Fri, not absent).
export function nextSlot(rep, at) {
  const p = lisbonParts(at);
  if (WORKDAYS.has(p.weekday) && !isAbsent(rep, p.date) && p.minutes >= rep.start && p.minutes < rep.end) {
    return { at, now: true };
  }
  let date = p.minutes < rep.start ? p.date : addDays(p.date, 1);
  for (let i = 0; i < 90; i++, date = addDays(date, 1)) {
    const d = lisbonToUtc(date, rep.start);
    if (WORKDAYS.has(lisbonParts(d).weekday) && !isAbsent(rep, date)) return { at: d, now: false };
  }
  return null;
}

const SALES_LEAD = 'rep_06';

// Assign one lead. `openOf(rep_id, when)` returns how much of that rep's
// capacity is used at `when` (the time the rep would start on this lead).
export function route(lead, team, openOf, model, capOf = r => r.max) {
  const at = lead.created_at;
  const partnerManager = team.find(r => r.partner) || team.find(r => r.id === SALES_LEAD);
  const salesLead = team.find(r => r.id === SALES_LEAD) || partnerManager;
  const tier = tierOf(model, lead.score ?? 0);
  // Priority travels with the lead so the rep knows what to do first.
  const priority = `priority ${tier}${lead.phone ? '' : ' (ask for phone)'}`;
  const give = (rep, reason) => {
    const slot = nextSlot(rep, at) || { at, now: true };
    const when = slot.now ? 'working now' : `${rep.id} starts ${weekdayTime(slot.at)}`;
    return { owner: rep.id, assigned_at: lisbonParts(slot.at).text, reason: `${reason}; ${priority}; ${when}`, tier };
  };

  // Rule 2: partner leads always go to the partner manager.
  if (lead.source === 'partner_api' && partnerManager) {
    const pmAt = (nextSlot(partnerManager, at) || { at }).at;
    const over = openOf(partnerManager.id, pmAt) >= capOf(partnerManager) ? ' (over capacity)' : '';
    return give(partnerManager, `partner_api -> partner manager${over}`);
  }

  const need = `${lead.service || 'unknown service'} + ${lead.language || 'unknown language'}`;
  // Rule 1: language and service. The partner manager is kept for partner
  // leads and the queue, so she is not in the normal pool.
  const fit = team.filter(r => r !== partnerManager && r.languages.includes(lead.language) && r.services.includes(lead.service));
  if (!fit.length) return give(salesLead, `queue: no rep for ${need}`);
  // Rule 3: capacity (absences are handled by nextSlot).
  const startOf = r => (nextSlot(r, at) || { at }).at;
  const free = fit.filter(r => openOf(r.id, startOf(r)) < capOf(r));
  if (!free.length) return give(salesLead, `queue: all reps for ${need} are at capacity`);
  // Rule 4: whoever can start soonest. Working now beats starting later. Out
  // of hours, every rep who starts on the first working day counts as equally
  // soon: a rep whose day starts at 08:00 should not get every night and
  // weekend lead just because the others start at 09:00.
  const slots = free.map(r => ({ r, s: nextSlot(r, at) })).filter(x => x.s);
  if (!slots.length) return give(salesLead, `queue: no rep for ${need} available soon`);
  const nowSlots = slots.filter(x => x.s.now);
  const firstDay = slots.map(x => lisbonParts(x.s.at).date).sort()[0];
  let pool = (nowSlots.length ? nowSlots : slots.filter(x => lisbonParts(x.s.at).date === firstDay)).map(x => x.r);
  // Rule 5, score: hot leads go to the most senior rep available; low leads
  // stay away from seniors when someone else can take them, so senior time
  // goes where the win chance is highest.
  let why = 'lowest workload';
  const rank = r => SENIORITY[r.seniority] || 0;
  if (tier === 'hot') {
    const top = Math.max(...pool.map(rank));
    const seniors = pool.filter(r => rank(r) === top);
    if (seniors.length < pool.length) why = `high score -> ${seniors[0].seniority} rep`;
    pool = seniors;
  } else if (tier === 'low') {
    const top = Math.max(...pool.map(rank));
    const others = pool.filter(r => rank(r) < top);
    if (others.length) { why = 'low score -> not a senior rep'; pool = others; }
  }
  // Rule 3: fair distribution, the rep with the fewest open leads.
  pool.sort((a, b) => openOf(a.id, startOf(a)) / capOf(a) - openOf(b.id, startOf(b)) / capOf(b) || a.id.localeCompare(b.id));
  return give(pool[0], `${need}; ${why}`);
}

function weekdayTime(d) {
  const p = lisbonParts(d);
  return `${p.weekday} ${hhmm(p.minutes)}`;
}
